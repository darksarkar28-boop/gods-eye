import crypto from 'node:crypto';
import {
  buildCloudEvent,
  createCircuitBreaker,
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F17_TABLE = 'gods_eye_storage_partition_catalog_f17';
export const F17_CONTRACT = 'internal.core.v1';
export const F17_EVENT_TYPE =
  'com.aether.r32.postgres_object_store_partitioning_backup.v1';

const PARTITION_ROWS_TABLE = 'gods_eye_f17_partition_rows';
const BACKUP_SNAPSHOTS_TABLE = 'gods_eye_f17_backup_snapshots';
const FEATURE_ID = 'R32-F17';
const EVENT_SOURCE = '/gods-eye/r32-f17';

function hydratePartitionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    partitionKey: row.partition_key,
    timeBucket: row.time_bucket,
    payload: JSON.parse(row.payload_json),
    checksum: row.checksum,
    createdAt: row.created_at,
  };
}

function hydrateBackupSnapshot(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    catalogId: row.catalog_id,
    partitionCount: Number(row.partition_count),
    rowCount: Number(row.row_count),
    checksum: row.checksum,
    storageUri: row.storage_uri,
    status: row.status,
    createdAt: row.created_at,
  };
}

/**
 * Create the Layer 2 SQLite storage adapter for R32-F17
 * (Postgres/Object-Store Partitioning & Backup).
 *
 * @param {{
 *   db: import('node:sqlite').DatabaseSync,
 *   failureThreshold?: number,
 *   cooldownMs?: number,
 * }} config
 */
export function createF17Adapter({
  db,
  failureThreshold = 5,
  cooldownMs = 30_000,
} = {}) {
  if (!db) {
    throw new Error('createF17Adapter requires a SQLite db instance');
  }

  const repo = createSqliteRepository({
    db,
    tableName: F17_TABLE,
    featureId: FEATURE_ID,
    eventType: F17_EVENT_TYPE,
  });

  const breaker = createCircuitBreaker({
    failureThreshold,
    cooldownMs,
  });

  const insertPartitionRowStmt = db.prepare(
    `INSERT INTO ${PARTITION_ROWS_TABLE}
      (id, tenant_id, partition_key, time_bucket, payload_json, checksum, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  const selectPartitionRowByIdStmt = db.prepare(
    `SELECT * FROM ${PARTITION_ROWS_TABLE} WHERE id = ? AND tenant_id = ?`,
  );

  const queryPartitionRowsStmt = db.prepare(
    `SELECT * FROM ${PARTITION_ROWS_TABLE}
     WHERE tenant_id = ? AND partition_key = ? AND time_bucket = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
  );

  const listAllTenantRowsStmt = db.prepare(
    `SELECT * FROM ${PARTITION_ROWS_TABLE}
     WHERE tenant_id = ?
     ORDER BY partition_key ASC, time_bucket ASC, id ASC`,
  );

  const insertBackupSnapshotStmt = db.prepare(
    `INSERT INTO ${BACKUP_SNAPSHOTS_TABLE}
      (id, tenant_id, catalog_id, partition_count, row_count, checksum, storage_uri, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const getBackupSnapshotStmt = db.prepare(
    `SELECT * FROM ${BACKUP_SNAPSHOTS_TABLE}
     WHERE id = ? AND tenant_id = ?`,
  );

  const listBackupSnapshotsStmt = db.prepare(
    `SELECT * FROM ${BACKUP_SNAPSHOTS_TABLE}
     WHERE tenant_id = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT ?`,
  );

  const countBackupSnapshotsStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM ${BACKUP_SNAPSHOTS_TABLE}
     WHERE tenant_id = ?`,
  );

  return {
    table: F17_TABLE,
    contract: F17_CONTRACT,
    eventType: F17_EVENT_TYPE,
    repo,

    // Catalog CRUD + idempotency + usage + audit (delegated to sqliteClient repo)
    getIdempotent({ tenantId, idempotencyKey }) {
      return repo.getIdempotent({ tenantId, idempotencyKey });
    },

    saveIdempotent({ tenantId, idempotencyKey, response }) {
      return repo.saveIdempotent({ tenantId, idempotencyKey, response });
    },

    recordUsage({ tenantId, actorId, action, units, latencyMs, fallbackUsed }) {
      return repo.recordUsage({
        tenantId,
        actorId,
        action,
        units,
        latencyMs,
        fallbackUsed,
      });
    },

    getUsageSummary({ tenantId }) {
      return repo.getUsageSummary({ tenantId });
    },

    create({
      tenantId,
      id,
      title,
      status = 'active',
      payload,
      actorId,
      checksum,
    }) {
      return repo.create({
        tenantId,
        id,
        title,
        status,
        payload,
        actorId,
        checksum,
      });
    },

    getById({ tenantId, id }) {
      return repo.getById({ tenantId, id });
    },

    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      return repo.list({ tenantId, status, limit, offset });
    },

    update({
      tenantId,
      actorId,
      id,
      expectedVersion,
      title,
      status,
      payload,
      checksum,
    }) {
      return repo.update({
        tenantId,
        actorId,
        id,
        expectedVersion,
        title,
        status,
        payload,
        checksum,
      });
    },

    delete({ tenantId, id, actorId }) {
      return repo.delete({ tenantId, id, actorId });
    },

    listAuditEvents({ tenantId, entityId = null }) {
      return repo.listAuditEvents({ tenantId, entityId });
    },

    // Partitioned row persistence & indexed pruning
    insertPartitionRow({
      id = crypto.randomUUID(),
      tenantId,
      partitionKey,
      timeBucket,
      payload = {},
      checksum,
      createdAt = new Date().toISOString(),
    }) {
      const computedChecksum =
        checksum ||
        sha256Json({ id, tenantId, partitionKey, timeBucket, payload });
      insertPartitionRowStmt.run(
        id,
        tenantId,
        partitionKey,
        timeBucket,
        JSON.stringify(payload),
        computedChecksum,
        createdAt,
      );
      const row = selectPartitionRowByIdStmt.get(id, tenantId);
      return hydratePartitionRow(row);
    },

    queryPartitionRows({ tenantId, partitionKey, timeBucket, limit = 50 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
      const rows = queryPartitionRowsStmt.all(
        tenantId,
        partitionKey,
        timeBucket,
        safeLimit,
      );
      return rows.map(hydratePartitionRow);
    },

    listAllTenantRows({ tenantId }) {
      const rows = listAllTenantRowsStmt.all(tenantId);
      return rows.map(hydratePartitionRow);
    },

    // Backup snapshot persistence
    insertBackupSnapshot({
      id = crypto.randomUUID(),
      tenantId,
      catalogId,
      partitionCount = 0,
      rowCount = 0,
      checksum,
      storageUri,
      status = 'verified',
      createdAt = new Date().toISOString(),
    }) {
      insertBackupSnapshotStmt.run(
        id,
        tenantId,
        catalogId,
        Number(partitionCount),
        Number(rowCount),
        checksum,
        storageUri,
        status,
        createdAt,
      );
      const row = getBackupSnapshotStmt.get(id, tenantId);
      return hydrateBackupSnapshot(row);
    },

    getBackupSnapshot({ tenantId, snapshotId }) {
      const row = getBackupSnapshotStmt.get(snapshotId, tenantId);
      return hydrateBackupSnapshot(row);
    },

    listBackupSnapshots({ tenantId, limit = 50 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const rows = listBackupSnapshotsStmt.all(tenantId, safeLimit);
      const totalRow = countBackupSnapshotsStmt.get(tenantId);
      return {
        items: rows.map(hydrateBackupSnapshot),
        total: Number(totalRow?.cnt || 0),
        limit: safeLimit,
      };
    },

    // Sliding-window circuit breaker & CloudEvents helper
    executeWithBreaker(primaryFn, fallbackFn, nowMs = Date.now()) {
      return breaker.execute(primaryFn, fallbackFn, nowMs);
    },

    getCircuitState(nowMs = Date.now()) {
      return breaker.getState(nowMs);
    },

    resetCircuitBreaker() {
      breaker.reset();
    },

    buildEvent({ subject, tenantId, data }) {
      return buildCloudEvent({
        type: F17_EVENT_TYPE,
        source: EVENT_SOURCE,
        subject,
        tenantId,
        data,
      });
    },
  };
}
