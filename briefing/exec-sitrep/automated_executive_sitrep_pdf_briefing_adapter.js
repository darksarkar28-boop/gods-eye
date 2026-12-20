import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F58_TABLE = 'gods_eye_exec_sitreps_f58';
export const F58_EDITIONS_TABLE = 'gods_eye_f58_sitrep_editions';
export const F58_CONTRACT = 'internal.core.v1';
export const F58_EVENT_TYPE =
  'com.aether.r32.automated_executive_sitrep_pdf_briefing.v1';

/**
 * SQLite persistence adapter for R32-F58 (Automated Executive SitRep PDF/Briefing).
 */
export function createF58Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F58_TABLE,
    featureId: 'R32-F58',
    eventType: F58_EVENT_TYPE,
  });

  const insertEditionStmt = db.prepare(`
    INSERT INTO ${F58_EDITIONS_TABLE} (
      id,
      tenant_id,
      sitrep_id,
      aoi_name,
      classification_mark,
      cited_event_ids_json,
      uncited_claims_blocked,
      cesium_snapshot_ref,
      pdf_byte_size,
      generation_ms,
      checksum,
      generated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listEditionsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      sitrep_id,
      aoi_name,
      classification_mark,
      cited_event_ids_json,
      uncited_claims_blocked,
      cesium_snapshot_ref,
      pdf_byte_size,
      generation_ms,
      checksum,
      generated_at
    FROM ${F58_EDITIONS_TABLE}
    WHERE tenant_id = ? AND sitrep_id = ?
    ORDER BY generated_at DESC
    LIMIT ?
  `);

  const deleteEditionsStmt = db.prepare(`
    DELETE FROM ${F58_EDITIONS_TABLE}
    WHERE tenant_id = ? AND sitrep_id = ?
  `);

  const countEditionsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F58_EDITIONS_TABLE}
    WHERE tenant_id = ?
  `);

  function mapEditionRow(r) {
    let citedEventIds = [];
    try {
      const parsed = JSON.parse(r.cited_event_ids_json || '[]');
      citedEventIds = Array.isArray(parsed) ? parsed : [];
    } catch {
      citedEventIds = [];
    }
    return {
      id: r.id,
      tenantId: r.tenant_id,
      sitrepId: r.sitrep_id,
      aoiName: r.aoi_name,
      classificationMark: r.classification_mark,
      citedEventIds,
      uncitedClaimsBlocked: Number(r.uncited_claims_blocked || 0),
      cesiumSnapshotRef: r.cesium_snapshot_ref,
      pdfByteSize: Number(r.pdf_byte_size || 0),
      generationMs: Number(r.generation_ms || 0),
      checksum: r.checksum,
      generatedAt: r.generated_at,
    };
  }

  return {
    table: F58_TABLE,
    editionsTable: F58_EDITIONS_TABLE,
    contract: F58_CONTRACT,
    eventType: F58_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteEditionsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertEdition({
      tenantId,
      sitrepId,
      aoiName,
      classificationMark,
      citedEventIds,
      uncitedClaimsBlocked,
      cesiumSnapshotRef,
      pdfByteSize,
      generationMs,
      generatedAt,
    }) {
      const id = `f58_ed_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || '');
      const safeSitrepId = String(sitrepId || '');
      const safeAoiName = String(aoiName || 'unknown-aoi');
      const safeClassificationMark = String(
        classificationMark || 'UNCLASSIFIED',
      );
      const safeCitedEventIds = Array.isArray(citedEventIds)
        ? citedEventIds.map((eid) => String(eid))
        : [];
      const citedEventIdsJson = JSON.stringify(safeCitedEventIds);
      const safeUncitedClaimsBlocked = Math.max(
        0,
        Math.trunc(Number(uncitedClaimsBlocked) || 0),
      );
      const safeCesiumSnapshotRef = String(
        cesiumSnapshotRef || `cesium://snapshots/${id}`,
      );
      const safePdfByteSize = Math.max(0, Math.trunc(Number(pdfByteSize) || 0));
      const safeGenerationMs = Number(
        Math.max(0, Number(generationMs) || 0).toFixed(3),
      );
      const ts = generatedAt || new Date().toISOString();

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        sitrepId: safeSitrepId,
        aoiName: safeAoiName,
        classificationMark: safeClassificationMark,
        citedEventIds: safeCitedEventIds,
        uncitedClaimsBlocked: safeUncitedClaimsBlocked,
        cesiumSnapshotRef: safeCesiumSnapshotRef,
        pdfByteSize: safePdfByteSize,
        generationMs: safeGenerationMs,
        generatedAt: ts,
      });

      insertEditionStmt.run(
        id,
        safeTenantId,
        safeSitrepId,
        safeAoiName,
        safeClassificationMark,
        citedEventIdsJson,
        safeUncitedClaimsBlocked,
        safeCesiumSnapshotRef,
        safePdfByteSize,
        safeGenerationMs,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        sitrepId: safeSitrepId,
        aoiName: safeAoiName,
        classificationMark: safeClassificationMark,
        citedEventIds: safeCitedEventIds,
        uncitedClaimsBlocked: safeUncitedClaimsBlocked,
        cesiumSnapshotRef: safeCesiumSnapshotRef,
        pdfByteSize: safePdfByteSize,
        generationMs: safeGenerationMs,
        checksum,
        generatedAt: ts,
      };
    },
    listEditions(tenantId, sitrepId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listEditionsStmt
        .all(String(tenantId || ''), String(sitrepId || ''), safeLimit)
        .map(mapEditionRow);
    },
    countEditions(tenantId) {
      const row = countEditionsStmt.get(String(tenantId || ''));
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
