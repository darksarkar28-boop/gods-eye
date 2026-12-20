import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F73_TABLE = 'gods_eye_evacuation_corridors_f73';
export const F73_ROUTES_TABLE = 'gods_eye_f73_safe_routes';
export const F73_CONTRACT = 'internal.core.v1';
export const F73_EVENT_TYPE =
  'com.aether.r32.live_humanitarian_evacuation_corridor_map.v1';

/**
 * SQLite persistence adapter for R32-F73
 * (Live Humanitarian & Evacuation Corridor Map).
 */
export function createF73Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F73_TABLE,
    featureId: 'R32-F73',
    eventType: F73_EVENT_TYPE,
  });

  const insertRouteStmt = db.prepare(`
    INSERT INTO ${F73_ROUTES_TABLE} (
      id,
      tenant_id,
      corridor_id,
      origin_zone,
      safe_exit,
      excluded_zones_count,
      bridge_out_avoided,
      zero_pii_verified,
      reroute_latency_sec,
      route_status,
      checksum,
      computed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listRoutesStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      corridor_id,
      origin_zone,
      safe_exit,
      excluded_zones_count,
      bridge_out_avoided,
      zero_pii_verified,
      reroute_latency_sec,
      route_status,
      checksum,
      computed_at
    FROM ${F73_ROUTES_TABLE}
    WHERE tenant_id = ? AND corridor_id = ?
    ORDER BY computed_at DESC
    LIMIT ?
  `);

  const deleteRoutesStmt = db.prepare(`
    DELETE FROM ${F73_ROUTES_TABLE}
    WHERE tenant_id = ? AND corridor_id = ?
  `);

  const countRoutesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F73_ROUTES_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F73_TABLE,
    routesTable: F73_ROUTES_TABLE,
    contract: F73_CONTRACT,
    eventType: F73_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteRoutesStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertRoute({
      tenantId,
      corridorId,
      originZone,
      safeExit,
      excludedZonesCount,
      bridgeOutAvoided,
      zeroPiiVerified,
      rerouteLatencySec,
      routeStatus,
      computedAt,
    }) {
      const id = `f73_rt_${crypto.randomUUID().slice(0, 12)}`;
      const ts = computedAt || new Date().toISOString();
      const safeTenantId = String(tenantId || 'default-tenant');
      const safeCorridorId = String(corridorId || 'default-corridor');
      const safeOriginZone = String(originZone || 'unknown-origin');
      const safeSafeExit = String(safeExit || 'unknown-exit');
      const safeExcludedZonesCount = Number(excludedZonesCount ?? 0);
      const safeBridgeOutAvoided = Number(bridgeOutAvoided ?? 0);
      const safeZeroPiiVerified = zeroPiiVerified ? 1 : 0;
      const safeRerouteLatencySec = Number(rerouteLatencySec ?? 0);
      const safeRouteStatus = String(routeStatus || 'clear');

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        corridorId: safeCorridorId,
        originZone: safeOriginZone,
        safeExit: safeSafeExit,
        excludedZonesCount: safeExcludedZonesCount,
        bridgeOutAvoided: safeBridgeOutAvoided,
        zeroPiiVerified: Boolean(safeZeroPiiVerified),
        rerouteLatencySec: safeRerouteLatencySec,
        routeStatus: safeRouteStatus,
        computedAt: ts,
      });

      insertRouteStmt.run(
        id,
        safeTenantId,
        safeCorridorId,
        safeOriginZone,
        safeSafeExit,
        safeExcludedZonesCount,
        safeBridgeOutAvoided,
        safeZeroPiiVerified,
        safeRerouteLatencySec,
        safeRouteStatus,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        corridorId: safeCorridorId,
        originZone: safeOriginZone,
        safeExit: safeSafeExit,
        excludedZonesCount: safeExcludedZonesCount,
        bridgeOutAvoided: safeBridgeOutAvoided,
        zeroPiiVerified: Boolean(safeZeroPiiVerified),
        rerouteLatencySec: safeRerouteLatencySec,
        routeStatus: safeRouteStatus,
        checksum,
        computedAt: ts,
      };
    },
    listRoutes(tenantId, corridorId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listRoutesStmt.all(tenantId, corridorId, safeLimit).map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        corridorId: row.corridor_id,
        originZone: row.origin_zone,
        safeExit: row.safe_exit,
        excludedZonesCount: row.excluded_zones_count,
        bridgeOutAvoided: row.bridge_out_avoided,
        zeroPiiVerified: Boolean(row.zero_pii_verified),
        rerouteLatencySec: row.reroute_latency_sec,
        routeStatus: row.route_status,
        checksum: row.checksum,
        computedAt: row.computed_at,
      }));
    },
    countRoutes(tenantId) {
      const row = countRoutesStmt.get(tenantId);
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
