import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F30_TABLE = 'gods_eye_ocr_extraction_jobs_f30';
export const F30_CONTRACT = 'contracts.pdf.ops.http.v1';
export const F30_EVENT_TYPE =
  'com.aether.r32.r34_neural_ocr_r43_attachment_ingestion.v1';
export const OCR_ENGINES = Object.freeze([
  'tesseract-fast',
  'surya-layout',
  'paddle-table',
  'minicpm-v-fallback',
]);

function hydratePage(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    jobId: row.job_id,
    pageNumber: Number(row.page_number),
    engineUsed: row.engine_used,
    confidence: Number(row.confidence),
    words: JSON.parse(row.words_json || '[]'),
    markdownTables: JSON.parse(row.markdown_tables_json || '[]'),
    processingMs: Number(row.processing_ms),
    checksum: row.checksum,
    createdAt: row.created_at,
  };
}

function hydrateAttachment(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    jobId: row.job_id,
    filename: row.filename,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    sha256Hex: row.sha256_hex,
    extractedText: row.extracted_text,
    status: row.status,
    createdAt: row.created_at,
  };
}

/**
 * Layer 1 SQLite adapter for R32-F30 (R34 Neural OCR & R43 Attachment Ingestion).
 * All state is persisted strictly in SQLite with tenant_id scoping.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF30Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F30_TABLE,
    featureId: 'R32-F30',
    eventType: F30_EVENT_TYPE,
  });

  return {
    repo,

    upsertPage({
      tenantId,
      jobId,
      pageNumber,
      engineUsed,
      confidence,
      words,
      markdownTables,
      processingMs,
      checksum,
    }) {
      const id = `ocrp_${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      const computedChecksum =
        checksum ||
        sha256Json({
          tenantId,
          jobId,
          pageNumber,
          engineUsed,
          confidence,
          words,
          markdownTables,
        });

      db.prepare(
        `INSERT INTO gods_eye_f30_ocr_pages
          (id, tenant_id, job_id, page_number, engine_used, confidence, words_json, markdown_tables_json, processing_ms, checksum, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (tenant_id, job_id, page_number) DO UPDATE SET
           engine_used = excluded.engine_used,
           confidence = excluded.confidence,
           words_json = excluded.words_json,
           markdown_tables_json = excluded.markdown_tables_json,
           processing_ms = excluded.processing_ms,
           checksum = excluded.checksum,
           created_at = excluded.created_at`,
      ).run(
        id,
        tenantId,
        jobId,
        pageNumber,
        engineUsed,
        confidence,
        JSON.stringify(words),
        JSON.stringify(markdownTables),
        Number(Number(processingMs).toFixed(3)),
        computedChecksum,
        now,
      );

      const row = db
        .prepare(
          `SELECT * FROM gods_eye_f30_ocr_pages
           WHERE tenant_id = ? AND job_id = ? AND page_number = ?`,
        )
        .get(tenantId, jobId, pageNumber);
      return hydratePage(row);
    },

    listPages({ tenantId, jobId }) {
      const rows = db
        .prepare(
          `SELECT * FROM gods_eye_f30_ocr_pages
           WHERE tenant_id = ? AND job_id = ?
           ORDER BY page_number ASC`,
        )
        .all(tenantId, jobId);
      return rows.map(hydratePage);
    },

    deletePagesForJob({ tenantId, jobId }) {
      const res = db
        .prepare(
          `DELETE FROM gods_eye_f30_ocr_pages
           WHERE tenant_id = ? AND job_id = ?`,
        )
        .run(tenantId, jobId);
      return Number(res.changes || 0);
    },

    countPages({ tenantId }) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM gods_eye_f30_ocr_pages
           WHERE tenant_id = ?`,
        )
        .get(tenantId);
      return Number(row?.cnt || 0);
    },

    findAttachmentBySha256({ tenantId, sha256Hex }) {
      const row = db
        .prepare(
          `SELECT * FROM gods_eye_f30_attachments
           WHERE tenant_id = ? AND sha256_hex = ?
           ORDER BY created_at ASC
           LIMIT 1`,
        )
        .get(tenantId, sha256Hex);
      return hydrateAttachment(row);
    },

    insertAttachment({
      tenantId,
      jobId,
      filename,
      mimeType,
      sizeBytes,
      sha256Hex,
      extractedText = '',
      status = 'ingested',
    }) {
      const id = `att_${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO gods_eye_f30_attachments
          (id, tenant_id, job_id, filename, mime_type, size_bytes, sha256_hex, extracted_text, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        tenantId,
        jobId,
        filename,
        mimeType,
        sizeBytes,
        sha256Hex,
        extractedText,
        status,
        now,
      );
      const row = db
        .prepare(
          `SELECT * FROM gods_eye_f30_attachments
           WHERE tenant_id = ? AND id = ?`,
        )
        .get(tenantId, id);
      return hydrateAttachment(row);
    },

    listAttachments({ tenantId, jobId }) {
      const rows = db
        .prepare(
          `SELECT * FROM gods_eye_f30_attachments
           WHERE tenant_id = ? AND job_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(tenantId, jobId);
      return rows.map(hydrateAttachment);
    },

    deleteAttachmentsForJob({ tenantId, jobId }) {
      const res = db
        .prepare(
          `DELETE FROM gods_eye_f30_attachments
           WHERE tenant_id = ? AND job_id = ?`,
        )
        .run(tenantId, jobId);
      return Number(res.changes || 0);
    },

    countAttachments({ tenantId }) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM gods_eye_f30_attachments
           WHERE tenant_id = ?`,
        )
        .get(tenantId);
      return Number(row?.cnt || 0);
    },
  };
}
