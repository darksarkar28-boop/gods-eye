import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F62_TABLE = 'gods_eye_telecom_outages_f62';
export const F62_EVENTS_TABLE = 'gods_eye_f62_outage_events';
export const F62_CONTRACT = 'internal.core.v1';
export const F62_EVENT_TYPE =
  'com.aether.r32.rf_spectrum_bgp_internet_outage_layer.v1';

/**
 * SQLite persistence adapter for R32-F62 (RF/Spectrum, BGP & Internet-Outage Layer).
 */
export function createF62Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F62_TABLE,
    featureId: 'R32-F62',
    eventType: F62_EVENT_TYPE,
  });

  const insertOutageEventStmt = db.prepare(`
    INSERT INTO ${F62_EVENTS_TABLE} (
      id,
      tenant_id,
      layer_id,
      source_feed,
      h3_cell,
      asn,
      duration_sec,
      bgp_flap_filtered,
      outage_severity,
      public_only,
      checksum,
      detected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listOutageEventsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      layer_id,
      source_feed,
      h3_cell,
      asn,
      duration_sec,
      bgp_flap_filtered,
      outage_severity,
      public_only,
      checksum,
      detected_at
    FROM ${F62_EVENTS_TABLE}
    WHERE tenant_id = ? AND layer_id = ?
    ORDER BY detected_at DESC
    LIMIT ?
  `);

  const deleteOutageEventsStmt = db.prepare(`
    DELETE FROM ${F62_EVENTS_TABLE}
    WHERE tenant_id = ? AND layer_id = ?
  `);

  const countOutageEventsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F62_EVENTS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F62_TABLE,
    eventsTable: F62_EVENTS_TABLE,
    contract: F62_CONTRACT,
    eventType: F62_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteOutageEventsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertOutageEvent({
      tenantId,
      layerId,
      sourceFeed,
      h3Cell,
      asn,
      durationSec,
      bgpFlapFiltered,
      outageSeverity,
      publicOnly = true,
      detectedAt,
    }) {
      const id = `f62_evt_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || '');
      const safeLayerId = String(layerId || '');
      const safeSourceFeed = String(sourceFeed || 'bgpstream');
      const safeH3Cell = String(h3Cell || '');
      const safeAsn =
        Number.isInteger(Number(asn)) && Number(asn) >= 0 ? Number(asn) : 0;
      const safeDurationSec =
        Number.isFinite(Number(durationSec)) && Number(durationSec) >= 0
          ? Number(durationSec)
          : 0;
      const safeBgpFlapFiltered = Boolean(bgpFlapFiltered);
      const safeOutageSeverity = Number.isFinite(Number(outageSeverity))
        ? Number(outageSeverity)
        : 0;
      const safePublicOnly =
        publicOnly !== undefined ? Boolean(publicOnly) : true;
      const ts = detectedAt ? String(detectedAt) : new Date().toISOString();

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        layerId: safeLayerId,
        sourceFeed: safeSourceFeed,
        h3Cell: safeH3Cell,
        asn: safeAsn,
        durationSec: safeDurationSec,
        bgpFlapFiltered: safeBgpFlapFiltered,
        outageSeverity: safeOutageSeverity,
        publicOnly: safePublicOnly,
        detectedAt: ts,
      });

      insertOutageEventStmt.run(
        id,
        safeTenantId,
        safeLayerId,
        safeSourceFeed,
        safeH3Cell,
        safeAsn,
        safeDurationSec,
        safeBgpFlapFiltered ? 1 : 0,
        safeOutageSeverity,
        safePublicOnly ? 1 : 0,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        layerId: safeLayerId,
        sourceFeed: safeSourceFeed,
        h3Cell: safeH3Cell,
        asn: safeAsn,
        durationSec: safeDurationSec,
        bgpFlapFiltered: safeBgpFlapFiltered,
        outageSeverity: safeOutageSeverity,
        publicOnly: safePublicOnly,
        checksum,
        detectedAt: ts,
      };
    },
    listOutageEvents(tenantId, layerId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listOutageEventsStmt
        .all(String(tenantId || ''), String(layerId || ''), safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          layerId: row.layer_id,
          sourceFeed: row.source_feed,
          h3Cell: row.h3_cell,
          asn: row.asn,
          durationSec: row.duration_sec,
          bgpFlapFiltered: Boolean(row.bgp_flap_filtered),
          outageSeverity: row.outage_severity,
          publicOnly: Boolean(row.public_only),
          checksum: row.checksum,
          detectedAt: row.detected_at,
        }));
    },
    countOutageEvents(tenantId) {
      const row = countOutageEventsStmt.get(String(tenantId || ''));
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
