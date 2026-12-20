import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F47_TABLE = 'gods_eye_military_adsb_tracks_f47';
export const F47_CONTRACT = 'internal.core.v1';
export const F47_EVENT_TYPE =
  'com.aether.r32.unfiltered_military_emergency_adsb_mode.v1';

const SQUAWK_TABLE = 'gods_eye_f47_squawk_alerts';

/**
 * Layer 1 SQLite persistence adapter for R32-F47
 * (Unfiltered Military/Emergency ADS-B Mode).
 */
export function createF47Adapter(db) {
  if (!db) throw new Error('createF47Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F47_TABLE,
    featureId: 'R32-F47',
    eventType: F47_EVENT_TYPE,
  });

  const insertSquawkStmt = db.prepare(`
    INSERT INTO ${SQUAWK_TABLE} (
      id, tenant_id, track_id, icao24, callsign, squawk, is_military,
      is_ladd_pia, feeder_region, redundancy_feeders, alert_severity,
      checksum, observed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listSquawksStmt = db.prepare(`
    SELECT id, tenant_id, track_id, icao24, callsign, squawk, is_military,
           is_ladd_pia, feeder_region, redundancy_feeders, alert_severity,
           checksum, observed_at
    FROM ${SQUAWK_TABLE}
    WHERE tenant_id = ? AND track_id = ?
    ORDER BY observed_at DESC
    LIMIT ?
  `);

  const deleteSquawksStmt = db.prepare(`
    DELETE FROM ${SQUAWK_TABLE} WHERE tenant_id = ? AND track_id = ?
  `);

  const countSquawksStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${SQUAWK_TABLE} WHERE tenant_id = ?
  `);

  function mapSquawkRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      trackId: row.track_id,
      icao24: row.icao24,
      callsign: row.callsign,
      squawk: row.squawk,
      isMilitary: Boolean(row.is_military),
      isLaddPia: Boolean(row.is_ladd_pia),
      feederRegion: row.feeder_region,
      redundancyFeeders: Number(row.redundancy_feeders),
      alertSeverity: row.alert_severity,
      checksum: row.checksum,
      observedAt: row.observed_at,
    };
  }

  return {
    repo,

    insertSquawkAlert(tenantId, event) {
      const id = `sqwk_${crypto.randomBytes(8).toString('hex')}`;
      const observedAt = new Date().toISOString();
      const icao24 = String(event.icao24 || '').toUpperCase();
      const callsign = event.callsign ? String(event.callsign).trim() : null;
      const squawk = event.squawk ? String(event.squawk).trim() : null;
      const isMilitary = Boolean(event.isMilitary);
      const isLaddPia = Boolean(event.isLaddPia);
      const feederRegion = String(event.feederRegion || 'global-mesh');
      const redundancyFeeders = Number(event.redundancyFeeders ?? 0);
      const alertSeverity = String(event.alertSeverity || 'info');

      const checksum = sha256Json({
        id,
        tenantId,
        trackId: event.trackId,
        icao24,
        callsign,
        squawk,
        isMilitary,
        isLaddPia,
        feederRegion,
        redundancyFeeders,
        alertSeverity,
        observedAt,
      });

      insertSquawkStmt.run(
        id,
        tenantId,
        event.trackId,
        icao24,
        callsign,
        squawk,
        isMilitary ? 1 : 0,
        isLaddPia ? 1 : 0,
        feederRegion,
        redundancyFeeders,
        alertSeverity,
        checksum,
        observedAt,
      );

      return {
        id,
        tenantId,
        trackId: event.trackId,
        icao24,
        callsign,
        squawk,
        isMilitary,
        isLaddPia,
        feederRegion,
        redundancyFeeders,
        alertSeverity,
        checksum,
        observedAt,
      };
    },

    listSquawks(tenantId, trackId, limit = 50) {
      return listSquawksStmt.all(tenantId, trackId, limit).map(mapSquawkRow);
    },

    deleteSquawksForTrack(tenantId, trackId) {
      deleteSquawksStmt.run(tenantId, trackId);
    },

    countSquawks(tenantId) {
      return Number(countSquawksStmt.get(tenantId)?.cnt ?? 0);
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
