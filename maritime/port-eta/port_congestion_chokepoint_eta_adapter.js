import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F46_TABLE = 'gods_eye_port_congestion_eta_f46';
export const F46_SAMPLES_TABLE = 'gods_eye_f46_anchorage_dwell_samples';
export const F46_CONTRACT = 'internal.core.v1';
export const F46_EVENT_TYPE =
  'com.aether.r32.port_congestion_chokepoint_eta_model.v1';

/**
 * SQLite persistence adapter for R32-F46 (Port Congestion & Chokepoint ETA Model).
 */
export function createF46Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F46_TABLE,
    featureId: 'R32-F46',
    eventType: F46_EVENT_TYPE,
  });

  const insertSampleStmt = db.prepare(`
    INSERT INTO ${F46_SAMPLES_TABLE} (
      id,
      tenant_id,
      model_id,
      port_code,
      chokepoint,
      vessel_queue_count,
      anchorage_dwell_hours,
      seasonal_prior_hours,
      predicted_delay_hours,
      mae_hours,
      congestion_level,
      checksum,
      forecasted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listSamplesStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      model_id,
      port_code,
      chokepoint,
      vessel_queue_count,
      anchorage_dwell_hours,
      seasonal_prior_hours,
      predicted_delay_hours,
      mae_hours,
      congestion_level,
      checksum,
      forecasted_at
    FROM ${F46_SAMPLES_TABLE}
    WHERE tenant_id = ? AND model_id = ?
    ORDER BY forecasted_at DESC
    LIMIT ?
  `);

  const deleteSamplesStmt = db.prepare(`
    DELETE FROM ${F46_SAMPLES_TABLE}
    WHERE tenant_id = ? AND model_id = ?
  `);

  const countSamplesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F46_SAMPLES_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F46_TABLE,
    samplesTable: F46_SAMPLES_TABLE,
    contract: F46_CONTRACT,
    eventType: F46_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteSamplesStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertSample({
      tenantId,
      modelId,
      portCode,
      chokepoint,
      vesselQueueCount,
      anchorageDwellHours,
      seasonalPriorHours,
      predictedDelayHours,
      maeHours,
      congestionLevel,
      forecastedAt,
    }) {
      const id = `f46_smp_${crypto.randomUUID().slice(0, 12)}`;
      const ts = forecastedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        modelId,
        portCode,
        chokepoint,
        vesselQueueCount,
        anchorageDwellHours,
        seasonalPriorHours,
        predictedDelayHours,
        maeHours,
        congestionLevel,
        forecastedAt: ts,
      });
      insertSampleStmt.run(
        id,
        tenantId,
        modelId,
        portCode,
        chokepoint,
        vesselQueueCount,
        anchorageDwellHours,
        seasonalPriorHours,
        predictedDelayHours,
        maeHours,
        congestionLevel,
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        modelId,
        portCode,
        chokepoint,
        vesselQueueCount,
        anchorageDwellHours,
        seasonalPriorHours,
        predictedDelayHours,
        maeHours,
        congestionLevel,
        checksum,
        forecastedAt: ts,
      };
    },
    listSamples(tenantId, modelId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listSamplesStmt.all(tenantId, modelId, safeLimit).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        modelId: r.model_id,
        portCode: r.port_code,
        chokepoint: r.chokepoint,
        vesselQueueCount: r.vessel_queue_count,
        anchorageDwellHours: r.anchorage_dwell_hours,
        seasonalPriorHours: r.seasonal_prior_hours,
        predictedDelayHours: r.predicted_delay_hours,
        maeHours: r.mae_hours,
        congestionLevel: r.congestion_level,
        checksum: r.checksum,
        forecastedAt: r.forecasted_at,
      }));
    },
    countSamples(tenantId) {
      const row = countSamplesStmt.get(tenantId);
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
