import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F74_TABLE = 'gods_eye_usage_meters_f74';
export const F74_EVENTS_TABLE = 'gods_eye_f74_meter_events';
export const F74_CONTRACT = 'internal.core.v1';
export const F74_EVENT_TYPE =
  'com.aether.r32.per_feed_per_aoi_usage_metering_bridge.v1';

/**
 * SQLite persistence adapter for R32-F74 (Per-Feed & Per-AOI Usage Metering Bridge).
 */
export function createF74Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F74_TABLE,
    featureId: 'R32-F74',
    eventType: F74_EVENT_TYPE,
  });

  const insertMeterEventStmt = db.prepare(`
    INSERT INTO ${F74_EVENTS_TABLE} (
      id,
      tenant_id,
      meter_id,
      feed_type,
      aoi_tier,
      units,
      unit_rate_usd,
      billed_usd,
      unbilled_units,
      alert_level,
      checksum,
      metered_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listMeterEventsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      meter_id,
      feed_type,
      aoi_tier,
      units,
      unit_rate_usd,
      billed_usd,
      unbilled_units,
      alert_level,
      checksum,
      metered_at
    FROM ${F74_EVENTS_TABLE}
    WHERE tenant_id = ? AND meter_id = ?
    ORDER BY metered_at DESC
    LIMIT ?
  `);

  const deleteMeterEventsStmt = db.prepare(`
    DELETE FROM ${F74_EVENTS_TABLE}
    WHERE tenant_id = ? AND meter_id = ?
  `);

  const countMeterEventsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F74_EVENTS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F74_TABLE,
    eventsTable: F74_EVENTS_TABLE,
    contract: F74_CONTRACT,
    eventType: F74_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteMeterEventsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertMeterEvent({
      tenantId,
      meterId,
      feedType,
      aoiTier,
      units,
      unitRateUsd,
      billedUsd,
      unbilledUnits,
      alertLevel,
      meteredAt,
    }) {
      const id = `f74_mtr_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || 'default-tenant');
      const safeMeterId = String(meterId || 'default-meter');
      const safeFeedType = String(feedType || 'sat_ais');
      const safeAoiTier = String(aoiTier || 'standard');
      const safeUnits = Number(units ?? 0);
      const safeUnitRateUsd = Number(unitRateUsd ?? 0);
      const safeBilledUsd = Number(billedUsd ?? 0);
      const safeUnbilledUnits = Number(unbilledUnits ?? 0);
      const safeAlertLevel = String(alertLevel || 'none');
      const ts = meteredAt ? String(meteredAt) : new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        meterId: safeMeterId,
        feedType: safeFeedType,
        aoiTier: safeAoiTier,
        units: safeUnits,
        unitRateUsd: safeUnitRateUsd,
        billedUsd: safeBilledUsd,
        unbilledUnits: safeUnbilledUnits,
        alertLevel: safeAlertLevel,
        meteredAt: ts,
      });
      insertMeterEventStmt.run(
        id,
        safeTenantId,
        safeMeterId,
        safeFeedType,
        safeAoiTier,
        safeUnits,
        safeUnitRateUsd,
        safeBilledUsd,
        safeUnbilledUnits,
        safeAlertLevel,
        checksum,
        ts,
      );
      return {
        id,
        tenantId: safeTenantId,
        meterId: safeMeterId,
        feedType: safeFeedType,
        aoiTier: safeAoiTier,
        units: safeUnits,
        unitRateUsd: safeUnitRateUsd,
        billedUsd: safeBilledUsd,
        unbilledUnits: safeUnbilledUnits,
        alertLevel: safeAlertLevel,
        checksum,
        meteredAt: ts,
      };
    },
    listMeterEvents(tenantId, meterId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listMeterEventsStmt
        .all(String(tenantId || ''), String(meterId || ''), safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          meterId: row.meter_id,
          feedType: row.feed_type,
          aoiTier: row.aoi_tier,
          units: row.units,
          unitRateUsd: row.unit_rate_usd,
          billedUsd: row.billed_usd,
          unbilledUnits: row.unbilled_units,
          alertLevel: row.alert_level,
          checksum: row.checksum,
          meteredAt: row.metered_at,
        }));
    },
    countMeterEvents(tenantId) {
      const row = countMeterEventsStmt.get(String(tenantId || ''));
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
