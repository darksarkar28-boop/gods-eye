import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F52_TABLE = 'gods_eye_hazard_asset_impacts_f52';
export const F52_ASSESSMENTS_TABLE = 'gods_eye_f52_impact_assessments';
export const F52_CONTRACT = 'internal.core.v1';
export const F52_EVENT_TYPE =
  'com.aether.r32.wildfires_seismic_cyclone_asset_impact.v1';

/**
 * SQLite persistence adapter for R32-F52 (Wildfires, Seismic & Cyclone Asset-Impact).
 */
export function createF52Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F52_TABLE,
    featureId: 'R32-F52',
    eventType: F52_EVENT_TYPE,
  });

  const insertAssessmentStmt = db.prepare(`
    INSERT INTO ${F52_ASSESSMENTS_TABLE} (
      id,
      tenant_id,
      hazard_id,
      source_feed,
      hazard_type,
      asset_id,
      distance_km,
      buffer_km,
      impact_severity,
      e2ee_protected,
      recompute_interval_min,
      checksum,
      assessed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listAssessmentsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      hazard_id,
      source_feed,
      hazard_type,
      asset_id,
      distance_km,
      buffer_km,
      impact_severity,
      e2ee_protected,
      recompute_interval_min,
      checksum,
      assessed_at
    FROM ${F52_ASSESSMENTS_TABLE}
    WHERE tenant_id = ? AND hazard_id = ?
    ORDER BY assessed_at DESC
    LIMIT ?
  `);

  const deleteAssessmentsStmt = db.prepare(`
    DELETE FROM ${F52_ASSESSMENTS_TABLE}
    WHERE tenant_id = ? AND hazard_id = ?
  `);

  const countAssessmentsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F52_ASSESSMENTS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F52_TABLE,
    assessmentsTable: F52_ASSESSMENTS_TABLE,
    contract: F52_CONTRACT,
    eventType: F52_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteAssessmentsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertAssessment({
      tenantId,
      hazardId,
      sourceFeed,
      hazardType,
      assetId,
      distanceKm,
      bufferKm,
      impactSeverity,
      e2eeProtected = false,
      recomputeIntervalMin = 60,
      assessedAt,
    }) {
      const id = `f52_imp_${crypto.randomUUID().slice(0, 12)}`;
      const ts = assessedAt || new Date().toISOString();
      const e2eeFlag = e2eeProtected ? 1 : 0;
      const checksum = sha256Json({
        id,
        tenantId,
        hazardId,
        sourceFeed,
        hazardType,
        assetId,
        distanceKm,
        bufferKm,
        impactSeverity,
        e2eeProtected: Boolean(e2eeProtected),
        recomputeIntervalMin,
        assessedAt: ts,
      });
      insertAssessmentStmt.run(
        id,
        tenantId,
        hazardId,
        sourceFeed,
        hazardType,
        assetId,
        distanceKm,
        bufferKm,
        impactSeverity,
        e2eeFlag,
        recomputeIntervalMin,
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        hazardId,
        sourceFeed,
        hazardType,
        assetId,
        distanceKm,
        bufferKm,
        impactSeverity,
        e2eeProtected: Boolean(e2eeProtected),
        recomputeIntervalMin,
        checksum,
        assessedAt: ts,
      };
    },
    listAssessments(tenantId, hazardId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listAssessmentsStmt
        .all(tenantId, hazardId, safeLimit)
        .map((r) => ({
          id: r.id,
          tenantId: r.tenant_id,
          hazardId: r.hazard_id,
          sourceFeed: r.source_feed,
          hazardType: r.hazard_type,
          assetId: r.asset_id,
          distanceKm: r.distance_km,
          bufferKm: r.buffer_km,
          impactSeverity: r.impact_severity,
          e2eeProtected: Boolean(r.e2ee_protected),
          recomputeIntervalMin: r.recompute_interval_min,
          checksum: r.checksum,
          assessedAt: r.assessed_at,
        }));
    },
    countAssessments(tenantId) {
      const row = countAssessmentsStmt.get(tenantId);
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
