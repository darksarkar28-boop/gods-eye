import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F48_TABLE = 'gods_eye_h3_geofences_f48';
export const F48_CONTRACT = 'internal.core.v1';
export const F48_EVENT_TYPE =
  'com.aether.r32.sub_second_h3_polygon_geofence_engine.v1';

export const F48_BREACH_TABLE = 'gods_eye_f48_geofence_breaches';

/**
 * Layer 1 SQLite persistence adapter for R32-F48
 * (Sub-Second H3 Polygon Geofence Engine).
 */
export function createF48Adapter(db) {
  if (!db) throw new Error('createF48Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F48_TABLE,
    featureId: 'R32-F48',
    eventType: F48_EVENT_TYPE,
  });

  const insertBreachStmt = db.prepare(`
    INSERT INTO ${F48_BREACH_TABLE} (
      id, tenant_id, geofence_id, entity_id, h3_cell, ping_count,
      hysteresis_meters, breach_confirmed, eval_latency_ms, checksum, evaluated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listBreachesStmt = db.prepare(`
    SELECT id, tenant_id, geofence_id, entity_id, h3_cell, ping_count,
           hysteresis_meters, breach_confirmed, eval_latency_ms, checksum, evaluated_at
    FROM ${F48_BREACH_TABLE}
    WHERE tenant_id = ? AND geofence_id = ?
    ORDER BY evaluated_at DESC
    LIMIT ?
  `);

  const deleteBreachesStmt = db.prepare(`
    DELETE FROM ${F48_BREACH_TABLE} WHERE tenant_id = ? AND geofence_id = ?
  `);

  const countBreachesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${F48_BREACH_TABLE} WHERE tenant_id = ?
  `);

  function mapBreachRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      geofenceId: row.geofence_id,
      entityId: row.entity_id,
      h3Cell: row.h3_cell,
      pingCount: Number(row.ping_count),
      hysteresisMeters: Number(row.hysteresis_meters),
      breachConfirmed: Boolean(row.breach_confirmed),
      evalLatencyMs: Number(row.eval_latency_ms),
      checksum: row.checksum,
      evaluatedAt: row.evaluated_at,
    };
  }

  return {
    repo,

    insertBreach(tenantId, event) {
      const id = `brch_${crypto.randomBytes(8).toString('hex')}`;
      const evaluatedAt = new Date().toISOString();
      const pingCount = Number(event.pingCount || 0);
      const hysteresisMeters = Number(event.hysteresisMeters ?? 150);
      const breachConfirmed = Boolean(event.breachConfirmed);
      const evalLatencyMs = Number(event.evalLatencyMs || 0);
      const checksum = sha256Json({
        id,
        tenantId,
        geofenceId: event.geofenceId,
        entityId: event.entityId,
        h3Cell: event.h3Cell,
        pingCount,
        hysteresisMeters,
        breachConfirmed,
        evalLatencyMs,
        evaluatedAt,
      });
      insertBreachStmt.run(
        id,
        tenantId,
        event.geofenceId,
        event.entityId,
        event.h3Cell,
        pingCount,
        hysteresisMeters,
        breachConfirmed ? 1 : 0,
        evalLatencyMs,
        checksum,
        evaluatedAt,
      );
      return {
        id,
        tenantId,
        geofenceId: event.geofenceId,
        entityId: event.entityId,
        h3Cell: event.h3Cell,
        pingCount,
        hysteresisMeters,
        breachConfirmed,
        evalLatencyMs,
        checksum,
        evaluatedAt,
      };
    },

    listBreaches(tenantId, geofenceId, limit = 50) {
      return listBreachesStmt
        .all(tenantId, geofenceId, limit)
        .map(mapBreachRow);
    },

    deleteBreachesForGeofence(tenantId, geofenceId) {
      deleteBreachesStmt.run(tenantId, geofenceId);
    },

    countBreaches(tenantId) {
      return Number(countBreachesStmt.get(tenantId)?.cnt ?? 0);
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
