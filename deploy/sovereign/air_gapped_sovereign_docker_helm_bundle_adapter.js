import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F31_TABLE = 'gods_eye_deployment_release_meta_f31';
export const F31_CONTRACT = 'internal.core.v1';
export const F31_EVENT_TYPE =
  'com.aether.r32.air_gapped_sovereign_docker_helm_bundle.v1';

const RECONCILE_TABLE = 'gods_eye_f31_gitops_reconciliations';

/**
 * Layer 1 SQLite persistence adapter for R32-F31 (Air-Gapped Sovereign Docker/Helm Bundle).
 */
export function createF31Adapter(db) {
  if (!db) throw new Error('createF31Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F31_TABLE,
    featureId: 'R32-F31',
    eventType: F31_EVENT_TYPE,
  });

  const insertReconcileStmt = db.prepare(`
    INSERT INTO ${RECONCILE_TABLE} (
      id, tenant_id, release_id, chart_version, registry_mirror, sbom_sha256, manifest_json, drift_detected, cold_boot_seconds, reconciled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listReconcilesStmt = db.prepare(`
    SELECT id, tenant_id, release_id, chart_version, registry_mirror, sbom_sha256, manifest_json, drift_detected, cold_boot_seconds, reconciled_at
    FROM ${RECONCILE_TABLE}
    WHERE tenant_id = ? AND release_id = ?
    ORDER BY reconciled_at DESC
    LIMIT ?
  `);

  const deleteReconcilesStmt = db.prepare(`
    DELETE FROM ${RECONCILE_TABLE} WHERE tenant_id = ? AND release_id = ?
  `);

  const countReconcilesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${RECONCILE_TABLE} WHERE tenant_id = ?
  `);

  function mapReconcileRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      releaseId: row.release_id,
      chartVersion: row.chart_version,
      registryMirror: row.registry_mirror,
      sbomSha256: row.sbom_sha256,
      manifest: JSON.parse(row.manifest_json || '{}'),
      driftDetected: Boolean(row.drift_detected),
      coldBootSeconds: Number(row.cold_boot_seconds),
      reconciledAt: row.reconciled_at,
    };
  }

  return {
    repo,

    insertReconciliation(
      tenantId,
      {
        releaseId,
        chartVersion,
        registryMirror,
        sbomSha256,
        manifest,
        driftDetected,
        coldBootSeconds,
      },
    ) {
      const id = `rec_${crypto.randomBytes(8).toString('hex')}`;
      const reconciledAt = new Date().toISOString();
      insertReconcileStmt.run(
        id,
        tenantId,
        releaseId,
        chartVersion,
        registryMirror,
        sbomSha256,
        JSON.stringify(manifest || {}),
        driftDetected ? 1 : 0,
        Number(coldBootSeconds || 0),
        reconciledAt,
      );
      return {
        id,
        tenantId,
        releaseId,
        chartVersion,
        registryMirror,
        sbomSha256,
        manifest: manifest || {},
        driftDetected: Boolean(driftDetected),
        coldBootSeconds: Number(coldBootSeconds || 0),
        reconciledAt,
      };
    },

    listReconciliations(tenantId, releaseId, limit = 50) {
      return listReconcilesStmt
        .all(tenantId, releaseId, limit)
        .map(mapReconcileRow);
    },

    deleteReconciliationsForRelease(tenantId, releaseId) {
      deleteReconcilesStmt.run(tenantId, releaseId);
    },

    countReconciliations(tenantId) {
      return Number(countReconcilesStmt.get(tenantId)?.cnt ?? 0);
    },

    digestManifest(manifest) {
      return sha256Json(manifest);
    },
  };
}
