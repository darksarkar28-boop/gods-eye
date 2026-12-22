import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F41_TABLE = 'gods_eye_ais_dark_fleet_alerts_f41';
export const F41_CONTRACT = 'internal.core.v1';
export const F41_EVENT_TYPE =
  'com.aether.r32.ais_dark_fleet_sts_transfer_detector.v1';

const GAP_TABLE = 'gods_eye_f41_gap_detections';

/**
 * Layer 1 SQLite persistence adapter for R32-F41
 * (AIS Dark-Fleet & STS-Transfer Detector).
 */
export function createF41Adapter(db) {
  if (!db) throw new Error('createF41Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F41_TABLE,
    featureId: 'R32-F41',
    eventType: F41_EVENT_TYPE,
  });

  const insertGapStmt = db.prepare(`
    INSERT INTO ${GAP_TABLE} (
      id, tenant_id, alert_id, mmsi, peer_mmsi, gap_minutes, distance_km,
      implied_knots, sts_suspected, risk_score, sanctions_match, checksum, detected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listGapsStmt = db.prepare(`
    SELECT id, tenant_id, alert_id, mmsi, peer_mmsi, gap_minutes, distance_km,
           implied_knots, sts_suspected, risk_score, sanctions_match, checksum, detected_at
    FROM ${GAP_TABLE}
    WHERE tenant_id = ? AND alert_id = ?
    ORDER BY detected_at DESC
    LIMIT ?
  `);

  const deleteGapsStmt = db.prepare(`
    DELETE FROM ${GAP_TABLE} WHERE tenant_id = ? AND alert_id = ?
  `);

  const countGapsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${GAP_TABLE} WHERE tenant_id = ?
  `);

  function mapGapRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      alertId: row.alert_id,
      mmsi: row.mmsi,
      peerMmsi: row.peer_mmsi,
      gapMinutes: Number(row.gap_minutes),
      distanceKm: Number(row.distance_km),
      impliedKnots: Number(row.implied_knots),
      stsSuspected: Boolean(row.sts_suspected),
      riskScore: Number(row.risk_score),
      sanctionsMatch: Boolean(row.sanctions_match),
      checksum: row.checksum,
      detectedAt: row.detected_at,
    };
  }

  return {
    repo,

    insertDetection(tenantId, event) {
      const id = `gap_${crypto.randomBytes(8).toString('hex')}`;
      const detectedAt = new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        alertId: event.alertId,
        mmsi: event.mmsi,
        gapMinutes: event.gapMinutes,
        distanceKm: event.distanceKm,
        stsSuspected: event.stsSuspected,
        riskScore: event.riskScore,
        detectedAt,
      });
      insertGapStmt.run(
        id,
        tenantId,
        event.alertId,
        event.mmsi,
        event.peerMmsi || null,
        Number(event.gapMinutes || 0),
        Number(event.distanceKm || 0),
        Number(event.impliedKnots || 0),
        event.stsSuspected ? 1 : 0,
        Number(event.riskScore || 0),
        event.sanctionsMatch ? 1 : 0,
        checksum,
        detectedAt,
      );
      return {
        id,
        tenantId,
        alertId: event.alertId,
        mmsi: event.mmsi,
        peerMmsi: event.peerMmsi || null,
        gapMinutes: Number(event.gapMinutes || 0),
        distanceKm: Number(event.distanceKm || 0),
        impliedKnots: Number(event.impliedKnots || 0),
        stsSuspected: Boolean(event.stsSuspected),
        riskScore: Number(event.riskScore || 0),
        sanctionsMatch: Boolean(event.sanctionsMatch),
        checksum,
        detectedAt,
      };
    },

    listDetections(tenantId, alertId, limit = 50) {
      return listGapsStmt.all(tenantId, alertId, limit).map(mapGapRow);
    },

    deleteDetectionsForAlert(tenantId, alertId) {
      deleteGapsStmt.run(tenantId, alertId);
    },

    countDetections(tenantId) {
      return Number(countGapsStmt.get(tenantId)?.cnt ?? 0);
    },
  };
}
