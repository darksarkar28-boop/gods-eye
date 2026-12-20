import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  buildCloudEvent,
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';
import {
  buildDeterministicHtmlAst,
  computePdfChecksum,
  CONTRACT_ID,
  CONTRACT_NAME,
  EVENT_TYPE,
  FEATURE_ID,
  renderDeterministicPdfBytes,
} from './r01_deterministic_pdf_branded_report_export_adapter.js';

const PRIMARY_TABLE = 'gods_eye_document_export_jobs_f24';
const ARTIFACTS_TABLE = 'gods_eye_f24_rendered_artifacts';
const SLA_P95_TARGET_MS = 900;
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;
const BREAKER_COOLDOWN_MS = 30_000;

/**
 * Sliding-window circuit breaker (5 failures within 30s -> OPEN for 30s).
 */
function createSlidingWindowBreaker({
  failureThreshold = BREAKER_FAILURE_THRESHOLD,
  windowMs = BREAKER_WINDOW_MS,
  cooldownMs = BREAKER_COOLDOWN_MS,
} = {}) {
  /** @type {number[]} */
  let failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts >= cutoff);
  };

  return {
    getState(nowMs = Date.now()) {
      prune(nowMs);
      if (openUntil > nowMs) return 'OPEN';
      if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
      return failureTimestamps.length > 0 ? 'DEGRADED' : 'CLOSED';
    },
    getFailureCount(nowMs = Date.now()) {
      prune(nowMs);
      return failureTimestamps.length;
    },
    async execute(primaryFn, fallbackFn, nowMs = Date.now()) {
      prune(nowMs);
      if (openUntil > nowMs) {
        const data = await fallbackFn({
          reason: 'circuit_open',
          circuitState: 'OPEN',
        });
        return { data, fallbackUsed: true, circuitState: 'OPEN' };
      }
      try {
        const data = await primaryFn();
        failureTimestamps = [];
        openUntil = 0;
        return { data, fallbackUsed: false, circuitState: 'CLOSED' };
      } catch (err) {
        failureTimestamps.push(nowMs);
        if (failureTimestamps.length >= failureThreshold) {
          openUntil = nowMs + cooldownMs;
        }
        const circuitState = openUntil > nowMs ? 'OPEN' : 'DEGRADED';
        const data = await fallbackFn({
          reason: err?.message || 'render_error',
          circuitState,
        });
        return { data, fallbackUsed: true, circuitState };
      }
    },
    reset() {
      failureTimestamps = [];
      openUntil = 0;
    },
  };
}

/**
 * Hydrate a rendered artifact row from SQLite into camelCase.
 * @param {Record<string, any> | undefined} row
 */
function hydrateArtifact(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    jobId: row.job_id,
    templateId: row.template_id,
    htmlAst: JSON.parse(row.html_ast_json),
    pdfBase64: row.pdf_base64,
    pdfByteLength: Number(row.pdf_byte_length),
    checksum: row.checksum,
    renderLatencyMs: Number(row.render_latency_ms),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/**
 * Compute nearest-rank P95 from a numeric array.
 * @param {number[]} values
 * @returns {number}
 */
function computeP95(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.ceil(sorted.length * 0.95) - 1);
  return Number(sorted[idx].toFixed(3));
}

/**
 * Create the Layer 2 service for R32-F24 (R01 Deterministic PDF & Branded Report Export).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF24Service(db) {
  const repo = createSqliteRepository({
    db,
    tableName: PRIMARY_TABLE,
    featureId: FEATURE_ID,
    eventType: EVENT_TYPE,
  });
  const breaker = createSlidingWindowBreaker();

  const contract = {
    id: CONTRACT_ID,
    name: CONTRACT_NAME,
    featureId: FEATURE_ID,
  };

  return {
    contract,
    eventType: EVENT_TYPE,

    create({
      tenantId,
      actorId,
      title,
      status = 'active',
      idempotencyKey,
      payload = {},
    }) {
      if (!tenantId) {
        const err = new Error('tenantId is required');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }
      if (!title || typeof title !== 'string' || !title.trim()) {
        const err = new Error('title must be a non-empty string');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }
      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }
      const start = performance.now();
      const result = repo.create({
        tenantId,
        title: title.trim(),
        status,
        payload,
        actorId: actorId || 'system',
      });
      const latencyMs = performance.now() - start;
      repo.recordUsage({
        tenantId,
        actorId: actorId || 'system',
        action: 'create',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response: result });
      }
      return result;
    },

    getById(tenantId, id) {
      return repo.getById({ tenantId, id });
    },

    list(tenantId, opts = {}) {
      return repo.list({ tenantId, ...opts });
    },

    update({ tenantId, actorId, id, expectedVersion, title, status, payload }) {
      const start = performance.now();
      const result = repo.update({
        tenantId,
        id,
        expectedVersion,
        title,
        status,
        payload,
        actorId: actorId || 'system',
      });
      const latencyMs = performance.now() - start;
      repo.recordUsage({
        tenantId,
        actorId: actorId || 'system',
        action: 'update',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return result;
    },

    remove(tenantId, id, actorId) {
      const start = performance.now();
      const result = repo.delete({
        tenantId,
        id,
        actorId: actorId || 'system',
      });
      const latencyMs = performance.now() - start;
      repo.recordUsage({
        tenantId,
        actorId: actorId || 'system',
        action: 'delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return result;
    },

    /**
     * Render a deterministic HTML AST + %PDF-1.4 artifact, compute SHA-256 over the PDF bytes,
     * persist in gods_eye_f24_rendered_artifacts, and enforce SLA + circuit breaker.
     */
    async renderReport({
      tenantId,
      actorId = 'system',
      jobId,
      templateId = 'executive-sitrep',
      title,
      brand = {},
      sections = [],
      simulateFailure = false,
    }) {
      if (!tenantId) {
        const err = new Error('tenantId is required');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }
      if (!title || typeof title !== 'string' || !title.trim()) {
        const err = new Error('title must be a non-empty string');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }
      if (!Array.isArray(sections)) {
        const err = new Error('sections must be an array');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }

      const cleanTitle = title.trim();
      const resolvedJobId = jobId || crypto.randomUUID();
      const start = performance.now();

      const outcome = await breaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated PDF renderer failure');
          }
          const htmlAst = buildDeterministicHtmlAst({
            templateId,
            title: cleanTitle,
            brand,
            sections,
          });
          const pdfBuffer = renderDeterministicPdfBytes({
            title: cleanTitle,
            brand,
            sections,
          });
          const checksum = computePdfChecksum(pdfBuffer);
          const renderLatencyMs = Number(
            (performance.now() - start).toFixed(3),
          );
          const artifactId = crypto.randomUUID();
          const createdAt = new Date().toISOString();
          const pdfBase64 = pdfBuffer.toString('base64');
          const pdfByteLength = pdfBuffer.length;

          db.prepare(
            `INSERT INTO ${ARTIFACTS_TABLE}
              (id, tenant_id, job_id, template_id, html_ast_json, pdf_base64, pdf_byte_length, checksum, render_latency_ms, created_by, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ).run(
            artifactId,
            tenantId,
            resolvedJobId,
            String(templateId || 'executive-sitrep'),
            JSON.stringify(htmlAst),
            pdfBase64,
            pdfByteLength,
            checksum,
            renderLatencyMs,
            actorId,
            createdAt,
          );

          const artifact = hydrateArtifact(
            db
              .prepare(
                `SELECT * FROM ${ARTIFACTS_TABLE} WHERE tenant_id = ? AND id = ?`,
              )
              .get(tenantId, artifactId),
          );

          return {
            artifact,
            checksum,
            pdfByteLength,
            renderLatencyMs,
            slaCompliant: renderLatencyMs < SLA_P95_TARGET_MS,
          };
        },
        async ({ reason, circuitState }) => {
          const fallbackAst = buildDeterministicHtmlAst({
            templateId: 'ses-2-fallback',
            title: cleanTitle,
            brand,
            sections: [
              {
                heading: '[SES-2] Degraded Export Fallback',
                body: `Primary PDF render unavailable (${reason}). Returning deterministic metadata summary.`,
              },
            ],
          });
          const fallbackLatencyMs = Number(
            (performance.now() - start).toFixed(3),
          );
          const fallbackChecksum = sha256Json({
            fallback: 'SES-2',
            reason,
            templateId,
            title: cleanTitle,
          });
          return {
            artifact: null,
            fallbackTag: '[SES-2]',
            degraded: true,
            reason,
            circuitState,
            htmlAst: fallbackAst,
            checksum: fallbackChecksum,
            pdfByteLength: 0,
            renderLatencyMs: fallbackLatencyMs,
            slaCompliant: fallbackLatencyMs < SLA_P95_TARGET_MS,
          };
        },
      );

      const totalLatencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'render_report',
        units: 1,
        latencyMs: totalLatencyMs,
        fallbackUsed: outcome.fallbackUsed,
      });

      const event = buildCloudEvent({
        type: EVENT_TYPE,
        source: `/gods-eye/${FEATURE_ID.toLowerCase()}`,
        subject: `${resolvedJobId}:${outcome.fallbackUsed ? 'fallback' : 'rendered'}`,
        tenantId,
        data: {
          contract: CONTRACT_ID,
          jobId: resolvedJobId,
          templateId,
          artifactId: outcome.data.artifact?.id || null,
          checksum: outcome.data.checksum,
          pdfByteLength: outcome.data.pdfByteLength,
          renderLatencyMs: outcome.data.renderLatencyMs,
          slaCompliant: outcome.data.slaCompliant,
          fallbackUsed: outcome.fallbackUsed,
          circuitState: outcome.circuitState,
        },
      });

      return {
        ...outcome.data,
        fallbackUsed: outcome.fallbackUsed,
        circuitState: outcome.circuitState,
        event,
      };
    },

    listArtifacts(tenantId, opts = {}) {
      const safeLimit = Math.min(Math.max(Number(opts.limit) || 50, 1), 200);
      const safeOffset = Math.max(Number(opts.offset) || 0, 0);
      const hasJob = Boolean(opts.jobId);
      const where = hasJob
        ? 'WHERE tenant_id = ? AND job_id = ?'
        : 'WHERE tenant_id = ?';
      const args = hasJob ? [tenantId, opts.jobId] : [tenantId];

      const rows = db
        .prepare(
          `SELECT * FROM ${ARTIFACTS_TABLE} ${where}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...args, safeLimit, safeOffset);
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${ARTIFACTS_TABLE} ${where}`)
        .get(...args);

      return {
        items: rows.map(hydrateArtifact),
        total: Number(totalRow?.cnt || 0),
        limit: safeLimit,
        offset: safeOffset,
      };
    },

    getArtifactById(tenantId, id) {
      const row = db
        .prepare(
          `SELECT * FROM ${ARTIFACTS_TABLE} WHERE tenant_id = ? AND id = ?`,
        )
        .get(tenantId, id);
      return hydrateArtifact(row);
    },

    getTelemetry(tenantId) {
      const usage = repo.getUsageSummary({ tenantId });
      const latencyRows = db
        .prepare(
          `SELECT render_latency_ms FROM ${ARTIFACTS_TABLE}
           WHERE tenant_id = ?
           ORDER BY created_at DESC`,
        )
        .all(tenantId);
      const latencies = latencyRows.map((r) => Number(r.render_latency_ms));
      const avgRenderLatencyMs =
        latencies.length > 0
          ? Number(
              (
                latencies.reduce((acc, v) => acc + v, 0) / latencies.length
              ).toFixed(3),
            )
          : 0;
      const p95RenderLatencyMs = computeP95(latencies);
      const slaPassCount = latencies.filter(
        (v) => v < SLA_P95_TARGET_MS,
      ).length;
      const slaComplianceRate =
        latencies.length > 0
          ? Number((slaPassCount / latencies.length).toFixed(4))
          : 1;

      return {
        featureId: FEATURE_ID,
        contract,
        eventType: EVENT_TYPE,
        slaTargetP95Ms: SLA_P95_TARGET_MS,
        circuitState: breaker.getState(),
        circuitFailuresInWindow: breaker.getFailureCount(),
        usage,
        artifacts: {
          totalArtifacts: latencies.length,
          avgRenderLatencyMs,
          p95RenderLatencyMs,
          slaComplianceRate,
        },
      };
    },
  };
}
