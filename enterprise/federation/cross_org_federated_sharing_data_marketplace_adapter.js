import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F37_TABLE = 'gods_eye_ecosystem_federation_links_f37';
export const F37_HANDSHAKES_TABLE = 'gods_eye_f37_capability_handshakes';
export const F37_FEATURE_ID = 'R32-F37';
export const F37_CONTRACT = 'internal.core.v1';
export const F37_EVENT_TYPE =
  'com.aether.r32.cross_org_federated_sharing_data_marketplace.v1';

/**
 * Create the SQLite-backed persistence adapter for R32-F37
 * (Cross-Org Federated Sharing & Data Marketplace).
 *
 * @param {object} db - SQLite database handle (better-sqlite3 / node:sqlite compatible).
 */
export function createF37Adapter(db) {
  if (!db) {
    throw new TypeError(
      'createF37Adapter requires an initialized SQLite db instance.',
    );
  }

  const repository = createSqliteRepository({
    db,
    tableName: F37_TABLE,
    featureId: F37_FEATURE_ID,
    eventType: F37_EVENT_TYPE,
  });

  const stmtInsertHandshake = db.prepare(`
    INSERT INTO ${F37_HANDSHAKES_TABLE} (
      id,
      tenant_id,
      link_id,
      peer_org_id,
      requested_capabilities_json,
      negotiated_capabilities_json,
      handshake_signature,
      latency_ms,
      status,
      checksum,
      negotiated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtListHandshakesByLink = db.prepare(`
    SELECT
      id,
      tenant_id,
      link_id,
      peer_org_id,
      requested_capabilities_json,
      negotiated_capabilities_json,
      handshake_signature,
      latency_ms,
      status,
      checksum,
      negotiated_at
    FROM ${F37_HANDSHAKES_TABLE}
    WHERE tenant_id = ? AND link_id = ?
    ORDER BY negotiated_at DESC
    LIMIT ?
  `);

  const stmtListHandshakesByTenant = db.prepare(`
    SELECT
      id,
      tenant_id,
      link_id,
      peer_org_id,
      requested_capabilities_json,
      negotiated_capabilities_json,
      handshake_signature,
      latency_ms,
      status,
      checksum,
      negotiated_at
    FROM ${F37_HANDSHAKES_TABLE}
    WHERE tenant_id = ?
    ORDER BY negotiated_at DESC
    LIMIT ?
  `);

  const stmtDeleteHandshakesForLink = db.prepare(`
    DELETE FROM ${F37_HANDSHAKES_TABLE}
    WHERE tenant_id = ? AND link_id = ?
  `);

  const stmtCountHandshakesByTenant = db.prepare(`
    SELECT COUNT(*) AS total
    FROM ${F37_HANDSHAKES_TABLE}
    WHERE tenant_id = ?
  `);

  const stmtCountHandshakesByLink = db.prepare(`
    SELECT COUNT(*) AS total
    FROM ${F37_HANDSHAKES_TABLE}
    WHERE tenant_id = ? AND link_id = ?
  `);

  function mapHandshakeRow(row) {
    if (!row) return null;
    let requestedCapabilities = [];
    let negotiatedCapabilities = [];
    try {
      requestedCapabilities = JSON.parse(
        row.requested_capabilities_json || '[]',
      );
    } catch {
      requestedCapabilities = [];
    }
    try {
      negotiatedCapabilities = JSON.parse(
        row.negotiated_capabilities_json || '[]',
      );
    } catch {
      negotiatedCapabilities = [];
    }

    return {
      id: row.id,
      tenantId: row.tenant_id,
      linkId: row.link_id,
      peerOrgId: row.peer_org_id,
      requestedCapabilities,
      negotiatedCapabilities,
      handshakeSignature: row.handshake_signature,
      latencyMs: row.latency_ms,
      status: row.status,
      checksum: row.checksum,
      negotiatedAt: row.negotiated_at,
    };
  }

  function digestPayload(value) {
    return sha256Json(value);
  }

  function insertHandshake({
    id,
    tenantId,
    linkId,
    peerOrgId,
    requestedCapabilities,
    negotiatedCapabilities,
    handshakeSignature,
    latencyMs,
    status,
    checksum,
    negotiatedAt,
  }) {
    const requestedJson = JSON.stringify(
      Array.isArray(requestedCapabilities) ? requestedCapabilities : [],
    );
    const negotiatedJson = JSON.stringify(
      Array.isArray(negotiatedCapabilities) ? negotiatedCapabilities : [],
    );
    const ts = negotiatedAt || new Date().toISOString();
    const rowChecksum =
      checksum ||
      digestPayload({
        id,
        tenantId,
        linkId,
        peerOrgId,
        requestedCapabilities,
        negotiatedCapabilities,
        handshakeSignature,
        latencyMs,
        status,
        negotiatedAt: ts,
      });

    stmtInsertHandshake.run(
      id,
      tenantId,
      linkId,
      peerOrgId,
      requestedJson,
      negotiatedJson,
      handshakeSignature,
      latencyMs,
      status,
      rowChecksum,
      ts,
    );

    return {
      id,
      tenantId,
      linkId,
      peerOrgId,
      requestedCapabilities: Array.isArray(requestedCapabilities)
        ? requestedCapabilities
        : [],
      negotiatedCapabilities: Array.isArray(negotiatedCapabilities)
        ? negotiatedCapabilities
        : [],
      handshakeSignature,
      latencyMs,
      status,
      checksum: rowChecksum,
      negotiatedAt: ts,
    };
  }

  function listHandshakes(tenantId, linkId = null, limit = 50) {
    const safeLimit = Math.min(
      Math.max(Number.parseInt(limit, 10) || 50, 1),
      200,
    );
    const rows = linkId
      ? stmtListHandshakesByLink.all(tenantId, linkId, safeLimit)
      : stmtListHandshakesByTenant.all(tenantId, safeLimit);
    return rows.map(mapHandshakeRow);
  }

  function deleteHandshakesForLink(tenantId, linkId) {
    const info = stmtDeleteHandshakesForLink.run(tenantId, linkId);
    return Number(info?.changes ?? 0);
  }

  function countHandshakes(tenantId, linkId = null) {
    const row = linkId
      ? stmtCountHandshakesByLink.get(tenantId, linkId)
      : stmtCountHandshakesByTenant.get(tenantId);
    return Number(row?.total ?? 0);
  }

  return {
    tableName: F37_TABLE,
    handshakesTableName: F37_HANDSHAKES_TABLE,
    featureId: F37_FEATURE_ID,
    contract: F37_CONTRACT,
    eventType: F37_EVENT_TYPE,
    // Primary repository operations
    create: (params) => repository.create(params),
    getById: (params) => repository.getById(params),
    list: (params) => repository.list(params),
    update: (params) => repository.update(params),
    delete: (params) => repository.delete(params),
    getIdempotent: (params) => repository.getIdempotent(params),
    saveIdempotent: (params) => repository.saveIdempotent(params),
    // Supporting capability handshakes table operations
    insertHandshake,
    listHandshakes,
    deleteHandshakesForLink,
    countHandshakes,
    digestPayload,
  };
}
