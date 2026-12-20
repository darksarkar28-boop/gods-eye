import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F68_TABLE = 'gods_eye_uas_airspace_f68';
export const F68_TRACKS_TABLE = 'gods_eye_f68_remote_id_tracks';
export const F68_CONTRACT = 'internal.core.v1';
export const F68_EVENT_TYPE =
  'com.aether.r32.drone_uas_remote_id_low_altitude_layer.v1';

/**
 * SQLite persistence adapter for R32-F68 (Drone/UAS Remote-ID & Low-Altitude Layer).
 */
export function createF68Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F68_TABLE,
    featureId: 'R32-F68',
    eventType: F68_EVENT_TYPE,
  });

  const insertTrackStmt = db.prepare(`
    INSERT INTO ${F68_TRACKS_TABLE} (
      id,
      tenant_id,
      airspace_id,
      uas_id,
      standard,
      altitude_agl_m,
      sensor_count,
      authorized_flight,
      alert_state,
      plot_latency_ms,
      checksum,
      tracked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listTracksStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      airspace_id,
      uas_id,
      standard,
      altitude_agl_m,
      sensor_count,
      authorized_flight,
      alert_state,
      plot_latency_ms,
      checksum,
      tracked_at
    FROM ${F68_TRACKS_TABLE}
    WHERE tenant_id = ? AND airspace_id = ?
    ORDER BY tracked_at DESC
    LIMIT ?
  `);

  const deleteTracksStmt = db.prepare(`
    DELETE FROM ${F68_TRACKS_TABLE}
    WHERE tenant_id = ? AND airspace_id = ?
  `);

  const countTracksStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F68_TRACKS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F68_TABLE,
    tracksTable: F68_TRACKS_TABLE,
    contract: F68_CONTRACT,
    eventType: F68_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteTracksStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertTrack({
      tenantId,
      airspaceId,
      uasId,
      standard,
      altitudeAglM,
      sensorCount,
      authorizedFlight,
      alertState,
      plotLatencyMs,
      trackedAt,
    }) {
      const id = `f68_trk_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || 'unknown-tenant');
      const safeAirspaceId = String(airspaceId || 'unknown-airspace');
      const safeUasId = String(uasId || 'unknown-uas');
      const safeStandard = String(standard || 'faa_remote_id');
      const safeAltitudeAglM = Number(altitudeAglM ?? 0);
      const safeSensorCount = Number(sensorCount ?? 1);
      const safeAuthorized = Boolean(authorizedFlight);
      const safeAlertState = String(alertState || 'monitoring');
      const safePlotLatencyMs = Number(plotLatencyMs ?? 0);
      const ts = trackedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        airspaceId: safeAirspaceId,
        uasId: safeUasId,
        standard: safeStandard,
        altitudeAglM: safeAltitudeAglM,
        sensorCount: safeSensorCount,
        authorizedFlight: safeAuthorized,
        alertState: safeAlertState,
        plotLatencyMs: safePlotLatencyMs,
        trackedAt: ts,
      });
      insertTrackStmt.run(
        id,
        safeTenantId,
        safeAirspaceId,
        safeUasId,
        safeStandard,
        safeAltitudeAglM,
        safeSensorCount,
        safeAuthorized ? 1 : 0,
        safeAlertState,
        safePlotLatencyMs,
        checksum,
        ts,
      );
      return {
        id,
        tenantId: safeTenantId,
        airspaceId: safeAirspaceId,
        uasId: safeUasId,
        standard: safeStandard,
        altitudeAglM: safeAltitudeAglM,
        sensorCount: safeSensorCount,
        authorizedFlight: safeAuthorized,
        alertState: safeAlertState,
        plotLatencyMs: safePlotLatencyMs,
        checksum,
        trackedAt: ts,
      };
    },
    listTracks(tenantId, airspaceId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listTracksStmt.all(tenantId, airspaceId, safeLimit).map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        airspaceId: row.airspace_id,
        uasId: row.uas_id,
        standard: row.standard,
        altitudeAglM: row.altitude_agl_m,
        sensorCount: row.sensor_count,
        authorizedFlight: Boolean(row.authorized_flight),
        alertState: row.alert_state,
        plotLatencyMs: row.plot_latency_ms,
        checksum: row.checksum,
        trackedAt: row.tracked_at,
      }));
    },
    countTracks(tenantId) {
      const row = countTracksStmt.get(tenantId);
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
