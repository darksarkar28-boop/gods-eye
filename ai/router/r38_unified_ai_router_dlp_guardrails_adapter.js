import crypto from 'node:crypto';
import { createSqliteRepository } from '../../core/db/sqliteClient.js';
import {
  F10_CONTRACT_ID,
  F10_CONTRACT_SCHEMA,
  F10_DLP_AUDIT_TABLE,
  F10_EVENT_TYPE,
  F10_FEATURE_ID,
  F10_ROUTE_SLUG,
  F10_TABLE_NAME,
} from './r38_unified_ai_router_dlp_guardrails_schema.js';

/**
 * Hydrate a SQLite row from `gods_eye_dlp_audit_events_f10` into a domain record.
 * @param {Record<string, unknown> | undefined} row
 */
function hydrateDlpAuditRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    tenantId: String(row.tenant_id),
    traceId: row.trace_id != null ? String(row.trace_id) : null,
    actorId: String(row.actor_id),
    dlpMode: String(row.dlp_mode),
    actionTaken: String(row.action_taken),
    findingsCount: Number(row.findings_count || 0),
    findings: JSON.parse(String(row.findings_json || '[]')),
    promptSha256: String(row.prompt_sha256),
    createdAt: String(row.created_at),
  };
}

/**
 * Create the SQLite-backed persistence adapter for Feature R32-F10
 * ("R38 Unified AI Router & DLP Guardrails").
 *
 * All entity state, idempotency records, hash-chained CloudEvents audit logs,
 * DLP audit trail entries (`gods_eye_dlp_audit_events_f10`), and usage ledger
 * entries are persisted directly in SQLite (zero in-memory Map/array entity storage).
 *
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF10Adapter({ db }) {
  if (!db) {
    throw new Error('createF10Adapter requires a live SQLite db instance');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${F10_DLP_AUDIT_TABLE} (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      trace_id TEXT,
      actor_id TEXT NOT NULL,
      dlp_mode TEXT NOT NULL,
      action_taken TEXT NOT NULL,
      findings_count INTEGER NOT NULL DEFAULT 0,
      findings_json TEXT NOT NULL,
      prompt_sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_gods_eye_dlp_audit_f10_tenant_created
      ON ${F10_DLP_AUDIT_TABLE} (tenant_id, created_at DESC);
  `);

  const repo = createSqliteRepository({
    db,
    tableName: F10_TABLE_NAME,
    featureId: F10_FEATURE_ID,
    eventType: F10_EVENT_TYPE,
  });

  const insertDlpAuditStmt = db.prepare(
    `INSERT INTO ${F10_DLP_AUDIT_TABLE}
      (id, tenant_id, trace_id, actor_id, dlp_mode, action_taken, findings_count, findings_json, prompt_sha256, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const selectDlpAuditByIdStmt = db.prepare(
    `SELECT id, tenant_id, trace_id, actor_id, dlp_mode, action_taken, findings_count, findings_json, prompt_sha256, created_at
     FROM ${F10_DLP_AUDIT_TABLE}
     WHERE id = ? AND tenant_id = ?`,
  );

  const listDlpAuditStmt = db.prepare(
    `SELECT id, tenant_id, trace_id, actor_id, dlp_mode, action_taken, findings_count, findings_json, prompt_sha256, created_at
     FROM ${F10_DLP_AUDIT_TABLE}
     WHERE tenant_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
  );

  return {
    featureId: F10_FEATURE_ID,
    routeSlug: F10_ROUTE_SLUG,
    eventType: F10_EVENT_TYPE,
    tableName: F10_TABLE_NAME,
    dlpAuditTableName: F10_DLP_AUDIT_TABLE,
    contractId: F10_CONTRACT_ID,
    contractSchema: F10_CONTRACT_SCHEMA,
    repo,

    /**
     * Look up a previously stored idempotent response for a tenant.
     * @param {{ tenantId: string, idempotencyKey?: string }} params
     */
    getIdempotent(params) {
      return repo.getIdempotent(params);
    },

    /**
     * Persist an idempotent response for a tenant.
     * @param {{ tenantId: string, idempotencyKey?: string, response: unknown }} params
     */
    saveIdempotent(params) {
      return repo.saveIdempotent(params);
    },

    /**
     * Record a usage ledger entry for Feature R32-F10.
     * @param {{ tenantId: string, actorId: string, action: string, units?: number, latencyMs?: number, fallbackUsed?: boolean }} params
     */
    recordUsage(params) {
      return repo.recordUsage(params);
    },

    /**
     * Retrieve aggregated usage telemetry for a tenant.
     * @param {{ tenantId: string }} params
     */
    getUsageSummary(params) {
      return repo.getUsageSummary(params);
    },

    /**
     * Persist a new AI routing trace record with hash-chained CloudEvent audit.
     * @param {{ tenantId: string, id?: string, title: string, status?: string, payload: unknown, actorId: string, checksum?: string }} params
     */
    create(params) {
      return repo.create(params);
    },

    /**
     * Retrieve a single AI routing trace record by ID scoped to tenantId.
     * @param {{ tenantId: string, id: string }} params
     */
    getById(params) {
      return repo.getById(params);
    },

    /**
     * List AI routing trace records for a tenant with optional status filter and pagination.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    list(params) {
      return repo.list(params);
    },

    /**
     * Update an existing AI routing trace record with optimistic version locking.
     * @param {{ tenantId: string, id: string, expectedVersion?: number, title?: string, status?: string, payload?: unknown, actorId: string, checksum?: string }} params
     */
    update(params) {
      return repo.update(params);
    },

    /**
     * Delete an AI routing trace record and its scoped audit events.
     * @param {{ tenantId: string, id: string, actorId: string }} params
     */
    delete(params) {
      return repo.delete(params);
    },

    /**
     * List hash-chained CloudEvent audit entries for Feature R32-F10.
     * @param {{ tenantId: string, entityId?: string | null }} params
     */
    listAuditEvents(params) {
      return repo.listAuditEvents(params);
    },

    /**
     * Persist a DLP guardrail audit event into `gods_eye_dlp_audit_events_f10`.
     * @param {{
     *   id?: string,
     *   tenantId: string,
     *   traceId?: string | null,
     *   actorId?: string,
     *   dlpMode: 'redact' | 'block',
     *   actionTaken: 'allowed' | 'redacted' | 'blocked',
     *   findingsCount?: number,
     *   findings?: Array<Record<string, unknown>>,
     *   promptSha256: string,
     *   createdAt?: string,
     * }} params
     */
    recordDlpAudit({
      id = crypto.randomUUID(),
      tenantId,
      traceId = null,
      actorId = 'system',
      dlpMode = 'redact',
      actionTaken,
      findingsCount,
      findings = [],
      promptSha256,
      createdAt = new Date().toISOString(),
    }) {
      const normalizedFindings = Array.isArray(findings) ? findings : [];
      const resolvedCount = Number.isFinite(findingsCount)
        ? Number(findingsCount)
        : normalizedFindings.length;
      const resolvedAction =
        actionTaken ||
        (resolvedCount > 0
          ? dlpMode === 'block'
            ? 'blocked'
            : 'redacted'
          : 'allowed');
      const resolvedTraceId =
        traceId !== undefined && traceId !== null && String(traceId).length > 0
          ? String(traceId)
          : `dlp_${crypto.randomUUID()}`;
      const resolvedPromptHash =
        typeof promptSha256 === 'string' && promptSha256.length > 0
          ? promptSha256
          : crypto.createHash('sha256').update('', 'utf8').digest('hex');

      insertDlpAuditStmt.run(
        id,
        tenantId,
        resolvedTraceId,
        actorId,
        dlpMode,
        resolvedAction,
        resolvedCount,
        JSON.stringify(normalizedFindings),
        resolvedPromptHash,
        createdAt,
      );

      return hydrateDlpAuditRow(selectDlpAuditByIdStmt.get(id, tenantId));
    },

    /**
     * List persisted DLP audit events for a tenant ordered newest first.
     * @param {{ tenantId: string, limit?: number }} params
     */
    listDlpAudit({ tenantId, limit = 50 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const rows = listDlpAuditStmt.all(tenantId, safeLimit);
      return rows.map(hydrateDlpAuditRow);
    },
  };
}
