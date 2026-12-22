import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F70_TABLE = 'gods_eye_pattern_of_life_f70';
export const F70_CLUSTERS_TABLE = 'gods_eye_f70_trajectory_clusters';
export const F70_CONTRACT = 'internal.core.v1';
export const F70_EVENT_TYPE =
  'com.aether.r32.automated_threat_actor_pattern_of_life.v1';

/**
 * SQLite persistence adapter for R32-F70 (Automated Threat-Actor Pattern-of-Life).
 */
export function createF70Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F70_TABLE,
    featureId: 'R32-F70',
    eventType: F70_EVENT_TYPE,
  });

  const insertClusterStmt = db.prepare(`
    INSERT INTO ${F70_CLUSTERS_TABLE} (
      id,
      tenant_id,
      profile_id,
      actor_handle,
      ping_count,
      kalman_smoothed,
      cluster_count,
      anomaly_score,
      f1_estimate,
      restricted_access,
      checksum,
      analyzed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listClustersStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      profile_id,
      actor_handle,
      ping_count,
      kalman_smoothed,
      cluster_count,
      anomaly_score,
      f1_estimate,
      restricted_access,
      checksum,
      analyzed_at
    FROM ${F70_CLUSTERS_TABLE}
    WHERE tenant_id = ? AND profile_id = ?
    ORDER BY analyzed_at DESC
    LIMIT ?
  `);

  const deleteClustersStmt = db.prepare(`
    DELETE FROM ${F70_CLUSTERS_TABLE}
    WHERE tenant_id = ? AND profile_id = ?
  `);

  const countClustersStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F70_CLUSTERS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F70_TABLE,
    clustersTable: F70_CLUSTERS_TABLE,
    contract: F70_CONTRACT,
    eventType: F70_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteClustersStmt.run(String(tenantId || ''), String(id || ''));
      return repo.delete({ tenantId, actorId, id });
    },
    insertCluster({
      tenantId,
      profileId,
      actorHandle,
      pingCount,
      kalmanSmoothed,
      clusterCount,
      anomalyScore,
      f1Estimate,
      restrictedAccess = true,
      analyzedAt,
    }) {
      const id = `f70_cls_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || 'default-tenant');
      const safeProfileId = String(profileId || 'unknown-profile');
      const safeActorHandle = String(actorHandle || 'unknown-actor');
      const safePingCount = Math.max(0, Number(pingCount ?? 0) || 0);
      const safeKalmanSmoothed = Boolean(kalmanSmoothed);
      const safeClusterCount = Math.max(0, Number(clusterCount ?? 0) || 0);
      const safeAnomalyScore = Number(
        Math.max(0, Math.min(1, Number(anomalyScore ?? 0) || 0)).toFixed(3),
      );
      const safeF1Estimate = Number(
        Math.max(0, Math.min(1, Number(f1Estimate ?? 0.85) || 0.85)).toFixed(3),
      );
      const safeRestrictedAccess = Boolean(restrictedAccess);
      const ts = String(analyzedAt || new Date().toISOString());

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        profileId: safeProfileId,
        actorHandle: safeActorHandle,
        pingCount: safePingCount,
        kalmanSmoothed: safeKalmanSmoothed,
        clusterCount: safeClusterCount,
        anomalyScore: safeAnomalyScore,
        f1Estimate: safeF1Estimate,
        restrictedAccess: safeRestrictedAccess,
        analyzedAt: ts,
      });

      insertClusterStmt.run(
        id,
        safeTenantId,
        safeProfileId,
        safeActorHandle,
        safePingCount,
        safeKalmanSmoothed ? 1 : 0,
        safeClusterCount,
        safeAnomalyScore,
        safeF1Estimate,
        safeRestrictedAccess ? 1 : 0,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        profileId: safeProfileId,
        actorHandle: safeActorHandle,
        pingCount: safePingCount,
        kalmanSmoothed: safeKalmanSmoothed,
        clusterCount: safeClusterCount,
        anomalyScore: safeAnomalyScore,
        f1Estimate: safeF1Estimate,
        restrictedAccess: safeRestrictedAccess,
        checksum,
        analyzedAt: ts,
      };
    },
    listClusters(tenantId, profileId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listClustersStmt
        .all(String(tenantId || ''), String(profileId || ''), safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          profileId: row.profile_id,
          actorHandle: row.actor_handle,
          pingCount: row.ping_count,
          kalmanSmoothed: Boolean(row.kalman_smoothed),
          clusterCount: row.cluster_count,
          anomalyScore: row.anomaly_score,
          f1Estimate: row.f1_estimate,
          restrictedAccess: Boolean(row.restricted_access),
          checksum: row.checksum,
          analyzedAt: row.analyzed_at,
        }));
    },
    countClusters(tenantId) {
      const row = countClustersStmt.get(String(tenantId || ''));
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
