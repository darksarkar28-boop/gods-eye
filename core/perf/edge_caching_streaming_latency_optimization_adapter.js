import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F21_TABLE = 'gods_eye_perf_benchmark_runs_f21';
export const F21_CONTRACT = 'internal.core.v1';
export const F21_EVENT_TYPE =
  'com.aether.r32.edge_caching_streaming_latency_optimization.v1';

const CACHE_TABLE = 'gods_eye_f21_edge_cache_entries';

/**
 * Layer 1 SQLite persistence adapter for R32-F21 (Edge Caching, Streaming & Latency Optimization).
 */
export function createF21Adapter(db, { maxEntriesPerTenant = 256 } = {}) {
  if (!db) throw new Error('createF21Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F21_TABLE,
    featureId: 'R32-F21',
    eventType: F21_EVENT_TYPE,
  });

  const getCacheStmt = db.prepare(`
    SELECT id, tenant_id, cache_key, value_json, checksum, ttl_ms, expires_at_ms, hit_count, last_accessed_ms, created_at
    FROM ${CACHE_TABLE}
    WHERE tenant_id = ? AND cache_key = ?
  `);

  const upsertCacheStmt = db.prepare(`
    INSERT INTO ${CACHE_TABLE} (
      id, tenant_id, cache_key, value_json, checksum, ttl_ms, expires_at_ms, hit_count, last_accessed_ms, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    ON CONFLICT (tenant_id, cache_key) DO UPDATE SET
      value_json = excluded.value_json,
      checksum = excluded.checksum,
      ttl_ms = excluded.ttl_ms,
      expires_at_ms = excluded.expires_at_ms,
      last_accessed_ms = excluded.last_accessed_ms
  `);

  const touchHitStmt = db.prepare(`
    UPDATE ${CACHE_TABLE}
    SET hit_count = hit_count + 1, last_accessed_ms = ?
    WHERE tenant_id = ? AND cache_key = ?
  `);

  const deleteCacheStmt = db.prepare(`
    DELETE FROM ${CACHE_TABLE}
    WHERE tenant_id = ? AND cache_key = ?
  `);

  const countCacheStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${CACHE_TABLE} WHERE tenant_id = ?
  `);

  const evictOldestStmt = db.prepare(`
    DELETE FROM ${CACHE_TABLE}
    WHERE tenant_id = ? AND cache_key IN (
      SELECT cache_key FROM ${CACHE_TABLE}
      WHERE tenant_id = ?
      ORDER BY last_accessed_ms ASC
      LIMIT ?
    )
  `);

  const listCacheStmt = db.prepare(`
    SELECT id, tenant_id, cache_key, value_json, checksum, ttl_ms, expires_at_ms, hit_count, last_accessed_ms, created_at
    FROM ${CACHE_TABLE}
    WHERE tenant_id = ?
    ORDER BY last_accessed_ms DESC
    LIMIT ?
  `);

  function mapCacheRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      cacheKey: row.cache_key,
      value: JSON.parse(row.value_json),
      checksum: row.checksum,
      ttlMs: row.ttl_ms,
      expiresAtMs: row.expires_at_ms,
      hitCount: row.hit_count,
      lastAccessedMs: row.last_accessed_ms,
      createdAt: row.created_at,
    };
  }

  return {
    create: (args) => repo.create(args),
    getById: (args) => repo.getById(args),
    list: (args) => repo.list(args),
    update: (args) => repo.update(args),
    delete: (args) => repo.delete(args),
    getIdempotent: (args) => repo.getIdempotent(args),
    saveIdempotent: (args) => repo.saveIdempotent(args),

    getCacheEntry(tenantId, cacheKey, nowMs = Date.now()) {
      const row = getCacheStmt.get(tenantId, cacheKey);
      if (!row) return null;
      if (row.expires_at_ms <= nowMs) {
        deleteCacheStmt.run(tenantId, cacheKey);
        return null;
      }
      touchHitStmt.run(nowMs, tenantId, cacheKey);
      return mapCacheRow({
        ...row,
        hit_count: row.hit_count + 1,
        last_accessed_ms: nowMs,
      });
    },

    setCacheEntry({
      tenantId,
      cacheKey,
      value,
      ttlMs = 30_000,
      nowMs = Date.now(),
    }) {
      const id = `cache_${crypto.randomBytes(6).toString('hex')}`;
      const checksum = sha256Json(value);
      const expiresAtMs = nowMs + Math.max(100, Number(ttlMs) || 30_000);
      const createdAt = new Date(nowMs).toISOString();
      upsertCacheStmt.run(
        id,
        tenantId,
        cacheKey,
        JSON.stringify(value),
        checksum,
        ttlMs,
        expiresAtMs,
        nowMs,
        createdAt,
      );
      const countRow = countCacheStmt.get(tenantId);
      if (countRow && countRow.cnt > maxEntriesPerTenant) {
        evictOldestStmt.run(
          tenantId,
          tenantId,
          countRow.cnt - maxEntriesPerTenant,
        );
      }
      return {
        id,
        tenantId,
        cacheKey,
        value,
        checksum,
        ttlMs,
        expiresAtMs,
        hitCount: 0,
        lastAccessedMs: nowMs,
        createdAt,
      };
    },

    invalidateCacheKey(tenantId, cacheKey) {
      const res = deleteCacheStmt.run(tenantId, cacheKey);
      return (res.changes || 0) > 0;
    },

    listCacheEntries(tenantId, { limit = 50 } = {}) {
      const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
      return listCacheStmt.all(tenantId, safeLimit).map(mapCacheRow);
    },
  };
}
