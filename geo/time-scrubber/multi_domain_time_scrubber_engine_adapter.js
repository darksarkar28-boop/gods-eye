import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F43_TABLE = 'gods_eye_multi_domain_timelines_f43';
export const F43_KEYFRAMES_TABLE = 'gods_eye_f43_spatiotemporal_keyframes';
export const F43_CONTRACT = 'internal.core.v1';
export const F43_EVENT_TYPE =
  'com.aether.r32.4d_multi_domain_time_scrubber_engine.v1';

/**
 * Creates the SQLite adapter for R32-F43 4D Multi-Domain Time-Scrubber Engine.
 * Strictly adheres to the shared repository contract.
 */
export function createF43Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F43_TABLE,
    featureId: 'R32-F43',
    eventType: F43_EVENT_TYPE,
  });

  return {
    table: F43_TABLE,
    keyframesTable: F43_KEYFRAMES_TABLE,
    contract: F43_CONTRACT,
    eventType: F43_EVENT_TYPE,
    repo,
    create: ({ tenantId, actorId, title, status, payload }) =>
      repo.create({ tenantId, actorId, title, status, payload }),
    getById: ({ tenantId, id }) => repo.getById({ tenantId, id }),
    list: ({ tenantId, status, limit, offset }) =>
      repo.list({ tenantId, status, limit, offset }),
    update: ({
      tenantId,
      id,
      actorId,
      expectedVersion,
      title,
      status,
      payload,
    }) =>
      repo.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title,
        status,
        payload,
      }),
    delete: ({ tenantId, id, actorId }) =>
      repo.delete({ tenantId, id, actorId }),
    getIdempotent: ({ tenantId, idempotencyKey }) =>
      repo.getIdempotent({ tenantId, idempotencyKey }),
    saveIdempotent: ({ tenantId, idempotencyKey, response }) =>
      repo.saveIdempotent({ tenantId, idempotencyKey, response }),

    insertKeyframe(row) {
      const checksum =
        row.checksum ||
        sha256Json({
          tenant_id: row.tenant_id,
          timeline_id: row.timeline_id,
          domain: row.domain,
          entity_id: row.entity_id,
          z_order_key: row.z_order_key,
          ts_ms: row.ts_ms,
          lat: row.lat,
          lon: row.lon,
          alt_m: row.alt_m,
        });

      const stmt = db.prepare(`
        INSERT INTO ${F43_KEYFRAMES_TABLE}
          (id, tenant_id, timeline_id, domain, entity_id, z_order_key, ts_ms, lat, lon, alt_m, checksum, indexed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      stmt.run(
        row.id,
        row.tenant_id,
        row.timeline_id,
        row.domain,
        row.entity_id,
        row.z_order_key,
        row.ts_ms,
        row.lat,
        row.lon,
        row.alt_m,
        checksum,
        row.indexed_at,
      );

      return { ...row, checksum };
    },

    listKeyframesInWindow({
      tenantId,
      timelineId,
      startMs,
      endMs,
      domain,
      limit = 500,
    }) {
      const conditions = ['tenant_id = ?', 'timeline_id = ?'];
      const params = [tenantId, timelineId];

      if (typeof startMs === 'number' && Number.isFinite(startMs)) {
        conditions.push('ts_ms >= ?');
        params.push(startMs);
      }
      if (typeof endMs === 'number' && Number.isFinite(endMs)) {
        conditions.push('ts_ms <= ?');
        params.push(endMs);
      }
      if (domain) {
        conditions.push('domain = ?');
        params.push(domain);
      }

      const safeLimit = Math.max(1, Math.min(Number(limit) || 500, 5000));
      params.push(safeLimit);

      const stmt = db.prepare(`
        SELECT id, tenant_id, timeline_id, domain, entity_id, z_order_key, ts_ms, lat, lon, alt_m, checksum, indexed_at
        FROM ${F43_KEYFRAMES_TABLE}
        WHERE ${conditions.join(' AND ')}
        ORDER BY ts_ms ASC, z_order_key ASC, id ASC
        LIMIT ?
      `);
      return stmt.all(...params);
    },

    deleteKeyframesByTimeline({ tenantId, timelineId }) {
      const stmt = db.prepare(`
        DELETE FROM ${F43_KEYFRAMES_TABLE}
        WHERE tenant_id = ? AND timeline_id = ?
      `);
      return stmt.run(tenantId, timelineId);
    },

    countKeyframesByTenant(tenantId) {
      const stmt = db.prepare(`
        SELECT COUNT(*) AS count,
               MIN(ts_ms) AS min_ts_ms,
               MAX(ts_ms) AS max_ts_ms
        FROM ${F43_KEYFRAMES_TABLE}
        WHERE tenant_id = ?
      `);
      return (
        stmt.get(tenantId) || { count: 0, min_ts_ms: null, max_ts_ms: null }
      );
    },
  };
}
