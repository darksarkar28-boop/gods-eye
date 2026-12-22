import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F65_TABLE = 'gods_eye_community_feeders_f65';
export const F65_INGESTS_TABLE = 'gods_eye_f65_feeder_ingests';
export const F65_CONTRACT = 'internal.core.v1';
export const F65_EVENT_TYPE =
  'com.aether.r32.crowd_sourced_community_adsb_ais_feeders.v1';

/**
 * SQLite persistence adapter for R32-F65 (Crowd-Sourced Community ADS-B/AIS Feeders).
 */
export function createF65Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F65_TABLE,
    featureId: 'R32-F65',
    eventType: F65_EVENT_TYPE,
  });

  const insertIngestStmt = db.prepare(`
    INSERT INTO ${F65_INGESTS_TABLE} (
      id,
      tenant_id,
      feeder_id,
      feed_protocol,
      ip_hash,
      messages_count,
      cross_validated,
      trust_score,
      spoof_flagged,
      pro_tier_credit,
      checksum,
      ingested_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listIngestsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      feeder_id,
      feed_protocol,
      ip_hash,
      messages_count,
      cross_validated,
      trust_score,
      spoof_flagged,
      pro_tier_credit,
      checksum,
      ingested_at
    FROM ${F65_INGESTS_TABLE}
    WHERE tenant_id = ? AND feeder_id = ?
    ORDER BY ingested_at DESC
    LIMIT ?
  `);

  const deleteIngestsStmt = db.prepare(`
    DELETE FROM ${F65_INGESTS_TABLE}
    WHERE tenant_id = ? AND feeder_id = ?
  `);

  const countIngestsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F65_INGESTS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F65_TABLE,
    ingestsTable: F65_INGESTS_TABLE,
    contract: F65_CONTRACT,
    eventType: F65_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteIngestsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertIngest({
      tenantId,
      feederId,
      feedProtocol,
      ipHash,
      messagesCount,
      crossValidated,
      trustScore,
      spoofFlagged,
      proTierCredit,
      ingestedAt,
    }) {
      const id = `f65_ing_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || '');
      const safeFeederId = String(feederId || '');
      const safeProtocol = String(feedProtocol || 'adsb');
      const safeIpHash = String(ipHash || '');
      const safeMessagesCount = Math.max(
        0,
        Math.round(Number(messagesCount ?? 0)),
      );
      const safeCrossValidated = Boolean(crossValidated);
      const safeTrustScore = Number(trustScore ?? 0);
      const safeSpoofFlagged = Boolean(spoofFlagged);
      const safeProTierCredit = Boolean(proTierCredit);
      const ts = String(ingestedAt || new Date().toISOString());

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        feederId: safeFeederId,
        feedProtocol: safeProtocol,
        ipHash: safeIpHash,
        messagesCount: safeMessagesCount,
        crossValidated: safeCrossValidated,
        trustScore: safeTrustScore,
        spoofFlagged: safeSpoofFlagged,
        proTierCredit: safeProTierCredit,
        ingestedAt: ts,
      });

      insertIngestStmt.run(
        id,
        safeTenantId,
        safeFeederId,
        safeProtocol,
        safeIpHash,
        safeMessagesCount,
        safeCrossValidated ? 1 : 0,
        safeTrustScore,
        safeSpoofFlagged ? 1 : 0,
        safeProTierCredit ? 1 : 0,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        feederId: safeFeederId,
        feedProtocol: safeProtocol,
        ipHash: safeIpHash,
        messagesCount: safeMessagesCount,
        crossValidated: safeCrossValidated,
        trustScore: safeTrustScore,
        spoofFlagged: safeSpoofFlagged,
        proTierCredit: safeProTierCredit,
        checksum,
        ingestedAt: ts,
      };
    },
    listIngests(tenantId, feederId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listIngestsStmt
        .all(String(tenantId || ''), String(feederId || ''), safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          feederId: row.feeder_id,
          feedProtocol: row.feed_protocol,
          ipHash: row.ip_hash,
          messagesCount: row.messages_count,
          crossValidated: Boolean(row.cross_validated),
          trustScore: row.trust_score,
          spoofFlagged: Boolean(row.spoof_flagged),
          proTierCredit: Boolean(row.pro_tier_credit),
          checksum: row.checksum,
          ingestedAt: row.ingested_at,
        }));
    },
    countIngests(tenantId) {
      const row = countIngestsStmt.get(String(tenantId || ''));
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
