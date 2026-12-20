import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  F30_TABLE,
  F30_CONTRACT,
  F30_EVENT_TYPE,
  OCR_ENGINES,
  createF30Adapter,
} from './r34_neural_ocr_r43_attachment_ingestion_adapter.js';

export { F30_TABLE, F30_CONTRACT, F30_EVENT_TYPE, OCR_ENGINES };

const ALLOWED_MIME_TYPES = new Set([
  'application/pdf',
  'image/png',
  'image/jpeg',
  'text/plain',
  'text/csv',
  'application/json',
  'text/markdown',
]);

const ENGINE_CONFIDENCE_BASE = Object.freeze({
  'tesseract-fast': 0.91,
  'surya-layout': 0.87,
  'paddle-table': 0.93,
  'minicpm-v-fallback': 0.78,
});

function createValidationError(message, code = 'VALIDATION_ERROR') {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = code;
  return err;
}

function createSlidingWindowBreaker({
  failureThreshold = 5,
  windowMs = 30_000,
  cooldownMs = 30_000,
} = {}) {
  let failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts >= cutoff);
  };

  const getState = (nowMs = Date.now()) => {
    prune(nowMs);
    if (openUntil > nowMs) return 'OPEN';
    if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
    return 'CLOSED';
  };

  return {
    getState,
    recordSuccess() {
      failureTimestamps = [];
      openUntil = 0;
    },
    recordFailure(nowMs = Date.now()) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openUntil = nowMs + cooldownMs;
      }
      return getState(nowMs);
    },
    snapshot(nowMs = Date.now()) {
      const state = getState(nowMs);
      return {
        state,
        failureCount: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openUntil: openUntil > nowMs ? new Date(openUntil).toISOString() : null,
      };
    },
    reset() {
      failureTimestamps = [];
      openUntil = 0;
    },
  };
}

/**
 * Confidence-routed OCR engine selection.
 * @param {{ qualityScore?: number, hasTables?: boolean, minConfidence?: number }} [params]
 * @returns {'tesseract-fast' | 'surya-layout' | 'paddle-table' | 'minicpm-v-fallback'}
 */
export function routeOcrEngine({
  qualityScore = 0.92,
  hasTables = false,
  minConfidence = 0.85,
} = {}) {
  const score = Number(qualityScore);
  const threshold = Number(minConfidence);
  if (score >= threshold && !hasTables) {
    return 'tesseract-fast';
  }
  if (hasTables && score >= 0.7) {
    return 'paddle-table';
  }
  if (score >= 0.65) {
    return 'surya-layout';
  }
  return 'minicpm-v-fallback';
}

function splitDelimitedRow(line, delimiter) {
  if (delimiter === '|') {
    return line
      .trim()
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((cell) => cell.trim());
  }
  const cells = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isMarkdownSeparatorRow(cells) {
  return (
    cells.length >= 2 &&
    cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s+/g, '')))
  );
}

function formatMarkdownTable(rows) {
  if (rows.length < 2) return null;
  const colCount = Math.max(...rows.map((r) => r.length));
  if (colCount < 2) return null;
  const pad = (row) => {
    const padded = row.slice(0, colCount);
    while (padded.length < colCount) padded.push('');
    return padded;
  };
  const header = pad(rows[0]);
  const dataRows = rows
    .slice(1)
    .filter((r) => !isMarkdownSeparatorRow(r))
    .map(pad);
  if (dataRows.length === 0) return null;
  const headerLine = `| ${header.join(' | ')} |`;
  const sepLine = `| ${header.map(() => '---').join(' | ')} |`;
  const bodyLines = dataRows.map((r) => `| ${r.join(' | ')} |`);
  return [headerLine, sepLine, ...bodyLines].join('\n');
}

/**
 * Tokenize raw text lines into normalized word bounding boxes and extract
 * CSV or pipe-delimited blocks as normalized Markdown tables.
 * @param {string} rawText
 * @param {{ pageNumber?: number, engineUsed?: string }} [options]
 */
export function extractWordsAndTables(
  rawText,
  { pageNumber = 1, engineUsed = 'tesseract-fast' } = {},
) {
  const text = typeof rawText === 'string' ? rawText : String(rawText ?? '');
  const lines = text.split(/\r?\n/);
  const baseConfidence = ENGINE_CONFIDENCE_BASE[engineUsed] ?? 0.85;
  const words = [];

  const tableBlocks = [];
  let activeBlock = null;

  const flushBlock = () => {
    if (!activeBlock) return;
    const md = formatMarkdownTable(activeBlock.rows);
    if (md) tableBlocks.push(md);
    activeBlock = null;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const trimmed = line.trim();
    if (!trimmed) {
      flushBlock();
      continue;
    }

    // Word bounding box tokenization (normalized coordinates)
    const y = Number((lineIdx * 24 + pageNumber * 0.001).toFixed(3));
    const tokenRegex = /\S+/g;
    let match;
    while ((match = tokenRegex.exec(line)) !== null) {
      const token = match[0];
      const x = match.index * 8;
      const w = Math.max(token.length * 8, 8);
      const h = 18;
      const confidence = Number(
        Math.min(0.99, Math.max(0.5, baseConfidence)).toFixed(4),
      );
      words.push({ text: token, bbox: [x, y, w, h], confidence });
    }

    // Detect pipe-delimited or CSV table rows
    const hasPipe = trimmed.includes('|');
    const hasComma = trimmed.includes(',');
    if (hasPipe || hasComma) {
      const delimiter = hasPipe ? '|' : ',';
      const cells = splitDelimitedRow(trimmed, delimiter);
      if (cells.length >= 2) {
        if (activeBlock && activeBlock.delimiter === delimiter) {
          activeBlock.rows.push(cells);
        } else {
          flushBlock();
          activeBlock = { delimiter, rows: [cells] };
        }
        continue;
      }
    }
    flushBlock();
  }
  flushBlock();

  return { words, markdownTables: tableBlocks };
}

function normalizeMimeType(mimeType) {
  return String(mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

function decodeAttachmentBytes({ contentBase64, contentText }) {
  if (typeof contentBase64 === 'string' && contentBase64.length > 0) {
    return Buffer.from(contentBase64, 'base64');
  }
  if (typeof contentText === 'string') {
    return Buffer.from(contentText, 'utf8');
  }
  return Buffer.alloc(0);
}

/**
 * Layer 2 domain service for R32-F30 (R34 Neural OCR & R43 Attachment Ingestion).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF30Service(db) {
  const adapter = createF30Adapter(db);
  const { repo } = adapter;
  const breaker = createSlidingWindowBreaker({
    failureThreshold: 5,
    windowMs: 30_000,
    cooldownMs: 30_000,
  });

  return {
    list(tenantId, opts = {}) {
      return repo.list({
        tenantId,
        status: opts.status ?? null,
        limit: opts.limit,
        offset: opts.offset,
      });
    },

    get(tenantId, id) {
      return repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, opts = {}) {
      const idempotencyKey = opts.idempotencyKey || input.idempotencyKey;
      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }

      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (!title) {
        throw createValidationError('title is required');
      }

      const status = input.status || 'completed';
      const payload =
        input.payload && typeof input.payload === 'object' ? input.payload : {};

      const created = repo.create({
        tenantId,
        id: input.id,
        title,
        status,
        payload,
        actorId,
      });
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: 1,
      });
      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response: created });
      }
      return created;
    },

    update(tenantId, actorId, id, patch = {}, opts = {}) {
      const expectedVersion =
        opts.expectedVersion !== undefined
          ? opts.expectedVersion
          : patch.expectedVersion;
      const updated = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: patch.title,
        status: patch.status,
        payload: patch.payload,
        actorId,
      });
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
      });
      return updated;
    },

    remove(tenantId, id, actorId = 'system') {
      const result = repo.delete({ tenantId, id, actorId });
      const deletedPages = adapter.deletePagesForJob({ tenantId, jobId: id });
      const deletedAttachments = adapter.deleteAttachmentsForJob({
        tenantId,
        jobId: id,
      });
      return {
        ...result,
        deletedPages,
        deletedAttachments,
      };
    },

    runOcrPipeline(
      tenantId,
      actorId,
      { jobId, pages = [], minConfidence = 0.85, simulateFailure = false } = {},
    ) {
      if (!jobId) {
        throw createValidationError('jobId is required');
      }
      const inputPages = Array.isArray(pages) ? pages : [];
      const breakerStateBefore = breaker.getState();
      let degraded = breakerStateBefore === 'OPEN';

      if (simulateFailure) {
        breaker.recordFailure();
        degraded = true;
      } else if (!degraded) {
        breaker.recordSuccess();
      }

      const persistedPages = [];
      let totalProcessingMs = 0;

      for (let i = 0; i < inputPages.length; i += 1) {
        const page = inputPages[i] || {};
        const pageNumber = Number(page.pageNumber ?? i + 1);
        const rawText =
          typeof page.rawText === 'string'
            ? page.rawText
            : String(page.rawText ?? '');
        const qualityScore =
          page.qualityScore !== undefined ? Number(page.qualityScore) : 0.92;
        const hasTables = Boolean(page.hasTables);

        const startedAt = performance.now();
        let engineUsed;
        let words;
        let markdownTables;
        let confidence;

        if (degraded) {
          // [SES-2] degraded plain-text fallback
          engineUsed = 'minicpm-v-fallback';
          const extracted = extractWordsAndTables(rawText, {
            pageNumber,
            engineUsed,
          });
          words = extracted.words;
          markdownTables = [];
          confidence = Number(Math.min(qualityScore, 0.72).toFixed(4));
        } else {
          engineUsed = routeOcrEngine({
            qualityScore,
            hasTables,
            minConfidence,
          });
          const extracted = extractWordsAndTables(rawText, {
            pageNumber,
            engineUsed,
          });
          words = extracted.words;
          markdownTables = extracted.markdownTables;
          confidence = Number(
            Math.max(
              0.5,
              Math.min(
                0.99,
                (ENGINE_CONFIDENCE_BASE[engineUsed] ?? 0.85) * 0.5 +
                  qualityScore * 0.5,
              ),
            ).toFixed(4),
          );
        }

        const processingMs = Number((performance.now() - startedAt).toFixed(3));
        totalProcessingMs += processingMs;

        const checksum = sha256Json({
          tenantId,
          jobId,
          pageNumber,
          engineUsed,
          confidence,
          words,
          markdownTables,
        });

        const saved = adapter.upsertPage({
          tenantId,
          jobId,
          pageNumber,
          engineUsed,
          confidence,
          words,
          markdownTables,
          processingMs,
          checksum,
        });
        persistedPages.push(saved);
      }

      const avgProcessingMs =
        persistedPages.length > 0
          ? Number((totalProcessingMs / persistedPages.length).toFixed(3))
          : 0;
      const slaMet = avgProcessingMs < 180;

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'ocr_pipeline',
        units: Math.max(1, persistedPages.length),
        latencyMs: totalProcessingMs,
        fallbackUsed: degraded,
      });

      return {
        jobId,
        pageCount: persistedPages.length,
        pages: persistedPages,
        avgProcessingMs,
        slaMet,
        degraded,
      };
    },

    ingestAttachment(
      tenantId,
      actorId,
      { jobId, filename, mimeType, contentBase64, contentText } = {},
    ) {
      const cleanFilename = typeof filename === 'string' ? filename.trim() : '';
      if (!cleanFilename) {
        throw createValidationError('filename is required');
      }

      const normalizedMime = normalizeMimeType(mimeType);
      if (!ALLOWED_MIME_TYPES.has(normalizedMime)) {
        throw createValidationError(
          `Unsupported mimeType: ${mimeType || '(missing)'}`,
          'UNSUPPORTED_MIME_TYPE',
        );
      }

      const bytes = decodeAttachmentBytes({ contentBase64, contentText });
      const sha256Hex = crypto.createHash('sha256').update(bytes).digest('hex');

      const existing = adapter.findAttachmentBySha256({
        tenantId,
        sha256Hex,
      });
      if (existing) {
        repo.recordUsage({
          tenantId,
          actorId,
          action: 'ingest_attachment_dedup',
          units: 1,
        });
        return { attachment: existing, deduplicated: true };
      }

      const extractedText =
        typeof contentText === 'string'
          ? contentText
          : normalizedMime.startsWith('text/') ||
              normalizedMime === 'application/json'
            ? bytes.toString('utf8')
            : '';

      const attachment = adapter.insertAttachment({
        tenantId,
        jobId: jobId || `job_${crypto.randomUUID()}`,
        filename: cleanFilename,
        mimeType: normalizedMime,
        sizeBytes: bytes.length,
        sha256Hex,
        extractedText,
        status: 'ingested',
      });

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'ingest_attachment',
        units: 1,
      });

      return { attachment, deduplicated: false };
    },

    listPages(tenantId, jobId) {
      return adapter.listPages({ tenantId, jobId });
    },

    listAttachments(tenantId, jobId) {
      return adapter.listAttachments({ tenantId, jobId });
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F30',
        contract: F30_CONTRACT,
        circuitBreaker: breaker.snapshot(),
        pageCount: adapter.countPages({ tenantId }),
        attachmentCount: adapter.countAttachments({ tenantId }),
        engines: OCR_ENGINES,
      };
    },
  };
}
