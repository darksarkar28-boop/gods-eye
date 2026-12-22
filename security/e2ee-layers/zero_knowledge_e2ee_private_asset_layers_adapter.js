import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F60_TABLE = 'gods_eye_e2ee_asset_layers_f60';
export const F60_BLOBS_TABLE = 'gods_eye_f60_encrypted_blobs';
export const F60_CONTRACT = 'internal.core.v1';
export const F60_EVENT_TYPE =
  'com.aether.r32.zero_knowledge_e2ee_private_asset_layers.v1';

/**
 * SQLite persistence adapter for R32-F60 (Zero-Knowledge E2EE Private Asset Layers).
 */
export function createF60Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F60_TABLE,
    featureId: 'R32-F60',
    eventType: F60_EVENT_TYPE,
  });

  const insertBlobStmt = db.prepare(`
    INSERT INTO ${F60_BLOBS_TABLE} (
      id,
      tenant_id,
      layer_id,
      key_id,
      cipher_alg,
      iv_hex,
      auth_tag_hex,
      ciphertext_b64,
      plaintext_coords_detected,
      enclave_geofence_mode,
      checksum,
      stored_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listBlobsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      layer_id,
      key_id,
      cipher_alg,
      iv_hex,
      auth_tag_hex,
      ciphertext_b64,
      plaintext_coords_detected,
      enclave_geofence_mode,
      checksum,
      stored_at
    FROM ${F60_BLOBS_TABLE}
    WHERE tenant_id = ? AND layer_id = ?
    ORDER BY stored_at DESC
    LIMIT ?
  `);

  const deleteBlobsStmt = db.prepare(`
    DELETE FROM ${F60_BLOBS_TABLE}
    WHERE tenant_id = ? AND layer_id = ?
  `);

  const countBlobsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F60_BLOBS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F60_TABLE,
    blobsTable: F60_BLOBS_TABLE,
    contract: F60_CONTRACT,
    eventType: F60_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteBlobsStmt.run(String(tenantId ?? ''), String(id ?? ''));
      return repo.delete({ tenantId, actorId, id });
    },
    insertBlob({
      tenantId,
      layerId,
      keyId,
      cipherAlg,
      ivHex,
      authTagHex,
      ciphertextB64,
      plaintextCoordsDetected = 0,
      enclaveGeofenceMode = false,
      storedAt,
    }) {
      const id = `f60_blb_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId ?? '');
      const safeLayerId = String(layerId ?? '');
      const safeKeyId = String(keyId ?? '');
      const safeCipherAlg = String(cipherAlg || 'aes-256-gcm');
      const safeIvHex = String(ivHex ?? '');
      const safeAuthTagHex = String(authTagHex ?? '');
      const safeCiphertextB64 = String(ciphertextB64 ?? '');
      const safePlaintextCoordsDetected = Number(plaintextCoordsDetected)
        ? 1
        : 0;
      const safeEnclaveGeofenceMode = enclaveGeofenceMode ? 1 : 0;
      const ts = storedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        layerId: safeLayerId,
        keyId: safeKeyId,
        cipherAlg: safeCipherAlg,
        ivHex: safeIvHex,
        authTagHex: safeAuthTagHex,
        ciphertextB64: safeCiphertextB64,
        plaintextCoordsDetected: safePlaintextCoordsDetected,
        enclaveGeofenceMode: safeEnclaveGeofenceMode,
        storedAt: ts,
      });
      insertBlobStmt.run(
        id,
        safeTenantId,
        safeLayerId,
        safeKeyId,
        safeCipherAlg,
        safeIvHex,
        safeAuthTagHex,
        safeCiphertextB64,
        safePlaintextCoordsDetected,
        safeEnclaveGeofenceMode,
        checksum,
        ts,
      );
      return {
        id,
        tenantId: safeTenantId,
        layerId: safeLayerId,
        keyId: safeKeyId,
        cipherAlg: safeCipherAlg,
        ivHex: safeIvHex,
        authTagHex: safeAuthTagHex,
        ciphertextB64: safeCiphertextB64,
        plaintextCoordsDetected: safePlaintextCoordsDetected,
        enclaveGeofenceMode: Boolean(safeEnclaveGeofenceMode),
        checksum,
        storedAt: ts,
      };
    },
    listBlobs(tenantId, layerId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listBlobsStmt
        .all(String(tenantId ?? ''), String(layerId ?? ''), safeLimit)
        .map((r) => ({
          id: r.id,
          tenantId: r.tenant_id,
          layerId: r.layer_id,
          keyId: r.key_id,
          cipherAlg: r.cipher_alg,
          ivHex: r.iv_hex,
          authTagHex: r.auth_tag_hex,
          ciphertextB64: r.ciphertext_b64,
          plaintextCoordsDetected: Number(r.plaintext_coords_detected || 0),
          enclaveGeofenceMode: Boolean(r.enclave_geofence_mode),
          checksum: r.checksum,
          storedAt: r.stored_at,
        }));
    },
    countBlobs(tenantId) {
      const row = countBlobsStmt.get(String(tenantId ?? ''));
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
