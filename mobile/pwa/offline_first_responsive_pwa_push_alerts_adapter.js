import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F34_TABLE = 'gods_eye_mobile_sync_cursors_f34';
export const F34_CONTRACT = 'internal.core.v1';
export const F34_EVENT_TYPE =
  'com.aether.r32.offline_first_responsive_pwa_push_alerts.v1';

const MUTATIONS_TABLE = 'gods_eye_f34_offline_mutations';
const PUSH_SUBSCRIPTIONS_TABLE = 'gods_eye_f34_push_subscriptions';

/**
 * Hydrate an offline mutation row from SQLite.
 * @param {Record<string, any> | undefined} row
 */
function hydrateMutation(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    deviceId: row.device_id,
    cursorSeq: Number(row.cursor_seq),
    entityType: row.entity_type,
    entityId: row.entity_id,
    op: row.op,
    payload: JSON.parse(row.payload_json || '{}'),
    checksum: row.checksum,
    appliedAt: row.applied_at,
  };
}

/**
 * Hydrate a push subscription row from SQLite (raw auth secret is never stored).
 * @param {Record<string, any> | undefined} row
 */
function hydrateSubscription(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    deviceId: row.device_id,
    endpoint: row.endpoint,
    p256dhKey: row.p256dh_key,
    authSecretSha256: row.auth_secret_sha256,
    active: Boolean(row.active),
    createdAt: row.created_at,
  };
}

/**
 * Create the Layer 1 SQLite adapter for R32-F34.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF34Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F34_TABLE,
    featureId: 'R32-F34',
    eventType: F34_EVENT_TYPE,
  });

  const getMutationByCursorStmt = db.prepare(
    `SELECT * FROM ${MUTATIONS_TABLE}
     WHERE tenant_id = ? AND device_id = ? AND cursor_seq = ?`,
  );

  const getLatestCursorStmt = db.prepare(
    `SELECT COALESCE(MAX(cursor_seq), 0) AS max_cursor
     FROM ${MUTATIONS_TABLE}
     WHERE tenant_id = ? AND device_id = ?`,
  );

  const insertMutationStmt = db.prepare(
    `INSERT OR IGNORE INTO ${MUTATIONS_TABLE}
      (id, tenant_id, device_id, cursor_seq, entity_type, entity_id, op, payload_json, checksum, applied_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const countMutationsStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM ${MUTATIONS_TABLE} WHERE tenant_id = ?`,
  );

  const upsertSubscriptionStmt = db.prepare(
    `INSERT INTO ${PUSH_SUBSCRIPTIONS_TABLE}
      (id, tenant_id, device_id, endpoint, p256dh_key, auth_secret_sha256, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, device_id) DO UPDATE SET
       endpoint = excluded.endpoint,
       p256dh_key = excluded.p256dh_key,
       auth_secret_sha256 = excluded.auth_secret_sha256,
       active = excluded.active,
       created_at = excluded.created_at`,
  );

  const getSubscriptionStmt = db.prepare(
    `SELECT * FROM ${PUSH_SUBSCRIPTIONS_TABLE}
     WHERE tenant_id = ? AND device_id = ?`,
  );

  const countSubscriptionsStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM ${PUSH_SUBSCRIPTIONS_TABLE}
     WHERE tenant_id = ? AND active = 1`,
  );

  return {
    repo,
    sha256Json,

    list(params) {
      return repo.list(params);
    },

    getById(params) {
      return repo.getById(params);
    },

    create(params) {
      return repo.create(params);
    },

    update(params) {
      return repo.update(params);
    },

    delete(params) {
      return repo.delete(params);
    },

    getIdempotent(params) {
      return repo.getIdempotent(params);
    },

    saveIdempotent(params) {
      return repo.saveIdempotent(params);
    },

    getMutationByCursor({ tenantId, deviceId, cursorSeq }) {
      const row = getMutationByCursorStmt.get(tenantId, deviceId, cursorSeq);
      return hydrateMutation(row);
    },

    getLatestCursorSeq({ tenantId, deviceId }) {
      const row = getLatestCursorStmt.get(tenantId, deviceId);
      return Number(row?.max_cursor || 0);
    },

    insertOfflineMutation({
      id = crypto.randomUUID(),
      tenantId,
      deviceId,
      cursorSeq,
      entityType,
      entityId,
      op,
      payload = {},
      checksum,
      appliedAt = new Date().toISOString(),
    }) {
      const computedChecksum =
        checksum ||
        sha256Json({
          tenantId,
          deviceId,
          cursorSeq,
          entityType,
          entityId,
          op,
          payload,
        });
      const res = insertMutationStmt.run(
        id,
        tenantId,
        deviceId,
        cursorSeq,
        entityType,
        entityId,
        op,
        JSON.stringify(payload),
        computedChecksum,
        appliedAt,
      );
      const record = hydrateMutation(
        getMutationByCursorStmt.get(tenantId, deviceId, cursorSeq),
      );
      return {
        inserted: res.changes > 0,
        record,
      };
    },

    countOfflineMutations({ tenantId }) {
      const row = countMutationsStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },

    upsertPushSubscription({
      id = crypto.randomUUID(),
      tenantId,
      deviceId,
      endpoint,
      p256dhKey,
      authSecretSha256,
      active = 1,
      createdAt = new Date().toISOString(),
    }) {
      upsertSubscriptionStmt.run(
        id,
        tenantId,
        deviceId,
        endpoint,
        p256dhKey,
        authSecretSha256,
        active ? 1 : 0,
        createdAt,
      );
      return hydrateSubscription(getSubscriptionStmt.get(tenantId, deviceId));
    },

    getPushSubscription({ tenantId, deviceId }) {
      const row = getSubscriptionStmt.get(tenantId, deviceId);
      return hydrateSubscription(row);
    },

    countPushSubscriptions({ tenantId }) {
      const row = countSubscriptionsStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },
  };
}
