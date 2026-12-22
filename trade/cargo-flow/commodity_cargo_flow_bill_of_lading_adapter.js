import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F56_TABLE = 'gods_eye_cargo_manifests_f56';
export const F56_TONNAGE_TABLE = 'gods_eye_f56_tonnage_estimates';
export const F56_CONTRACT = 'internal.core.v1';
export const F56_EVENT_TYPE =
  'com.aether.r32.commodity_cargo_flow_bill_of_lading.v1';

/**
 * SQLite persistence adapter for R32-F56 (Commodity & Cargo-Flow Bill-of-Lading).
 */
export function createF56Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F56_TABLE,
    featureId: 'R32-F56',
    eventType: F56_EVENT_TYPE,
  });

  const insertTonnageStmt = db.prepare(`
    INSERT INTO ${F56_TONNAGE_TABLE} (
      id,
      tenant_id,
      manifest_id,
      vessel_mmsi,
      commodity_type,
      draft_before_m,
      draft_after_m,
      sea_state_beaufort,
      corrected_draft_delta_m,
      estimated_tonnage_mt,
      bill_of_lading_ref,
      checksum,
      computed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listTonnageStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      manifest_id,
      vessel_mmsi,
      commodity_type,
      draft_before_m,
      draft_after_m,
      sea_state_beaufort,
      corrected_draft_delta_m,
      estimated_tonnage_mt,
      bill_of_lading_ref,
      checksum,
      computed_at
    FROM ${F56_TONNAGE_TABLE}
    WHERE tenant_id = ? AND manifest_id = ?
    ORDER BY computed_at DESC
    LIMIT ?
  `);

  const deleteTonnageStmt = db.prepare(`
    DELETE FROM ${F56_TONNAGE_TABLE}
    WHERE tenant_id = ? AND manifest_id = ?
  `);

  const countTonnageStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F56_TONNAGE_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F56_TABLE,
    tonnageTable: F56_TONNAGE_TABLE,
    contract: F56_CONTRACT,
    eventType: F56_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteTonnageStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertTonnageEstimate({
      tenantId,
      manifestId,
      vesselMmsi,
      commodityType,
      draftBeforeM,
      draftAfterM,
      seaStateBeaufort,
      correctedDraftDeltaM,
      estimatedTonnageMt,
      billOfLadingRef,
      computedAt,
    }) {
      const id = `f56_ton_${crypto.randomUUID().slice(0, 12)}`;
      const ts = computedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        manifestId,
        vesselMmsi,
        commodityType,
        draftBeforeM,
        draftAfterM,
        seaStateBeaufort,
        correctedDraftDeltaM,
        estimatedTonnageMt,
        billOfLadingRef,
        computedAt: ts,
      });
      insertTonnageStmt.run(
        id,
        tenantId,
        manifestId,
        String(vesselMmsi || '000000000'),
        String(commodityType || 'crude_oil'),
        Number(draftBeforeM ?? 0),
        Number(draftAfterM ?? 0),
        Number(seaStateBeaufort ?? 0),
        Number(correctedDraftDeltaM ?? 0),
        Number(estimatedTonnageMt ?? 0),
        String(billOfLadingRef || ''),
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        manifestId,
        vesselMmsi: String(vesselMmsi || '000000000'),
        commodityType: String(commodityType || 'crude_oil'),
        draftBeforeM: Number(draftBeforeM ?? 0),
        draftAfterM: Number(draftAfterM ?? 0),
        seaStateBeaufort: Number(seaStateBeaufort ?? 0),
        correctedDraftDeltaM: Number(correctedDraftDeltaM ?? 0),
        estimatedTonnageMt: Number(estimatedTonnageMt ?? 0),
        billOfLadingRef: String(billOfLadingRef || ''),
        checksum,
        computedAt: ts,
      };
    },
    listTonnageEstimates(tenantId, manifestId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listTonnageStmt
        .all(tenantId, manifestId, safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          manifestId: row.manifest_id,
          vesselMmsi: row.vessel_mmsi,
          commodityType: row.commodity_type,
          draftBeforeM: row.draft_before_m,
          draftAfterM: row.draft_after_m,
          seaStateBeaufort: row.sea_state_beaufort,
          correctedDraftDeltaM: row.corrected_draft_delta_m,
          estimatedTonnageMt: row.estimated_tonnage_mt,
          billOfLadingRef: row.bill_of_lading_ref,
          checksum: row.checksum,
          computedAt: row.computed_at,
        }));
    },
    countTonnageEstimates(tenantId) {
      const row = countTonnageStmt.get(tenantId);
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
