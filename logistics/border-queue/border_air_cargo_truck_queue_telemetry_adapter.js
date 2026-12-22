import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F67_TABLE = 'gods_eye_border_queues_f67';
export const F67_SNAPS_TABLE = 'gods_eye_f67_queue_snapshots';
export const F67_CONTRACT = 'internal.core.v1';
export const F67_EVENT_TYPE =
  'com.aether.r32.border_air_cargo_truck_queue_telemetry.v1';

/**
 * SQLite persistence adapter for R32-F67 (Border, Air-Cargo & Truck-Queue Telemetry).
 */
export function createF67Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F67_TABLE,
    featureId: 'R32-F67',
    eventType: F67_EVENT_TYPE,
  });

  const insertSnapshotStmt = db.prepare(`
    INSERT INTO ${F67_SNAPS_TABLE} (
      id,
      tenant_id,
      corridor_id,
      crossing_code,
      source_fusion,
      truck_count,
      wait_minutes,
      aggregate_only,
      congestion_level,
      checksum,
      observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listSnapshotsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      corridor_id,
      crossing_code,
      source_fusion,
      truck_count,
      wait_minutes,
      aggregate_only,
      congestion_level,
      checksum,
      observed_at
    FROM ${F67_SNAPS_TABLE}
    WHERE tenant_id = ? AND corridor_id = ?
    ORDER BY observed_at DESC
    LIMIT ?
  `);

  const deleteSnapshotsStmt = db.prepare(`
    DELETE FROM ${F67_SNAPS_TABLE}
    WHERE tenant_id = ? AND corridor_id = ?
  `);

  const countSnapshotsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F67_SNAPS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F67_TABLE,
    snapshotsTable: F67_SNAPS_TABLE,
    contract: F67_CONTRACT,
    eventType: F67_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteSnapshotsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertSnapshot({
      tenantId,
      corridorId,
      crossingCode,
      sourceFusion,
      truckCount,
      waitMinutes,
      aggregateOnly = true,
      congestionLevel = 'normal',
      observedAt,
    }) {
      const id = `f67_snap_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || 'default-tenant');
      const safeCorridorId = String(corridorId || 'unknown-corridor');
      const safeCrossingCode = String(crossingCode || 'unknown-crossing');
      const safeSourceFusion = String(sourceFusion || 'dot_api');
      const safeTruckCount = Number.isFinite(Number(truckCount))
        ? Number(truckCount)
        : 0;
      const safeWaitMinutes = Number.isFinite(Number(waitMinutes))
        ? Number(waitMinutes)
        : 0;
      const safeAggregateOnly = aggregateOnly === false ? 0 : 1;
      const safeCongestionLevel = String(congestionLevel || 'normal');
      const ts = observedAt || new Date().toISOString();

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        corridorId: safeCorridorId,
        crossingCode: safeCrossingCode,
        sourceFusion: safeSourceFusion,
        truckCount: safeTruckCount,
        waitMinutes: safeWaitMinutes,
        aggregateOnly: Boolean(safeAggregateOnly),
        congestionLevel: safeCongestionLevel,
        observedAt: ts,
      });

      insertSnapshotStmt.run(
        id,
        safeTenantId,
        safeCorridorId,
        safeCrossingCode,
        safeSourceFusion,
        safeTruckCount,
        safeWaitMinutes,
        safeAggregateOnly,
        safeCongestionLevel,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        corridorId: safeCorridorId,
        crossingCode: safeCrossingCode,
        sourceFusion: safeSourceFusion,
        truckCount: safeTruckCount,
        waitMinutes: safeWaitMinutes,
        aggregateOnly: Boolean(safeAggregateOnly),
        congestionLevel: safeCongestionLevel,
        checksum,
        observedAt: ts,
      };
    },
    listSnapshots(tenantId, corridorId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listSnapshotsStmt
        .all(tenantId, corridorId, safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          corridorId: row.corridor_id,
          crossingCode: row.crossing_code,
          sourceFusion: row.source_fusion,
          truckCount: row.truck_count,
          waitMinutes: row.wait_minutes,
          aggregateOnly: Boolean(row.aggregate_only),
          congestionLevel: row.congestion_level,
          checksum: row.checksum,
          observedAt: row.observed_at,
        }));
    },
    countSnapshots(tenantId) {
      const row = countSnapshotsStmt.get(tenantId);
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
