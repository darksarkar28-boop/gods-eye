import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F26_TABLE = 'gods_eye_comms_delivery_log_f26';
export const F26_CONTRACT = 'contracts.download.rpc.v1';
export const F26_EVENT_TYPE =
  'com.aether.r32.r25_branded_email_edge_inbound_reply_pipe.v1';

const DKIM_TABLE = 'gods_eye_f26_dkim_domains';
const REPLIES_TABLE = 'gods_eye_f26_inbound_replies';

/**
 * Layer 1 SQLite persistence adapter for R32-F26 (R25 Branded Email Edge & Inbound Reply Pipe).
 */
export function createF26Adapter(db) {
  if (!db) throw new Error('createF26Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F26_TABLE,
    featureId: 'R32-F26',
    eventType: F26_EVENT_TYPE,
  });

  const upsertDkimStmt = db.prepare(`
    INSERT INTO ${DKIM_TABLE} (
      id, tenant_id, domain, selector, mta_sts_mode, mta_sts_max_age, signing_key_fingerprint, dkim_policy_json, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (tenant_id, domain) DO UPDATE SET
      selector = excluded.selector,
      mta_sts_mode = excluded.mta_sts_mode,
      mta_sts_max_age = excluded.mta_sts_max_age,
      signing_key_fingerprint = excluded.signing_key_fingerprint,
      dkim_policy_json = excluded.dkim_policy_json,
      updated_at = excluded.updated_at
  `);

  const getDkimStmt = db.prepare(`
    SELECT id, tenant_id, domain, selector, mta_sts_mode, mta_sts_max_age, signing_key_fingerprint, dkim_policy_json, created_at, updated_at
    FROM ${DKIM_TABLE}
    WHERE tenant_id = ? AND domain = ?
  `);

  const listDkimStmt = db.prepare(`
    SELECT id, tenant_id, domain, selector, mta_sts_mode, mta_sts_max_age, signing_key_fingerprint, dkim_policy_json, created_at, updated_at
    FROM ${DKIM_TABLE}
    WHERE tenant_id = ?
    ORDER BY updated_at DESC
    LIMIT ?
  `);

  const insertReplyStmt = db.prepare(`
    INSERT INTO ${REPLIES_TABLE} (
      id, tenant_id, thread_id, message_id, in_reply_to, sender_email, recipient_email, subject, body_text, dkim_verified, mta_sts_enforced, checksum, received_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listRepliesByThreadStmt = db.prepare(`
    SELECT id, tenant_id, thread_id, message_id, in_reply_to, sender_email, recipient_email, subject, body_text, dkim_verified, mta_sts_enforced, checksum, received_at
    FROM ${REPLIES_TABLE}
    WHERE tenant_id = ? AND thread_id = ?
    ORDER BY received_at ASC
    LIMIT ?
  `);

  const listRepliesTenantStmt = db.prepare(`
    SELECT id, tenant_id, thread_id, message_id, in_reply_to, sender_email, recipient_email, subject, body_text, dkim_verified, mta_sts_enforced, checksum, received_at
    FROM ${REPLIES_TABLE}
    WHERE tenant_id = ?
    ORDER BY received_at DESC
    LIMIT ?
  `);

  const deleteRepliesByThreadStmt = db.prepare(`
    DELETE FROM ${REPLIES_TABLE} WHERE tenant_id = ? AND thread_id = ?
  `);

  const countDkimStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${DKIM_TABLE} WHERE tenant_id = ?
  `);

  const countRepliesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${REPLIES_TABLE} WHERE tenant_id = ?
  `);

  function mapDkimRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      domain: row.domain,
      selector: row.selector,
      mtaStsMode: row.mta_sts_mode,
      mtaStsMaxAge: Number(row.mta_sts_max_age),
      signingKeyFingerprint: row.signing_key_fingerprint,
      dkimPolicy: JSON.parse(row.dkim_policy_json || '{}'),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function mapReplyRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      threadId: row.thread_id,
      messageId: row.message_id,
      inReplyTo: row.in_reply_to || null,
      senderEmail: row.sender_email,
      recipientEmail: row.recipient_email,
      subject: row.subject,
      bodyText: row.body_text,
      dkimVerified: Boolean(row.dkim_verified),
      mtaStsEnforced: Boolean(row.mta_sts_enforced),
      checksum: row.checksum,
      receivedAt: row.received_at,
    };
  }

  return {
    repo,

    upsertDkimDomain(
      tenantId,
      {
        domain,
        selector,
        mtaStsMode,
        mtaStsMaxAge,
        signingKeyFingerprint,
        dkimPolicy,
      },
    ) {
      const now = new Date().toISOString();
      const id = `dkim_${crypto.randomBytes(6).toString('hex')}`;
      upsertDkimStmt.run(
        id,
        tenantId,
        domain,
        selector,
        mtaStsMode,
        mtaStsMaxAge,
        signingKeyFingerprint,
        JSON.stringify(dkimPolicy || {}),
        now,
        now,
      );
      return mapDkimRow(getDkimStmt.get(tenantId, domain));
    },

    getDkimDomain(tenantId, domain) {
      return mapDkimRow(getDkimStmt.get(tenantId, domain));
    },

    listDkimDomains(tenantId, limit = 50) {
      return listDkimStmt.all(tenantId, limit).map(mapDkimRow);
    },

    insertInboundReply(tenantId, reply) {
      const now = new Date().toISOString();
      const id = `reply_${crypto.randomBytes(8).toString('hex')}`;
      const checksum = sha256Json({
        tenantId,
        threadId: reply.threadId,
        messageId: reply.messageId,
        senderEmail: reply.senderEmail,
        subject: reply.subject,
        bodyText: reply.bodyText,
      });
      insertReplyStmt.run(
        id,
        tenantId,
        reply.threadId,
        reply.messageId,
        reply.inReplyTo || null,
        reply.senderEmail,
        reply.recipientEmail,
        reply.subject,
        reply.bodyText,
        reply.dkimVerified ? 1 : 0,
        reply.mtaStsEnforced ? 1 : 0,
        checksum,
        now,
      );
      return {
        id,
        tenantId,
        threadId: reply.threadId,
        messageId: reply.messageId,
        inReplyTo: reply.inReplyTo || null,
        senderEmail: reply.senderEmail,
        recipientEmail: reply.recipientEmail,
        subject: reply.subject,
        bodyText: reply.bodyText,
        dkimVerified: Boolean(reply.dkimVerified),
        mtaStsEnforced: Boolean(reply.mtaStsEnforced),
        checksum,
        receivedAt: now,
      };
    },

    listInboundReplies(tenantId, { threadId, limit = 50 } = {}) {
      if (threadId) {
        return listRepliesByThreadStmt
          .all(tenantId, threadId, limit)
          .map(mapReplyRow);
      }
      return listRepliesTenantStmt.all(tenantId, limit).map(mapReplyRow);
    },

    deleteRepliesForThread(tenantId, threadId) {
      deleteRepliesByThreadStmt.run(tenantId, threadId);
    },

    counts(tenantId) {
      return {
        dkimDomainCount: Number(countDkimStmt.get(tenantId)?.cnt ?? 0),
        inboundReplyCount: Number(countRepliesStmt.get(tenantId)?.cnt ?? 0),
      };
    },
  };
}
