import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F66_TABLE = 'gods_eye_maritime_weather_routes_f66';
export const F66_ASSESS_TABLE = 'gods_eye_f66_wave_assessments';
export const F66_CONTRACT = 'internal.core.v1';
export const F66_EVENT_TYPE =
  'com.aether.r32.live_maritime_weather_routing_wave_risk.v1';

/**
 * SQLite persistence adapter for R32-F66 (Live Maritime Weather Routing & Wave Risk).
 */
export function createF66Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F66_TABLE,
    featureId: 'R32-F66',
    eventType: F66_EVENT_TYPE,
  });

  const insertAssessStmt = db.prepare(`
    INSERT INTO ${F66_ASSESS_TABLE} (
      id,
      tenant_id,
      route_id,
      model_source,
      slice_hours,
      significant_wave_m,
      wind_speed_kts,
      fuel_burn_delta_pct,
      risk_level,
      gpu_particles_60fps,
      checksum,
      assessed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listAssessStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      route_id,
      model_source,
      slice_hours,
      significant_wave_m,
      wind_speed_kts,
      fuel_burn_delta_pct,
      risk_level,
      gpu_particles_60fps,
      checksum,
      assessed_at
    FROM ${F66_ASSESS_TABLE}
    WHERE tenant_id = ? AND route_id = ?
    ORDER BY assessed_at DESC
    LIMIT ?
  `);

  const deleteAssessStmt = db.prepare(`
    DELETE FROM ${F66_ASSESS_TABLE}
    WHERE tenant_id = ? AND route_id = ?
  `);

  const countAssessStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F66_ASSESS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F66_TABLE,
    assessmentsTable: F66_ASSESS_TABLE,
    contract: F66_CONTRACT,
    eventType: F66_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteAssessStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertAssessment({
      tenantId,
      routeId,
      modelSource,
      sliceHours,
      significantWaveM,
      windSpeedKts,
      fuelBurnDeltaPct,
      riskLevel,
      gpuParticles60fps,
      assessedAt,
    }) {
      const id = `f66_wx_${crypto.randomUUID().slice(0, 12)}`;
      const ts = assessedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        routeId,
        modelSource,
        sliceHours,
        significantWaveM,
        windSpeedKts,
        fuelBurnDeltaPct,
        riskLevel,
        gpuParticles60fps,
        assessedAt: ts,
      });
      insertAssessStmt.run(
        id,
        tenantId,
        String(routeId || 'default-route'),
        String(modelSource || 'noaa_gfs'),
        Number(sliceHours ?? 6),
        Number(significantWaveM ?? 0),
        Number(windSpeedKts ?? 0),
        Number(fuelBurnDeltaPct ?? 0),
        String(riskLevel || 'low'),
        gpuParticles60fps ? 1 : 0,
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        routeId: String(routeId || 'default-route'),
        modelSource: String(modelSource || 'noaa_gfs'),
        sliceHours: Number(sliceHours ?? 6),
        significantWaveM: Number(significantWaveM ?? 0),
        windSpeedKts: Number(windSpeedKts ?? 0),
        fuelBurnDeltaPct: Number(fuelBurnDeltaPct ?? 0),
        riskLevel: String(riskLevel || 'low'),
        gpuParticles60fps: Boolean(gpuParticles60fps),
        checksum,
        assessedAt: ts,
      };
    },
    listAssessments(tenantId, routeId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listAssessStmt.all(tenantId, routeId, safeLimit).map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        routeId: row.route_id,
        modelSource: row.model_source,
        sliceHours: row.slice_hours,
        significantWaveM: row.significant_wave_m,
        windSpeedKts: row.wind_speed_kts,
        fuelBurnDeltaPct: row.fuel_burn_delta_pct,
        riskLevel: row.risk_level,
        gpuParticles60fps: Boolean(row.gpu_particles_60fps),
        checksum: row.checksum,
        assessedAt: row.assessed_at,
      }));
    },
    countAssessments(tenantId) {
      const row = countAssessStmt.get(tenantId);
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
