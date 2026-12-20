import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F32_TABLE = 'gods_eye_installed_extensions_f32';
export const F32_CONTRACT = 'internal.core.v1';
export const F32_EVENT_TYPE =
  'com.aether.r32.sandboxed_plugin_marketplace_hook_runtime.v1';
export const ALLOWED_CAPABILITIES = Object.freeze([
  'globe:read',
  'alerts:read',
  'alerts:emit',
  'telemetry:read',
  'ui:panel',
]);

const EXECUTIONS_TABLE = 'gods_eye_f32_hook_executions';

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function mapExecutionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    extensionId: row.extension_id,
    hookName: row.hook_name,
    capabilities: parseJsonSafe(row.capabilities_json, []),
    result: parseJsonSafe(row.result_json, {}),
    coldStartMs: Number(row.cold_start_ms),
    status: row.status,
    checksum: row.checksum,
    executedAt: row.executed_at,
  };
}

/**
 * Layer 1 SQLite persistence adapter for R32-F32
 * (Sandboxed Plugin & Marketplace Hook Runtime).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF32Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F32_TABLE,
    featureId: 'R32-F32',
    eventType: F32_EVENT_TYPE,
  });

  const insertExecutionStmt = db.prepare(`
    INSERT INTO ${EXECUTIONS_TABLE} (
      id,
      tenant_id,
      extension_id,
      hook_name,
      capabilities_json,
      result_json,
      cold_start_ms,
      status,
      checksum,
      executed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listExecutionsByExtStmt = db.prepare(`
    SELECT id, tenant_id, extension_id, hook_name, capabilities_json,
           result_json, cold_start_ms, status, checksum, executed_at
    FROM ${EXECUTIONS_TABLE}
    WHERE tenant_id = ? AND extension_id = ?
    ORDER BY executed_at DESC
    LIMIT ?
  `);

  const listExecutionsByTenantStmt = db.prepare(`
    SELECT id, tenant_id, extension_id, hook_name, capabilities_json,
           result_json, cold_start_ms, status, checksum, executed_at
    FROM ${EXECUTIONS_TABLE}
    WHERE tenant_id = ?
    ORDER BY executed_at DESC
    LIMIT ?
  `);

  const deleteExecutionsByExtStmt = db.prepare(`
    DELETE FROM ${EXECUTIONS_TABLE}
    WHERE tenant_id = ? AND extension_id = ?
  `);

  const countExecutionsStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM ${EXECUTIONS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    repo,
    list(params) {
      return repo.list(params);
    },
    getById(params) {
      return repo.getById(params);
    },
    create(params) {
      return repo.create(params);
    },
    update(params) {
      return repo.update(params);
    },
    delete(params) {
      return repo.delete(params);
    },
    checkIdempotency(params) {
      return repo.getIdempotent(params);
    },
    saveIdempotency(params) {
      return repo.saveIdempotent(params);
    },
    recordExecution({
      tenantId,
      id = `exec_${crypto.randomUUID()}`,
      extensionId,
      hookName,
      capabilities = [],
      result = {},
      coldStartMs = 0,
      status = 'ok',
      executedAt = new Date().toISOString(),
    }) {
      const normalizedCapabilities = Array.isArray(capabilities)
        ? capabilities
        : [];
      const checksum = sha256Json({
        id,
        tenantId,
        extensionId,
        hookName,
        capabilities: normalizedCapabilities,
        result,
        coldStartMs,
        status,
        executedAt,
      });

      insertExecutionStmt.run(
        id,
        tenantId,
        extensionId,
        hookName,
        JSON.stringify(normalizedCapabilities),
        JSON.stringify(result),
        Number(coldStartMs),
        status,
        checksum,
        executedAt,
      );

      return {
        id,
        tenantId,
        extensionId,
        hookName,
        capabilities: normalizedCapabilities,
        result,
        coldStartMs: Number(coldStartMs),
        status,
        checksum,
        executedAt,
      };
    },
    listExecutions({ tenantId, extensionId, limit = 50 }) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
      const rows = extensionId
        ? listExecutionsByExtStmt.all(tenantId, extensionId, safeLimit)
        : listExecutionsByTenantStmt.all(tenantId, safeLimit);
      return rows.map(mapExecutionRow);
    },
    deleteExecutionsByExtension({ tenantId, extensionId }) {
      const info = deleteExecutionsByExtStmt.run(tenantId, extensionId);
      return Number(info?.changes ?? 0);
    },
    countExecutions({ tenantId }) {
      const row = countExecutionsStmt.get(tenantId);
      return Number(row?.count ?? 0);
    },
  };
}
