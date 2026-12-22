import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F75_TABLE = 'gods_eye_tauri_workstations_f75';
export const F75_SNAPS_TABLE = 'gods_eye_f75_cache_snapshots';
export const F75_CONTRACT = 'internal.core.v1';
export const F75_EVENT_TYPE =
  'com.aether.r32.native_tauri_desktop_tactical_workstation.v1';

/**
 * SQLite persistence adapter for R32-F75 (Native Tauri Desktop Tactical Workstation).
 */
export function createF75Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F75_TABLE,
    featureId: 'R32-F75',
    eventType: F75_EVENT_TYPE,
  });

  const insertSnapStmt = db.prepare(`
    INSERT INTO ${F75_SNAPS_TABLE} (
      id,
      tenant_id,
      workstation_id,
      dataset_size_gb,
      gpu_backend,
      encrypted_cache_meta,
      cache_iv,
      cache_auth_tag,
      offline_replay_60fps,
      checksum,
      snapshotted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listSnapsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      workstation_id,
      dataset_size_gb,
      gpu_backend,
      encrypted_cache_meta,
      cache_iv,
      cache_auth_tag,
      offline_replay_60fps,
      checksum,
      snapshotted_at
    FROM ${F75_SNAPS_TABLE}
    WHERE tenant_id = ? AND workstation_id = ?
    ORDER BY snapshotted_at DESC
    LIMIT ?
  `);

  const deleteSnapsStmt = db.prepare(`
    DELETE FROM ${F75_SNAPS_TABLE}
    WHERE tenant_id = ? AND workstation_id = ?
  `);

  const countSnapsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F75_SNAPS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F75_TABLE,
    snapshotsTable: F75_SNAPS_TABLE,
    contract: F75_CONTRACT,
    eventType: F75_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteSnapsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertSnapshot({
      tenantId,
      workstationId,
      datasetSizeGb,
      gpuBackend,
      encryptedCacheMeta,
      cacheIv,
      cacheAuthTag,
      offlineReplay60fps,
      snapshottedAt,
    }) {
      const id = `f75_snap_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || '');
      const safeWorkstationId = String(workstationId || 'default-workstation');
      const safeDatasetSizeGb = Number.isFinite(Number(datasetSizeGb))
        ? Number(datasetSizeGb)
        : 0;
      const safeGpuBackend = String(gpuBackend || 'webgpu');
      const safeEncryptedCacheMeta = String(encryptedCacheMeta || '');
      const safeCacheIv = String(cacheIv || '');
      const safeCacheAuthTag = String(cacheAuthTag || '');
      const safeOfflineReplay60fps = Boolean(offlineReplay60fps);
      const ts = snapshottedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        workstationId: safeWorkstationId,
        datasetSizeGb: safeDatasetSizeGb,
        gpuBackend: safeGpuBackend,
        encryptedCacheMeta: safeEncryptedCacheMeta,
        cacheIv: safeCacheIv,
        cacheAuthTag: safeCacheAuthTag,
        offlineReplay60fps: safeOfflineReplay60fps,
        snapshottedAt: ts,
      });
      insertSnapStmt.run(
        id,
        safeTenantId,
        safeWorkstationId,
        safeDatasetSizeGb,
        safeGpuBackend,
        safeEncryptedCacheMeta,
        safeCacheIv,
        safeCacheAuthTag,
        safeOfflineReplay60fps ? 1 : 0,
        checksum,
        ts,
      );
      return {
        id,
        tenantId: safeTenantId,
        workstationId: safeWorkstationId,
        datasetSizeGb: safeDatasetSizeGb,
        gpuBackend: safeGpuBackend,
        encryptedCacheMeta: safeEncryptedCacheMeta,
        cacheIv: safeCacheIv,
        cacheAuthTag: safeCacheAuthTag,
        offlineReplay60fps: safeOfflineReplay60fps,
        checksum,
        snapshottedAt: ts,
      };
    },
    listSnapshots(tenantId, workstationId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listSnapsStmt
        .all(tenantId, workstationId, safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          workstationId: row.workstation_id,
          datasetSizeGb: row.dataset_size_gb,
          gpuBackend: row.gpu_backend,
          encryptedCacheMeta: row.encrypted_cache_meta,
          cacheIv: row.cache_iv,
          cacheAuthTag: row.cache_auth_tag,
          offlineReplay60fps: Boolean(row.offline_replay_60fps),
          checksum: row.checksum,
          snapshottedAt: row.snapshotted_at,
        }));
    },
    countSnapshots(tenantId) {
      const row = countSnapsStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },
    recordUsageLedger({
      tenantId,
      actorId,
      action,
      units = 1,
      latencyMs = 0,
      fallbackUsed = false,
    }) {
      repo.recordUsage({
        tenantId,
        actorId,
        action,
        units,
        latencyMs,
        fallbackUsed,
      });
    },
  };
}
