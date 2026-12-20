import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F51_TABLE = 'gods_eye_public_cctv_feeds_f51';
export const F51_ANOMALIES_TABLE = 'gods_eye_f51_vision_anomalies';
export const F51_CONTRACT = 'internal.core.v1';
export const F51_EVENT_TYPE =
  'com.aether.r32.live_public_cctv_traffic_cam_vision.v1';

/**
 * SQLite persistence adapter for R32-F51 (Live Public-CCTV & Traffic-Cam Vision).
 */
export function createF51Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F51_TABLE,
    featureId: 'R32-F51',
    eventType: F51_EVENT_TYPE,
  });

  const insertAnomalyStmt = db.prepare(`
    INSERT INTO ${F51_ANOMALIES_TABLE} (
      id,
      tenant_id,
      feed_id,
      camera_id,
      stream_healthy,
      auto_hidden,
      anomaly_class,
      confidence,
      fps_measured,
      pii_redacted,
      checksum,
      detected_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listAnomaliesStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      feed_id,
      camera_id,
      stream_healthy,
      auto_hidden,
      anomaly_class,
      confidence,
      fps_measured,
      pii_redacted,
      checksum,
      detected_at
    FROM ${F51_ANOMALIES_TABLE}
    WHERE tenant_id = ? AND feed_id = ?
    ORDER BY detected_at DESC
    LIMIT ?
  `);

  const deleteAnomaliesStmt = db.prepare(`
    DELETE FROM ${F51_ANOMALIES_TABLE}
    WHERE tenant_id = ? AND feed_id = ?
  `);

  const countAnomaliesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F51_ANOMALIES_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F51_TABLE,
    anomaliesTable: F51_ANOMALIES_TABLE,
    contract: F51_CONTRACT,
    eventType: F51_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteAnomaliesStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertAnomaly({
      tenantId,
      feedId,
      cameraId,
      streamHealthy,
      autoHidden,
      anomalyClass,
      confidence,
      fpsMeasured,
      piiRedacted,
      detectedAt,
    }) {
      const id = `f51_anm_${crypto.randomUUID().slice(0, 12)}`;
      const ts = detectedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        feedId,
        cameraId,
        streamHealthy,
        autoHidden,
        anomalyClass,
        confidence,
        fpsMeasured,
        piiRedacted,
        detectedAt: ts,
      });
      insertAnomalyStmt.run(
        id,
        tenantId,
        feedId,
        cameraId,
        streamHealthy ? 1 : 0,
        autoHidden ? 1 : 0,
        anomalyClass,
        confidence,
        fpsMeasured,
        piiRedacted ? 1 : 0,
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        feedId,
        cameraId,
        streamHealthy: Boolean(streamHealthy),
        autoHidden: Boolean(autoHidden),
        anomalyClass,
        confidence,
        fpsMeasured,
        piiRedacted: Boolean(piiRedacted),
        checksum,
        detectedAt: ts,
      };
    },
    listAnomalies(tenantId, feedId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listAnomaliesStmt.all(tenantId, feedId, safeLimit).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        feedId: r.feed_id,
        cameraId: r.camera_id,
        streamHealthy: Boolean(r.stream_healthy),
        autoHidden: Boolean(r.auto_hidden),
        anomalyClass: r.anomaly_class,
        confidence: r.confidence,
        fpsMeasured: r.fps_measured,
        piiRedacted: Boolean(r.pii_redacted),
        checksum: r.checksum,
        detectedAt: r.detected_at,
      }));
    },
    countAnomalies(tenantId) {
      const row = countAnomaliesStmt.get(tenantId);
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
