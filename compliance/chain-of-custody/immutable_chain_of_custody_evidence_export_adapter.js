import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F69_TABLE = 'gods_eye_evidence_vaults_f69';
export const F69_PACKS_TABLE = 'gods_eye_f69_custody_packs';
export const F69_CONTRACT = 'internal.core.v1';
export const F69_EVENT_TYPE =
  'com.aether.r32.immutable_chain_of_custody_evidence_export.v1';

/**
 * SQLite persistence adapter for R32-F69 (Immutable Chain-of-Custody Evidence Export).
 */
export function createF69Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F69_TABLE,
    featureId: 'R32-F69',
    eventType: F69_EVENT_TYPE,
  });

  const insertPackStmt = db.prepare(`
    INSERT INTO ${F69_PACKS_TABLE} (
      id,
      tenant_id,
      vault_id,
      bundle_hash,
      tile_hash,
      geojson_hash,
      tsa_token_ref,
      tsa_verified,
      chain_sequence,
      previous_hash,
      checksum,
      exported_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listPacksStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      vault_id,
      bundle_hash,
      tile_hash,
      geojson_hash,
      tsa_token_ref,
      tsa_verified,
      chain_sequence,
      previous_hash,
      checksum,
      exported_at
    FROM ${F69_PACKS_TABLE}
    WHERE tenant_id = ? AND vault_id = ?
    ORDER BY chain_sequence DESC, exported_at DESC
    LIMIT ?
  `);

  const deletePacksStmt = db.prepare(`
    DELETE FROM ${F69_PACKS_TABLE}
    WHERE tenant_id = ? AND vault_id = ?
  `);

  const countPacksStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F69_PACKS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F69_TABLE,
    packsTable: F69_PACKS_TABLE,
    contract: F69_CONTRACT,
    eventType: F69_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deletePacksStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertPack({
      tenantId,
      vaultId,
      bundleHash,
      tileHash,
      geojsonHash,
      tsaTokenRef,
      tsaVerified,
      chainSequence,
      previousHash,
      exportedAt,
    }) {
      const id = `f69_pack_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || 'default-tenant');
      const safeVaultId = String(vaultId || 'unknown-vault');
      const safeBundleHash = String(bundleHash || '');
      const safeTileHash = String(tileHash || '');
      const safeGeojsonHash = String(geojsonHash || '');
      const safeTsaTokenRef = String(tsaTokenRef || '');
      const safeTsaVerified = Boolean(tsaVerified);
      const safeChainSequence = Number(chainSequence ?? 1);
      const safePreviousHash = String(previousHash || 'GENESIS');
      const ts = exportedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        vaultId: safeVaultId,
        bundleHash: safeBundleHash,
        tileHash: safeTileHash,
        geojsonHash: safeGeojsonHash,
        tsaTokenRef: safeTsaTokenRef,
        tsaVerified: safeTsaVerified,
        chainSequence: safeChainSequence,
        previousHash: safePreviousHash,
        exportedAt: ts,
      });
      insertPackStmt.run(
        id,
        safeTenantId,
        safeVaultId,
        safeBundleHash,
        safeTileHash,
        safeGeojsonHash,
        safeTsaTokenRef,
        safeTsaVerified ? 1 : 0,
        safeChainSequence,
        safePreviousHash,
        checksum,
        ts,
      );
      return {
        id,
        tenantId: safeTenantId,
        vaultId: safeVaultId,
        bundleHash: safeBundleHash,
        tileHash: safeTileHash,
        geojsonHash: safeGeojsonHash,
        tsaTokenRef: safeTsaTokenRef,
        tsaVerified: safeTsaVerified,
        chainSequence: safeChainSequence,
        previousHash: safePreviousHash,
        checksum,
        exportedAt: ts,
      };
    },
    listPacks(tenantId, vaultId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listPacksStmt.all(tenantId, vaultId, safeLimit).map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        vaultId: row.vault_id,
        bundleHash: row.bundle_hash,
        tileHash: row.tile_hash,
        geojsonHash: row.geojson_hash,
        tsaTokenRef: row.tsa_token_ref,
        tsaVerified: Boolean(row.tsa_verified),
        chainSequence: row.chain_sequence,
        previousHash: row.previous_hash,
        checksum: row.checksum,
        exportedAt: row.exported_at,
      }));
    },
    countPacks(tenantId) {
      const row = countPacksStmt.get(tenantId);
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
