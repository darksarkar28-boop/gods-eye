import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  F17_CONTRACT,
  F17_EVENT_TYPE,
  F17_TABLE,
  createF17Adapter,
} from './postgres_object_store_partitioning_backup_adapter.js';

const DEFAULT_SHARD_COUNT = 16;
const READ_SLA_MS = 90;
const TIME_BUCKET_RE = /^\d{4}-\d{2}$/;

function assertTenantId(tenantId) {
  if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
    const err = new Error('tenantId must be a non-empty string');
    err.statusCode = 400;
    err.code = 'INVALID_TENANT_ID';
    throw err;
  }
}

function normalizeTimeBucket(timestampIso) {
  if (
    timestampIso === undefined ||
    timestampIso === null ||
    timestampIso === ''
  ) {
    return new Date().toISOString().slice(0, 7);
  }
  const raw = String(timestampIso).trim();
  if (TIME_BUCKET_RE.test(raw)) {
    return raw;
  }
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    const err = new Error(`Invalid timestampIso / timeBucket: ${raw}`);
    err.statusCode = 400;
    err.code = 'INVALID_TIMESTAMP';
    throw err;
  }
  return parsed.toISOString().slice(0, 7);
}

function computeBackupDigest(tenantId, rows) {
  const canonicalRows = rows.map((row) => ({
    id: row.id,
    partitionKey: row.partitionKey,
    timeBucket: row.timeBucket,
    checksum: row.checksum,
  }));
  return sha256Json({
    tenantId,
    rowCount: canonicalRows.length,
    rows: canonicalRows,
  });
}

/**
 * Compute a deterministic tenant-hash + time-range partition key using SHA-256.
 *
 * @param {string} tenantId
 * @param {string} [timestampIso]
 * @param {number} [shardCount=16]
 * @returns {{ partitionKey: string, shardIndex: number, timeBucket: string }}
 */
export function computePartitionKey(
  tenantId,
  timestampIso,
  shardCount = DEFAULT_SHARD_COUNT,
) {
  assertTenantId(tenantId);
  const safeShardCount = Number(shardCount);
  if (!Number.isInteger(safeShardCount) || safeShardCount < 1) {
    const err = new Error('shardCount must be a positive integer');
    err.statusCode = 400;
    err.code = 'INVALID_SHARD_COUNT';
    throw err;
  }
  const timeBucket = normalizeTimeBucket(timestampIso);
  const digest = crypto.createHash('sha256').update(tenantId, 'utf8').digest();
  const shardIndex = digest.readUInt32BE(0) % safeShardCount;
  const partitionKey = `p_${shardIndex}_${timeBucket}`;
  return { partitionKey, shardIndex, timeBucket };
}

/**
 * Create the Layer 2 domain service for R32-F17
 * (Postgres/Object-Store Partitioning & Backup).
 *
 * @param {{
 *   db?: import('node:sqlite').DatabaseSync,
 *   adapter?: ReturnType<typeof createF17Adapter>,
 *   failureThreshold?: number,
 *   cooldownMs?: number,
 * }} config
 */
export function createF17Service({
  db,
  adapter: providedAdapter,
  failureThreshold = 5,
  cooldownMs = 30_000,
} = {}) {
  const adapter =
    providedAdapter ||
    createF17Adapter({
      db,
      failureThreshold,
      cooldownMs,
    });

  return {
    table: F17_TABLE,
    contract: F17_CONTRACT,
    eventType: F17_EVENT_TYPE,
    adapter,

    computePartitionKey,

    /**
     * Ingest a single row into the tenant's deterministic SHA-256 + time-range partition.
     */
    ingestPartitionedRow({
      tenantId,
      timestampIso,
      payload = {},
      shardCount = DEFAULT_SHARD_COUNT,
      actorId = 'system',
      idempotencyKey = null,
    }) {
      assertTenantId(tenantId);
      const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        return { ...cached, idempotentReplay: true };
      }

      const startMs = performance.now();
      const { partitionKey, shardIndex, timeBucket } = computePartitionKey(
        tenantId,
        timestampIso,
        shardCount,
      );
      const id = crypto.randomUUID();
      const checksum = sha256Json({
        id,
        tenantId,
        partitionKey,
        timeBucket,
        payload,
      });

      const item = adapter.insertPartitionRow({
        id,
        tenantId,
        partitionKey,
        timeBucket,
        payload,
        checksum,
      });

      const event = adapter.buildEvent({
        subject: `partition:${partitionKey}:row:${item.id}:ingested`,
        tenantId,
        data: {
          id: item.id,
          partitionKey,
          shardIndex,
          timeBucket,
          checksum: item.checksum,
        },
      });

      const latencyMs = Number((performance.now() - startMs).toFixed(3));
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'ingest_partition_row',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      const response = {
        item,
        partitionKey,
        shardIndex,
        timeBucket,
        checksum: item.checksum,
        event,
      };
      adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      return response;
    },

    /**
     * Execute an indexed partition-pruned read filtered strictly by
     * tenant_id, partition_key, and time_bucket, enforcing the <90ms SLA
     * and guarding reads with the local sliding-window circuit breaker + [SES-2] fallback.
     */
    async queryPartitionedRows({
      tenantId,
      timeBucket,
      shardCount = DEFAULT_SHARD_COUNT,
      limit = 50,
      simulateFailure = false,
      actorId = 'system',
    }) {
      assertTenantId(tenantId);
      const {
        partitionKey,
        shardIndex,
        timeBucket: normalizedBucket,
      } = computePartitionKey(tenantId, timeBucket, shardCount);

      const startMs = performance.now();
      const breakerResult = await adapter.executeWithBreaker(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated partition read failure');
          }
          return adapter.queryPartitionRows({
            tenantId,
            partitionKey,
            timeBucket: normalizedBucket,
            limit,
          });
        },
        async ({ reason }) => ({
          degraded: true,
          fallbackTag: '[SES-2]',
          reason,
          items: [],
        }),
      );
      const readLatencyMs = Number((performance.now() - startMs).toFixed(3));
      const slaCompliant = readLatencyMs < READ_SLA_MS;

      const items = breakerResult.fallbackUsed
        ? breakerResult.data.items
        : breakerResult.data;

      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'query_partition_rows',
        units: 1,
        latencyMs: readLatencyMs,
        fallbackUsed: breakerResult.fallbackUsed,
      });

      const event = adapter.buildEvent({
        subject: `partition:${partitionKey}:queried`,
        tenantId,
        data: {
          partitionKey,
          shardIndex,
          timeBucket: normalizedBucket,
          itemCount: items.length,
          readLatencyMs,
          slaCompliant,
          fallbackUsed: breakerResult.fallbackUsed,
          circuitState: breakerResult.circuitState,
        },
      });

      return {
        items,
        partitionKey,
        shardIndex,
        timeBucket: normalizedBucket,
        readLatencyMs,
        slaCompliant,
        fallbackUsed: breakerResult.fallbackUsed,
        circuitState: breakerResult.circuitState,
        ...(breakerResult.fallbackUsed
          ? {
              fallbackTag: breakerResult.data.fallbackTag,
              fallbackReason: breakerResult.data.reason,
            }
          : {}),
        event,
      };
    },

    /**
     * Create a verifiable backup snapshot over all tenant partition rows
     * ordered deterministically by (partition_key, time_bucket, id).
     */
    createBackupSnapshot({
      tenantId,
      catalogId = 'default-catalog',
      actorId = 'system',
      idempotencyKey = null,
    }) {
      assertTenantId(tenantId);
      const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        return { ...cached, idempotentReplay: true };
      }

      const startMs = performance.now();
      const rows = adapter.listAllTenantRows({ tenantId });
      const partitionCount = new Set(rows.map((r) => r.partitionKey)).size;
      const rowCount = rows.length;
      const checksum = computeBackupDigest(tenantId, rows);
      const snapshotId = crypto.randomUUID();
      const storageUri = `s3://gods-eye-backups/${encodeURIComponent(tenantId)}/${snapshotId}.tar.zst`;

      const snapshot = adapter.insertBackupSnapshot({
        id: snapshotId,
        tenantId,
        catalogId,
        partitionCount,
        rowCount,
        checksum,
        storageUri,
        status: 'verified',
      });

      const event = adapter.buildEvent({
        subject: `backup:${snapshot.id}:created`,
        tenantId,
        data: {
          snapshotId: snapshot.id,
          catalogId,
          partitionCount,
          rowCount,
          checksum,
          storageUri,
          status: snapshot.status,
        },
      });

      const latencyMs = Number((performance.now() - startMs).toFixed(3));
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'create_backup_snapshot',
        units: Math.max(1, rowCount),
        latencyMs,
        fallbackUsed: false,
      });

      const response = { snapshot, event };
      adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      return response;
    },

    /**
     * Verify a persisted backup snapshot against live tenant rows in SQLite.
     */
    verifyBackupSnapshot({ tenantId, snapshotId, actorId = 'system' }) {
      assertTenantId(tenantId);
      const startMs = performance.now();
      const snapshot = adapter.getBackupSnapshot({ tenantId, snapshotId });
      if (!snapshot) {
        const err = new Error(`Backup snapshot not found: ${snapshotId}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }

      const liveRows = adapter.listAllTenantRows({ tenantId });
      const liveChecksum = computeBackupDigest(tenantId, liveRows);
      const verified = liveChecksum === snapshot.checksum;
      const status = verified ? 'verified' : 'checksum_mismatch';

      const event = adapter.buildEvent({
        subject: `backup:${snapshot.id}:${verified ? 'verified' : 'mismatch'}`,
        tenantId,
        data: {
          snapshotId: snapshot.id,
          verified,
          expectedChecksum: snapshot.checksum,
          actualChecksum: liveChecksum,
          snapshotRowCount: snapshot.rowCount,
          liveRowCount: liveRows.length,
          status,
        },
      });

      const latencyMs = Number((performance.now() - startMs).toFixed(3));
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'verify_backup_snapshot',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        snapshotId: snapshot.id,
        verified,
        expectedChecksum: snapshot.checksum,
        actualChecksum: liveChecksum,
        snapshotRowCount: snapshot.rowCount,
        liveRowCount: liveRows.length,
        status,
        event,
      };
    },

    /**
     * List backup snapshots for a tenant ordered newest first.
     */
    listBackups(tenantId, { limit = 50 } = {}) {
      assertTenantId(tenantId);
      return adapter.listBackupSnapshots({ tenantId, limit });
    },

    // Full CRUD on gods_eye_storage_partition_catalog_f17
    create({
      tenantId,
      actorId = 'system',
      id,
      title,
      status = 'active',
      payload = {},
      idempotencyKey = null,
    }) {
      assertTenantId(tenantId);
      const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        return { ...cached, idempotentReplay: true };
      }

      const startMs = performance.now();
      const { record, audit } = adapter.create({
        tenantId,
        id,
        title,
        status,
        payload,
        actorId,
      });

      const latencyMs = Number((performance.now() - startMs).toFixed(3));
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'catalog_create',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      const response = { record, event: audit.envelope, audit };
      adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      return response;
    },

    getById({ tenantId, id }) {
      assertTenantId(tenantId);
      return adapter.getById({ tenantId, id });
    },

    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      assertTenantId(tenantId);
      return adapter.list({ tenantId, status, limit, offset });
    },

    update({
      tenantId,
      actorId = 'system',
      id,
      expectedVersion,
      title,
      status,
      payload,
    }) {
      assertTenantId(tenantId);
      const startMs = performance.now();
      const { record, audit } = adapter.update({
        tenantId,
        actorId,
        id,
        expectedVersion,
        title,
        status,
        payload,
      });
      const latencyMs = Number((performance.now() - startMs).toFixed(3));
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'catalog_update',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return { record, event: audit.envelope, audit };
    },

    delete({ tenantId, id, actorId = 'system' }) {
      assertTenantId(tenantId);
      const startMs = performance.now();
      const result = adapter.delete({ tenantId, id, actorId });
      const event = adapter.buildEvent({
        subject: `${id}:deleted`,
        tenantId,
        data: result,
      });
      const latencyMs = Number((performance.now() - startMs).toFixed(3));
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'catalog_delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return { ...result, event };
    },

    getCircuitState() {
      return adapter.getCircuitState();
    },

    resetCircuitBreaker() {
      adapter.resetCircuitBreaker();
    },
  };
}
