import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F39_TABLE = 'gods_eye_desktop_sync_state_f39';
export const F39_CONTRACT = 'contracts.desktop.shell.v1';
export const F39_EVENT_TYPE =
  'com.aether.r32.standalone_desktop_application.v1';

const CONFLICT_TABLE = 'gods_eye_f39_conflict_diffs';
const FEATURE_ID = 'R32-F39';

/**
 * Hydrate a conflict diff row from SQLite into a domain object.
 * @param {Record<string, any> | undefined} row
 */
function hydrateConflict(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    deviceId: row.device_id,
    entityKey: row.entity_key,
    localSeq: Number(row.local_seq),
    remoteSeq: Number(row.remote_seq),
    resolution: row.resolution,
    diff: JSON.parse(row.diff_json || '{}'),
    checksum: row.checksum,
    recordedAt: row.recorded_at,
  };
}

/**
 * Create the SQLite-backed persistence adapter for R32-F39 (Standalone Desktop Application).
 * Wraps createSqliteRepository for gods_eye_desktop_sync_state_f39 plus prepared statements
 * for the supporting gods_eye_f39_conflict_diffs table.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF39Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F39_TABLE,
    featureId: FEATURE_ID,
    eventType: F39_EVENT_TYPE,
  });

  const insertConflictStmt = db.prepare(
    `INSERT INTO ${CONFLICT_TABLE}
      (id, tenant_id, device_id, entity_key, local_seq, remote_seq, resolution, diff_json, checksum, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const listConflictsStmt = db.prepare(
    `SELECT * FROM ${CONFLICT_TABLE}
     WHERE tenant_id = ? AND device_id = ?
     ORDER BY recorded_at DESC, rowid DESC
     LIMIT ?`,
  );

  const listTenantConflictsStmt = db.prepare(
    `SELECT * FROM ${CONFLICT_TABLE}
     WHERE tenant_id = ?
     ORDER BY recorded_at DESC, rowid DESC
     LIMIT ?`,
  );

  const deleteConflictsForDeviceStmt = db.prepare(
    `DELETE FROM ${CONFLICT_TABLE}
     WHERE tenant_id = ? AND device_id = ?`,
  );

  const countConflictsForDeviceStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM ${CONFLICT_TABLE}
     WHERE tenant_id = ? AND device_id = ?`,
  );

  const countTenantConflictsStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM ${CONFLICT_TABLE}
     WHERE tenant_id = ?`,
  );

  /**
   * Compute a deterministic SHA-256 hex digest over any JSON-serializable payload.
   * @param {unknown} payload
   * @returns {string}
   */
  function digestPayload(payload) {
    return sha256Json(payload);
  }

  return {
    tableName: F39_TABLE,
    contract: F39_CONTRACT,
    eventType: F39_EVENT_TYPE,
    featureId: FEATURE_ID,

    // Primary repository operations
    create: (params) => repo.create(params),
    getById: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    delete: (params) => repo.delete(params),
    getIdempotent: (params) => repo.getIdempotent(params),
    saveIdempotent: (params) => repo.saveIdempotent(params),
    recordUsage: (params) => repo.recordUsage(params),
    getUsageSummary: (params) => repo.getUsageSummary(params),
    listAuditEvents: (params) => repo.listAuditEvents(params),

    // Deterministic SHA-256 payload digest helper
    digestPayload,

    /**
     * Record a conflict diff row for a device sequence/delta conflict.
     */
    insertConflict({
      id = `f39_cf_${crypto.randomUUID()}`,
      tenantId,
      deviceId,
      entityKey,
      localSeq = 0,
      remoteSeq = 0,
      resolution = 'pending',
      diff = {},
      recordedAt = new Date().toISOString(),
    }) {
      const safeLocalSeq = Number(localSeq) || 0;
      const safeRemoteSeq = Number(remoteSeq) || 0;
      const checksum = digestPayload({
        id,
        tenantId,
        deviceId,
        entityKey,
        localSeq: safeLocalSeq,
        remoteSeq: safeRemoteSeq,
        resolution,
        diff,
        recordedAt,
      });

      insertConflictStmt.run(
        id,
        tenantId,
        deviceId,
        entityKey,
        safeLocalSeq,
        safeRemoteSeq,
        resolution,
        JSON.stringify(diff),
        checksum,
        recordedAt,
      );

      return {
        id,
        tenantId,
        deviceId,
        entityKey,
        localSeq: safeLocalSeq,
        remoteSeq: safeRemoteSeq,
        resolution,
        diff,
        checksum,
        recordedAt,
      };
    },

    /**
     * List recorded conflict diffs for a tenant (optionally filtered by deviceId).
     */
    listConflicts({ tenantId, deviceId = null, limit = 50 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const rows = deviceId
        ? listConflictsStmt.all(tenantId, deviceId, safeLimit)
        : listTenantConflictsStmt.all(tenantId, safeLimit);
      return rows.map(hydrateConflict);
    },

    /**
     * Delete all conflict diff rows associated with a device (cascading cleanup).
     */
    deleteConflictsForDevice({ tenantId, deviceId }) {
      const res = deleteConflictsForDeviceStmt.run(tenantId, deviceId);
      return { deleted: Number(res?.changes || 0), deviceId };
    },

    /**
     * Count recorded conflict diffs for a tenant (optionally scoped to a deviceId).
     */
    countConflicts({ tenantId, deviceId = null }) {
      const row = deviceId
        ? countConflictsForDeviceStmt.get(tenantId, deviceId)
        : countTenantConflictsStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },
  };
}
