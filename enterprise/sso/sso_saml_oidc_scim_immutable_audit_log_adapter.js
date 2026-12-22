import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F27_TABLE = 'gods_eye_enterprise_scim_sync_f27';
export const F27_CONTRACT = 'contracts.auth.rebac.grpc.v1';
export const F27_EVENT_TYPE =
  'com.aether.r32.sso_saml_oidc_scim_immutable_audit_log.v1';

function hydrateProvider(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    protocol: row.protocol,
    issuer: row.issuer,
    audience: row.audience,
    clientId: row.client_id,
    certSha256: row.cert_sha256,
    config: JSON.parse(row.config_json || '{}'),
    enabled: Boolean(row.enabled),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateTuple(row) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    groupId: row.group_id,
    groupName: row.group_name,
    memberId: row.member_id,
    objectType: row.object_type,
    objectId: row.object_id,
    relation: row.relation,
    syncedAt: row.synced_at,
  };
}

function hydrateAuditRow(row) {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    seq: Number(row.seq),
    eventType: row.event_type,
    actorId: row.actor_id,
    resourceId: row.resource_id,
    details: JSON.parse(row.details_json || '{}'),
    prevHash: row.prev_hash,
    entryHash: row.entry_hash,
    createdAt: row.created_at,
  };
}

/**
 * Layer 1 SQLite adapter for R32-F27 (SSO SAML/OIDC, SCIM & Immutable Audit Log).
 * All state is persisted in SQLite with strict tenant_id scoping.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF27Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F27_TABLE,
    featureId: 'R32-F27',
    eventType: F27_EVENT_TYPE,
  });

  const upsertProviderStmt = db.prepare(
    `INSERT INTO gods_eye_f27_sso_providers
      (id, tenant_id, protocol, issuer, audience, client_id, cert_sha256, config_json, enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, id) DO UPDATE SET
       protocol = excluded.protocol,
       issuer = excluded.issuer,
       audience = excluded.audience,
       client_id = excluded.client_id,
       cert_sha256 = excluded.cert_sha256,
       config_json = excluded.config_json,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`,
  );

  const getProviderStmt = db.prepare(
    `SELECT * FROM gods_eye_f27_sso_providers
     WHERE tenant_id = ? AND id = ?`,
  );

  const listProvidersStmt = db.prepare(
    `SELECT * FROM gods_eye_f27_sso_providers
     WHERE tenant_id = ?
     ORDER BY updated_at DESC, id ASC`,
  );

  const countProvidersStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM gods_eye_f27_sso_providers
     WHERE tenant_id = ?`,
  );

  const deleteGroupTuplesStmt = db.prepare(
    `DELETE FROM gods_eye_f27_scim_rebac_tuples
     WHERE tenant_id = ? AND group_id = ?`,
  );

  const insertTupleStmt = db.prepare(
    `INSERT OR REPLACE INTO gods_eye_f27_scim_rebac_tuples
      (id, tenant_id, group_id, group_name, member_id, object_type, object_id, relation, synced_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const countTuplesStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM gods_eye_f27_scim_rebac_tuples
     WHERE tenant_id = ?`,
  );

  const getLatestAuditStmt = db.prepare(
    `SELECT seq, entry_hash FROM gods_eye_f27_immutable_audit_log
     WHERE tenant_id = ?
     ORDER BY seq DESC
     LIMIT 1`,
  );

  const insertAuditStmt = db.prepare(
    `INSERT INTO gods_eye_f27_immutable_audit_log
      (id, tenant_id, seq, event_type, actor_id, resource_id, details_json, prev_hash, entry_hash, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const listAuditAscStmt = db.prepare(
    `SELECT * FROM gods_eye_f27_immutable_audit_log
     WHERE tenant_id = ?
     ORDER BY seq ASC`,
  );

  return {
    repo,
    sha256Json,

    upsertProvider({
      id,
      tenantId,
      protocol,
      issuer,
      audience,
      clientId,
      certSha256,
      configJson,
      enabled = true,
      now,
    }) {
      upsertProviderStmt.run(
        id,
        tenantId,
        protocol,
        issuer,
        audience,
        clientId,
        certSha256,
        configJson,
        enabled ? 1 : 0,
        now,
        now,
      );
      return hydrateProvider(getProviderStmt.get(tenantId, id));
    },

    getProvider({ tenantId, id }) {
      return hydrateProvider(getProviderStmt.get(tenantId, id));
    },

    listProviders({ tenantId }) {
      return listProvidersStmt.all(tenantId).map(hydrateProvider);
    },

    countProviders({ tenantId }) {
      const row = countProvidersStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },

    replaceGroupTuples({ tenantId, groupId, tuples }) {
      db.exec('BEGIN IMMEDIATE');
      try {
        deleteGroupTuplesStmt.run(tenantId, groupId);
        for (const tuple of tuples) {
          insertTupleStmt.run(
            tuple.id,
            tenantId,
            groupId,
            tuple.groupName,
            tuple.memberId,
            tuple.objectType,
            tuple.objectId,
            tuple.relation,
            tuple.syncedAt,
          );
        }
        db.exec('COMMIT');
      } catch (err) {
        db.exec('ROLLBACK');
        throw err;
      }
      const rows = db
        .prepare(
          `SELECT * FROM gods_eye_f27_scim_rebac_tuples
           WHERE tenant_id = ? AND group_id = ?
           ORDER BY member_id ASC, object_type ASC, object_id ASC, relation ASC`,
        )
        .all(tenantId, groupId);
      return rows.map(hydrateTuple);
    },

    deleteGroupTuples({ tenantId, groupId }) {
      const res = deleteGroupTuplesStmt.run(tenantId, groupId);
      return Number(res?.changes || 0);
    },

    listTuples({ tenantId, memberId = null, groupId = null } = {}) {
      const clauses = ['tenant_id = ?'];
      const args = [tenantId];
      if (memberId) {
        clauses.push('member_id = ?');
        args.push(memberId);
      }
      if (groupId) {
        clauses.push('group_id = ?');
        args.push(groupId);
      }
      const rows = db
        .prepare(
          `SELECT * FROM gods_eye_f27_scim_rebac_tuples
           WHERE ${clauses.join(' AND ')}
           ORDER BY group_id ASC, member_id ASC, object_type ASC, object_id ASC, relation ASC`,
        )
        .all(...args);
      return rows.map(hydrateTuple);
    },

    countTuples({ tenantId }) {
      const row = countTuplesStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },

    getLatestAuditEntry({ tenantId }) {
      return getLatestAuditStmt.get(tenantId) || null;
    },

    insertAuditEntry({
      id,
      tenantId,
      seq,
      eventType,
      actorId,
      resourceId,
      detailsJson,
      prevHash,
      entryHash,
      createdAt,
    }) {
      insertAuditStmt.run(
        id,
        tenantId,
        seq,
        eventType,
        actorId,
        resourceId,
        detailsJson,
        prevHash,
        entryHash,
        createdAt,
      );
      return {
        id,
        tenantId,
        seq,
        eventType,
        actorId,
        resourceId,
        details: JSON.parse(detailsJson),
        prevHash,
        entryHash,
        createdAt,
      };
    },

    listAuditEntriesAsc({ tenantId }) {
      return listAuditAscStmt.all(tenantId).map(hydrateAuditRow);
    },

    hydrateAuditRow,
  };
}
