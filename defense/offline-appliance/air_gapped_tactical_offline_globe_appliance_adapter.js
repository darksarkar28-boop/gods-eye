import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F63_TABLE = 'gods_eye_offline_appliances_f63';
export const F63_BUNDLES_TABLE = 'gods_eye_f63_pmtiles_bundles';
export const F63_CONTRACT = 'internal.core.v1';
export const F63_EVENT_TYPE =
  'com.aether.r32.air_gapped_tactical_offline_globe_appliance.v1';

/**
 * SQLite persistence adapter for R32-F63 (Air-Gapped Tactical Offline Globe Appliance).
 */
export function createF63Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F63_TABLE,
    featureId: 'R32-F63',
    eventType: F63_EVENT_TYPE,
  });

  const insertBundleStmt = db.prepare(`
    INSERT INTO ${F63_BUNDLES_TABLE} (
      id,
      tenant_id,
      appliance_id,
      region_code,
      oci_image_digest,
      pmtiles_size_mb,
      terrain_included,
      outbound_packets_allowed,
      airgap_verified,
      checksum,
      packed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listBundlesStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      appliance_id,
      region_code,
      oci_image_digest,
      pmtiles_size_mb,
      terrain_included,
      outbound_packets_allowed,
      airgap_verified,
      checksum,
      packed_at
    FROM ${F63_BUNDLES_TABLE}
    WHERE tenant_id = ? AND appliance_id = ?
    ORDER BY packed_at DESC
    LIMIT ?
  `);

  const deleteBundlesStmt = db.prepare(`
    DELETE FROM ${F63_BUNDLES_TABLE}
    WHERE tenant_id = ? AND appliance_id = ?
  `);

  const countBundlesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F63_BUNDLES_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F63_TABLE,
    bundlesTable: F63_BUNDLES_TABLE,
    contract: F63_CONTRACT,
    eventType: F63_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteBundlesStmt.run(String(tenantId || ''), String(id || ''));
      return repo.delete({ tenantId, actorId, id });
    },
    insertBundle({
      tenantId,
      applianceId,
      regionCode,
      ociImageDigest,
      pmtilesSizeMb,
      terrainIncluded,
      outboundPacketsAllowed,
      airgapVerified,
      packedAt,
    }) {
      const id = `f63_bnd_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || '');
      const safeApplianceId = String(applianceId || '');
      const safeRegionCode = String(regionCode || 'global-base');
      const safeOciImageDigest = String(ociImageDigest || 'sha256:0');
      const safePmtilesSizeMb = Number(pmtilesSizeMb ?? 0);
      const safeTerrainIncluded = Boolean(terrainIncluded);
      const safeOutboundPacketsAllowed = Boolean(outboundPacketsAllowed);
      const safeAirgapVerified = Boolean(airgapVerified);
      const ts = packedAt ? String(packedAt) : new Date().toISOString();

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        applianceId: safeApplianceId,
        regionCode: safeRegionCode,
        ociImageDigest: safeOciImageDigest,
        pmtilesSizeMb: safePmtilesSizeMb,
        terrainIncluded: safeTerrainIncluded,
        outboundPacketsAllowed: safeOutboundPacketsAllowed,
        airgapVerified: safeAirgapVerified,
        packedAt: ts,
      });

      insertBundleStmt.run(
        id,
        safeTenantId,
        safeApplianceId,
        safeRegionCode,
        safeOciImageDigest,
        safePmtilesSizeMb,
        safeTerrainIncluded ? 1 : 0,
        safeOutboundPacketsAllowed ? 1 : 0,
        safeAirgapVerified ? 1 : 0,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        applianceId: safeApplianceId,
        regionCode: safeRegionCode,
        ociImageDigest: safeOciImageDigest,
        pmtilesSizeMb: safePmtilesSizeMb,
        terrainIncluded: safeTerrainIncluded,
        outboundPacketsAllowed: safeOutboundPacketsAllowed,
        airgapVerified: safeAirgapVerified,
        checksum,
        packedAt: ts,
      };
    },
    listBundles(tenantId, applianceId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listBundlesStmt
        .all(String(tenantId || ''), String(applianceId || ''), safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          applianceId: row.appliance_id,
          regionCode: row.region_code,
          ociImageDigest: row.oci_image_digest,
          pmtilesSizeMb: row.pmtiles_size_mb,
          terrainIncluded: Boolean(row.terrain_included),
          outboundPacketsAllowed: Boolean(row.outbound_packets_allowed),
          airgapVerified: Boolean(row.airgap_verified),
          checksum: row.checksum,
          packedAt: row.packed_at,
        }));
    },
    countBundles(tenantId) {
      const row = countBundlesStmt.get(String(tenantId || ''));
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
