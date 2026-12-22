import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F59_TABLE = 'gods_eye_gpu_instance_pools_f59';
export const F59_FRAMES_TABLE = 'gods_eye_f59_frame_telemetry';
export const F59_CONTRACT = 'internal.core.v1';
export const F59_EVENT_TYPE =
  'com.aether.r32.webgl2_gpu_instancing_500k_entities.v1';

/**
 * SQLite persistence adapter for R32-F59 (WebGL2 GPU Instancing for 500k Entities).
 */
export function createF59Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F59_TABLE,
    featureId: 'R32-F59',
    eventType: F59_EVENT_TYPE,
  });

  const insertFrameStmt = db.prepare(`
    INSERT INTO ${F59_FRAMES_TABLE} (
      id,
      tenant_id,
      pool_id,
      gpu_tier,
      entity_count,
      active_lod_cap,
      cluster_lod_active,
      instanced_draw_calls,
      frame_time_ms,
      achieved_fps,
      checksum,
      recorded_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listFramesStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      pool_id,
      gpu_tier,
      entity_count,
      active_lod_cap,
      cluster_lod_active,
      instanced_draw_calls,
      frame_time_ms,
      achieved_fps,
      checksum,
      recorded_at
    FROM ${F59_FRAMES_TABLE}
    WHERE tenant_id = ? AND pool_id = ?
    ORDER BY recorded_at DESC
    LIMIT ?
  `);

  const deleteFramesStmt = db.prepare(`
    DELETE FROM ${F59_FRAMES_TABLE}
    WHERE tenant_id = ? AND pool_id = ?
  `);

  const countFramesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F59_FRAMES_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F59_TABLE,
    framesTable: F59_FRAMES_TABLE,
    contract: F59_CONTRACT,
    eventType: F59_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteFramesStmt.run(String(tenantId || ''), String(id || ''));
      return repo.delete({ tenantId, actorId, id });
    },
    insertFrameTelemetry({
      tenantId,
      poolId,
      gpuTier,
      entityCount,
      activeLodCap,
      clusterLodActive,
      instancedDrawCalls,
      frameTimeMs,
      achievedFps,
      recordedAt,
    }) {
      const id = `f59_frm_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || '');
      const safePoolId = String(poolId || '');
      const safeGpuTier = String(gpuTier || 'desktop_rtx');
      const safeEntityCount = Number.isFinite(Number(entityCount))
        ? Math.max(0, Math.trunc(Number(entityCount)))
        : 0;
      const safeActiveLodCap = Number.isFinite(Number(activeLodCap))
        ? Math.max(0, Math.trunc(Number(activeLodCap)))
        : 500000;
      const safeClusterLodActive = Boolean(clusterLodActive);
      const safeInstancedDrawCalls = Number.isFinite(Number(instancedDrawCalls))
        ? Math.max(1, Math.trunc(Number(instancedDrawCalls)))
        : 1;
      const safeFrameTimeMs = Number.isFinite(Number(frameTimeMs))
        ? Math.max(0, Number(Number(frameTimeMs).toFixed(3)))
        : 0;
      const safeAchievedFps = Number.isFinite(Number(achievedFps))
        ? Math.max(0, Number(Number(achievedFps).toFixed(2)))
        : 0;
      const ts = recordedAt ? String(recordedAt) : new Date().toISOString();

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        poolId: safePoolId,
        gpuTier: safeGpuTier,
        entityCount: safeEntityCount,
        activeLodCap: safeActiveLodCap,
        clusterLodActive: safeClusterLodActive,
        instancedDrawCalls: safeInstancedDrawCalls,
        frameTimeMs: safeFrameTimeMs,
        achievedFps: safeAchievedFps,
        recordedAt: ts,
      });

      insertFrameStmt.run(
        id,
        safeTenantId,
        safePoolId,
        safeGpuTier,
        safeEntityCount,
        safeActiveLodCap,
        safeClusterLodActive ? 1 : 0,
        safeInstancedDrawCalls,
        safeFrameTimeMs,
        safeAchievedFps,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        poolId: safePoolId,
        gpuTier: safeGpuTier,
        entityCount: safeEntityCount,
        activeLodCap: safeActiveLodCap,
        clusterLodActive: safeClusterLodActive,
        instancedDrawCalls: safeInstancedDrawCalls,
        frameTimeMs: safeFrameTimeMs,
        achievedFps: safeAchievedFps,
        checksum,
        recordedAt: ts,
      };
    },
    listFrameTelemetry(tenantId, poolId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listFramesStmt
        .all(String(tenantId || ''), String(poolId || ''), safeLimit)
        .map((r) => ({
          id: r.id,
          tenantId: r.tenant_id,
          poolId: r.pool_id,
          gpuTier: r.gpu_tier,
          entityCount: r.entity_count,
          activeLodCap: r.active_lod_cap,
          clusterLodActive: Boolean(r.cluster_lod_active),
          instancedDrawCalls: r.instanced_draw_calls,
          frameTimeMs: r.frame_time_ms,
          achievedFps: r.achieved_fps,
          checksum: r.checksum,
          recordedAt: r.recorded_at,
        }));
    },
    countFrameTelemetry(tenantId) {
      const row = countFramesStmt.get(String(tenantId || ''));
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
