import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F54_TABLE = 'gods_eye_crdt_war_rooms_f54';
export const F54_OPS_TABLE = 'gods_eye_f54_drawing_ops';
export const F54_CONTRACT = 'internal.core.v1';
export const F54_EVENT_TYPE =
  'com.aether.r32.collaborative_crdt_war_room_drawings.v1';

/**
 * SQLite persistence adapter for R32-F54 (Collaborative CRDT War-Room & Drawings).
 */
export function createF54Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F54_TABLE,
    featureId: 'R32-F54',
    eventType: F54_EVENT_TYPE,
  });

  const insertOpStmt = db.prepare(`
    INSERT INTO ${F54_OPS_TABLE} (
      id,
      tenant_id,
      room_id,
      client_id,
      lamport_clock,
      op_type,
      geometry_type,
      chunk_count,
      sync_latency_ms,
      checksum,
      synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listOpsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      room_id,
      client_id,
      lamport_clock,
      op_type,
      geometry_type,
      chunk_count,
      sync_latency_ms,
      checksum,
      synced_at
    FROM ${F54_OPS_TABLE}
    WHERE tenant_id = ? AND room_id = ?
    ORDER BY lamport_clock DESC, client_id DESC, synced_at DESC
    LIMIT ?
  `);

  const deleteOpsStmt = db.prepare(`
    DELETE FROM ${F54_OPS_TABLE}
    WHERE tenant_id = ? AND room_id = ?
  `);

  const countOpsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F54_OPS_TABLE}
    WHERE tenant_id = ?
  `);

  const maxClockStmt = db.prepare(`
    SELECT COALESCE(MAX(lamport_clock), 0) AS max_clock
    FROM ${F54_OPS_TABLE}
    WHERE tenant_id = ? AND room_id = ?
  `);

  return {
    table: F54_TABLE,
    opsTable: F54_OPS_TABLE,
    contract: F54_CONTRACT,
    eventType: F54_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteOpsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    getMaxLamportClock(tenantId, roomId) {
      const row = maxClockStmt.get(tenantId, roomId);
      return Number(row?.max_clock || 0);
    },
    insertOp({
      tenantId,
      roomId,
      clientId,
      lamportClock,
      opType,
      geometryType,
      chunkCount,
      syncLatencyMs,
      syncedAt,
    }) {
      const id = `f54_op_${crypto.randomUUID().slice(0, 12)}`;
      const ts = syncedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        roomId,
        clientId,
        lamportClock,
        opType,
        geometryType,
        chunkCount,
        syncLatencyMs,
        syncedAt: ts,
      });
      insertOpStmt.run(
        id,
        tenantId,
        roomId,
        clientId,
        lamportClock,
        opType,
        geometryType,
        chunkCount,
        syncLatencyMs,
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        roomId,
        clientId,
        lamportClock,
        opType,
        geometryType,
        chunkCount,
        syncLatencyMs,
        checksum,
        syncedAt: ts,
      };
    },
    listOps(tenantId, roomId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listOpsStmt.all(tenantId, roomId, safeLimit).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        roomId: r.room_id,
        clientId: r.client_id,
        lamportClock: r.lamport_clock,
        opType: r.op_type,
        geometryType: r.geometry_type,
        chunkCount: r.chunk_count,
        syncLatencyMs: r.sync_latency_ms,
        checksum: r.checksum,
        syncedAt: r.synced_at,
      }));
    },
    countOps(tenantId) {
      const row = countOpsStmt.get(tenantId);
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
