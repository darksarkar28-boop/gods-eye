/**
 * R32-F45: Sentinel-1/2 & SAR Change-Detection — Repository Adapter
 * Contract: internal.core.v1
 * Event Type: com.aether.r32.sentinel_1_2_sar_change_detection.v1
 */

import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F45_TABLE = 'gods_eye_sar_change_detections_f45';
export const F45_DIFFS_TABLE = 'gods_eye_f45_backscatter_diffs';
export const F45_CONTRACT = 'internal.core.v1';
export const F45_EVENT_TYPE =
  'com.aether.r32.sentinel_1_2_sar_change_detection.v1';

/**
 * Create the F45 SQLite adapter wrapping the primary table and supporting backscatter diffs table.
 * @param {object} db - SQLite database instance (better-sqlite3 compatible)
 */
export function createF45Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F45_TABLE,
    featureId: 'R32-F45',
    eventType: F45_EVENT_TYPE,
  });

  const insertDiffStmt = db.prepare(`
    INSERT INTO ${F45_DIFFS_TABLE} (
      id,
      tenant_id,
      detection_id,
      stac_item_id,
      sensor,
      before_db,
      after_db,
      diff_db,
      anomaly_pct,
      change_detected,
      checksum,
      analyzed_at
    ) VALUES (
      @id,
      @tenant_id,
      @detection_id,
      @stac_item_id,
      @sensor,
      @before_db,
      @after_db,
      @diff_db,
      @anomaly_pct,
      @change_detected,
      @checksum,
      @analyzed_at
    )
  `);

  const listDiffsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      detection_id,
      stac_item_id,
      sensor,
      before_db,
      after_db,
      diff_db,
      anomaly_pct,
      change_detected,
      checksum,
      analyzed_at
    FROM ${F45_DIFFS_TABLE}
    WHERE tenant_id = ? AND detection_id = ?
    ORDER BY analyzed_at DESC
    LIMIT ?
  `);

  const deleteDiffsByDetectionStmt = db.prepare(`
    DELETE FROM ${F45_DIFFS_TABLE}
    WHERE tenant_id = ? AND detection_id = ?
  `);

  const telemetryStmt = db.prepare(`
    SELECT
      COUNT(*) AS total_diffs,
      SUM(CASE WHEN change_detected = 1 THEN 1 ELSE 0 END) AS changes_detected,
      SUM(CASE WHEN sensor = 'sentinel-1-sar' THEN 1 ELSE 0 END) AS sar_count,
      SUM(CASE WHEN sensor = 'sentinel-2-eo' THEN 1 ELSE 0 END) AS eo_count,
      AVG(ABS(diff_db)) AS avg_abs_diff_db,
      AVG(anomaly_pct) AS avg_anomaly_pct,
      MAX(analyzed_at) AS last_analyzed_at
    FROM ${F45_DIFFS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F45_TABLE,
    diffsTable: F45_DIFFS_TABLE,
    contract: F45_CONTRACT,
    eventType: F45_EVENT_TYPE,

    create({ tenantId, actorId, title, status, payload }) {
      return repo.create({ tenantId, actorId, title, status, payload });
    },

    getById({ tenantId, id }) {
      return repo.getById({ tenantId, id });
    },

    list({ tenantId, status, limit, offset }) {
      return repo.list({ tenantId, status, limit, offset });
    },

    update({ tenantId, id, actorId, expectedVersion, title, status, payload }) {
      return repo.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title,
        status,
        payload,
      });
    },

    delete({ tenantId, id, actorId }) {
      return repo.delete({ tenantId, id, actorId });
    },

    getIdempotent({ tenantId, idempotencyKey }) {
      return repo.getIdempotent({ tenantId, idempotencyKey });
    },

    saveIdempotent({ tenantId, idempotencyKey, response }) {
      return repo.saveIdempotent({ tenantId, idempotencyKey, response });
    },

    insertDiff(diff) {
      const checksum =
        diff.checksum ||
        sha256Json({
          id: diff.id,
          tenantId: diff.tenant_id,
          detectionId: diff.detection_id,
          stacItemId: diff.stac_item_id,
          sensor: diff.sensor,
          beforeDb: diff.before_db,
          afterDb: diff.after_db,
          diffDb: diff.diff_db,
          anomalyPct: diff.anomaly_pct,
          changeDetected: diff.change_detected,
          analyzedAt: diff.analyzed_at,
        });

      const row = {
        id: diff.id,
        tenant_id: diff.tenant_id,
        detection_id: diff.detection_id,
        stac_item_id: diff.stac_item_id,
        sensor: diff.sensor,
        before_db: diff.before_db,
        after_db: diff.after_db,
        diff_db: diff.diff_db,
        anomaly_pct: diff.anomaly_pct,
        change_detected: diff.change_detected ? 1 : 0,
        checksum,
        analyzed_at: diff.analyzed_at,
      };

      insertDiffStmt.run(row);
      return { ...row, change_detected: Boolean(row.change_detected) };
    },

    listDiffs(tenantId, detectionId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
      return listDiffsStmt.all(tenantId, detectionId, safeLimit).map((r) => ({
        ...r,
        change_detected: Boolean(r.change_detected),
      }));
    },

    deleteDiffsByDetection(tenantId, detectionId) {
      const info = deleteDiffsByDetectionStmt.run(tenantId, detectionId);
      return info?.changes ?? 0;
    },

    getDiffTelemetry(tenantId) {
      const row = telemetryStmt.get(tenantId) || {};
      return {
        totalDiffs: Number(row.total_diffs || 0),
        changesDetected: Number(row.changes_detected || 0),
        sarCount: Number(row.sar_count || 0),
        eoCount: Number(row.eo_count || 0),
        avgAbsDiffDb:
          row.avg_abs_diff_db != null
            ? Number(Number(row.avg_abs_diff_db).toFixed(3))
            : 0,
        avgAnomalyPct:
          row.avg_anomaly_pct != null
            ? Number(Number(row.avg_anomaly_pct).toFixed(2))
            : 0,
        lastAnalyzedAt: row.last_analyzed_at || null,
      };
    },
  };
}
