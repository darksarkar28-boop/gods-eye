import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F53_TABLE = 'gods_eye_subsea_corridors_f53';
export const F53_ALERTS_TABLE = 'gods_eye_f53_proximity_alerts';
export const F53_CONTRACT = 'internal.core.v1';
export const F53_EVENT_TYPE =
  'com.aether.r32.submarine_cable_pipeline_proximity_guard.v1';

/**
 * SQLite persistence adapter for R32-F53
 * (Submarine Cable & Pipeline Proximity Guard).
 */
export function createF53Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F53_TABLE,
    featureId: 'R32-F53',
    eventType: F53_EVENT_TYPE,
  });

  const insertAlertStmt = db.prepare(`
    INSERT INTO ${F53_ALERTS_TABLE} (
      id,
      tenant_id,
      corridor_id,
      mmsi,
      vessel_tonnage,
      draft_meters,
      speed_knots,
      course_delta_deg,
      corridor_distance_m,
      fishing_filtered,
      anchor_drag_suspected,
      alert_severity,
      checksum,
      detected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listAlertsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      corridor_id,
      mmsi,
      vessel_tonnage,
      draft_meters,
      speed_knots,
      course_delta_deg,
      corridor_distance_m,
      fishing_filtered,
      anchor_drag_suspected,
      alert_severity,
      checksum,
      detected_at
    FROM ${F53_ALERTS_TABLE}
    WHERE tenant_id = ? AND corridor_id = ?
    ORDER BY detected_at DESC
    LIMIT ?
  `);

  const deleteAlertsStmt = db.prepare(`
    DELETE FROM ${F53_ALERTS_TABLE}
    WHERE tenant_id = ? AND corridor_id = ?
  `);

  const countAlertsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F53_ALERTS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F53_TABLE,
    alertsTable: F53_ALERTS_TABLE,
    contract: F53_CONTRACT,
    eventType: F53_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteAlertsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertAlert({
      tenantId,
      corridorId,
      mmsi,
      vesselTonnage,
      draftMeters,
      speedKnots,
      courseDeltaDeg,
      corridorDistanceM,
      fishingFiltered,
      anchorDragSuspected,
      alertSeverity,
      detectedAt,
    }) {
      const id = `f53_alt_${crypto.randomUUID().slice(0, 12)}`;
      const ts = detectedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        corridorId,
        mmsi,
        vesselTonnage,
        draftMeters,
        speedKnots,
        courseDeltaDeg,
        corridorDistanceM,
        fishingFiltered,
        anchorDragSuspected,
        alertSeverity,
        detectedAt: ts,
      });
      insertAlertStmt.run(
        id,
        tenantId,
        corridorId,
        mmsi,
        vesselTonnage,
        draftMeters,
        speedKnots,
        courseDeltaDeg,
        corridorDistanceM,
        fishingFiltered ? 1 : 0,
        anchorDragSuspected ? 1 : 0,
        alertSeverity,
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        corridorId,
        mmsi,
        vesselTonnage,
        draftMeters,
        speedKnots,
        courseDeltaDeg,
        corridorDistanceM,
        fishingFiltered: Boolean(fishingFiltered),
        anchorDragSuspected: Boolean(anchorDragSuspected),
        alertSeverity,
        checksum,
        detectedAt: ts,
      };
    },
    listAlerts(tenantId, corridorId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listAlertsStmt.all(tenantId, corridorId, safeLimit).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        corridorId: r.corridor_id,
        mmsi: r.mmsi,
        vesselTonnage: r.vessel_tonnage,
        draftMeters: r.draft_meters,
        speedKnots: r.speed_knots,
        courseDeltaDeg: r.course_delta_deg,
        corridorDistanceM: r.corridor_distance_m,
        fishingFiltered: Boolean(r.fishing_filtered),
        anchorDragSuspected: Boolean(r.anchor_drag_suspected),
        alertSeverity: r.alert_severity,
        checksum: r.checksum,
        detectedAt: r.detected_at,
      }));
    },
    countAlerts(tenantId) {
      const row = countAlertsStmt.get(tenantId);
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
