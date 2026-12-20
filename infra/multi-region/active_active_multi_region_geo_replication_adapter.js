import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F36_TABLE = 'gods_eye_regional_shard_directory_f36';
export const F36_CONTRACT = 'internal.core.v1';
export const F36_EVENT_TYPE =
  'com.aether.r32.active_active_multi_region_geo_replication.v1';

const REPL_TABLE = 'gods_eye_f36_replication_events';

/**
 * Layer 1 SQLite persistence adapter for R32-F36
 * (Active-Active Multi-Region Geo-Replication).
 */
export function createF36Adapter(db) {
  if (!db) throw new Error('createF36Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F36_TABLE,
    featureId: 'R32-F36',
    eventType: F36_EVENT_TYPE,
  });

  const insertReplStmt = db.prepare(`
    INSERT INTO ${REPL_TABLE} (
      id, tenant_id, shard_id, source_region, target_region, home_region,
      lag_ms, ttfb_ms, vector_clock_json, dns_record, status, checksum, replicated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listReplStmt = db.prepare(`
    SELECT id, tenant_id, shard_id, source_region, target_region, home_region,
           lag_ms, ttfb_ms, vector_clock_json, dns_record, status, checksum, replicated_at
    FROM ${REPL_TABLE}
    WHERE tenant_id = ? AND shard_id = ?
    ORDER BY replicated_at DESC
    LIMIT ?
  `);

  const deleteReplStmt = db.prepare(`
    DELETE FROM ${REPL_TABLE} WHERE tenant_id = ? AND shard_id = ?
  `);

  const countReplStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${REPL_TABLE} WHERE tenant_id = ?
  `);

  function mapReplRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      shardId: row.shard_id,
      sourceRegion: row.source_region,
      targetRegion: row.target_region,
      homeRegion: row.home_region,
      lagMs: Number(row.lag_ms),
      ttfbMs: Number(row.ttfb_ms),
      vectorClock: JSON.parse(row.vector_clock_json || '{}'),
      dnsRecord: row.dns_record,
      status: row.status,
      checksum: row.checksum,
      replicatedAt: row.replicated_at,
    };
  }

  return {
    repo,

    insertReplicationEvent(tenantId, event) {
      const id = `repl_${crypto.randomBytes(8).toString('hex')}`;
      const replicatedAt = new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        shardId: event.shardId,
        sourceRegion: event.sourceRegion,
        targetRegion: event.targetRegion,
        homeRegion: event.homeRegion,
        vectorClock: event.vectorClock || {},
        replicatedAt,
      });
      insertReplStmt.run(
        id,
        tenantId,
        event.shardId,
        event.sourceRegion,
        event.targetRegion,
        event.homeRegion,
        Number(event.lagMs || 0),
        Number(event.ttfbMs || 0),
        JSON.stringify(event.vectorClock || {}),
        event.dnsRecord || '',
        event.status || 'replicated',
        checksum,
        replicatedAt,
      );
      return {
        id,
        tenantId,
        shardId: event.shardId,
        sourceRegion: event.sourceRegion,
        targetRegion: event.targetRegion,
        homeRegion: event.homeRegion,
        lagMs: Number(event.lagMs || 0),
        ttfbMs: Number(event.ttfbMs || 0),
        vectorClock: event.vectorClock || {},
        dnsRecord: event.dnsRecord || '',
        status: event.status || 'replicated',
        checksum,
        replicatedAt,
      };
    },

    listReplicationEvents(tenantId, shardId, limit = 50) {
      return listReplStmt.all(tenantId, shardId, limit).map(mapReplRow);
    },

    deleteReplicationEventsForShard(tenantId, shardId) {
      deleteReplStmt.run(tenantId, shardId);
    },

    countReplicationEvents(tenantId) {
      return Number(countReplStmt.get(tenantId)?.cnt ?? 0);
    },

    digestPayload(value) {
      return sha256Json(value);
    },
  };
}
