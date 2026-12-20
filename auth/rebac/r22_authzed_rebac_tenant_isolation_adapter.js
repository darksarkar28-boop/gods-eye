/**
 * Feature R32-F09: R22 Authzed ReBAC & Tenant Isolation — SQLite Persistence & Outbox Adapter.
 * Contract: OWN-19 (contracts.auth.rebac.grpc.v1)
 */

import crypto from 'node:crypto';
import {
  buildCloudEvent,
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';
import {
  EVENT_TYPE,
  FEATURE_ID,
  OUTBOX_TABLE_NAME,
  TABLE_NAME,
  TUPLES_TABLE_NAME,
} from './r22_authzed_rebac_tenant_isolation_schema.js';

function ensureRebacTuplesTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${TUPLES_TABLE_NAME} (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      subject_type TEXT NOT NULL,
      subject_id TEXT NOT NULL,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (tenant_id, resource_type, resource_id, relation, subject_type, subject_id)
    );
    CREATE INDEX IF NOT EXISTS idx_rebac_tuples_f09_tenant_resource
      ON ${TUPLES_TABLE_NAME} (tenant_id, resource_type, resource_id);
  `);
}

function ensureOutboxTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${OUTBOX_TABLE_NAME} (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      feature_id TEXT NOT NULL,
      aggregate_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      delivered_at TEXT
    );
  `);
}

function introspectOutboxSchema(db) {
  const columns = new Set(
    db
      .prepare(`PRAGMA table_info(${OUTBOX_TABLE_NAME})`)
      .all()
      .map((col) => col.name),
  );
  return {
    columns,
    entityCol: columns.has('aggregate_id')
      ? 'aggregate_id'
      : columns.has('entity_id')
        ? 'entity_id'
        : null,
    payloadCol: columns.has('payload_json')
      ? 'payload_json'
      : columns.has('envelope_json')
        ? 'envelope_json'
        : 'payload_json',
    deliveredCol: columns.has('delivered_at')
      ? 'delivered_at'
      : columns.has('processed_at')
        ? 'processed_at'
        : columns.has('published_at')
          ? 'published_at'
          : null,
    hasDeliveredAt: columns.has('delivered_at'),
    hasProcessedAt: columns.has('processed_at'),
    attemptsCol: columns.has('attempts')
      ? 'attempts'
      : columns.has('retry_count')
        ? 'retry_count'
        : null,
    hasStatus: columns.has('status'),
    hasFeatureId: columns.has('feature_id'),
    hasChecksum: columns.has('checksum'),
    hasEventHash: columns.has('event_hash'),
  };
}

function hydrateTuple(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    relation: row.relation,
    subjectType: row.subject_type,
    subjectId: row.subject_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}

/**
 * Create the SQLite-backed adapter for Feature R32-F09, wrapping the shared
 * SQLite repository, managing persisted ReBAC tuples (`gods_eye_rebac_tuples_f09`),
 * and handling transactional outbox writes and atomic replay (`gods_eye_transactional_outbox`).
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF09Adapter({ db }) {
  if (!db) {
    throw new Error('createF09Adapter requires a live SQLite db instance');
  }

  ensureRebacTuplesTable(db);
  ensureOutboxTable(db);
  const outboxMeta = introspectOutboxSchema(db);

  const repo = createSqliteRepository({
    db,
    tableName: TABLE_NAME,
    featureId: FEATURE_ID,
    eventType: EVENT_TYPE,
  });

  /**
   * Persist a ReBAC relationship tuple into `gods_eye_rebac_tuples_f09`.
   * Duplicate tuples for the same tenant/resource/relation/subject are ignored idempotently,
   * returning the persisted tuple row.
   * @param {{ tenantId: string, resourceType: string, resourceId: string, relation: string, subjectType: string, subjectId: string, actorId?: string }} params
   */
  function writeTuple({
    tenantId,
    resourceType,
    resourceId,
    relation,
    subjectType,
    subjectId,
    actorId = 'system',
  }) {
    const existing = db
      .prepare(
        `SELECT id, tenant_id, resource_type, resource_id, relation, subject_type, subject_id, created_by, created_at
         FROM ${TUPLES_TABLE_NAME}
         WHERE tenant_id = ?
           AND resource_type = ?
           AND resource_id = ?
           AND relation = ?
           AND subject_type = ?
           AND subject_id = ?
         LIMIT 1`,
      )
      .get(
        tenantId,
        resourceType,
        resourceId,
        relation,
        subjectType,
        subjectId,
      );

    if (existing) {
      return hydrateTuple(existing);
    }

    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const createdBy =
      typeof actorId === 'string' && actorId.trim() ? actorId.trim() : 'system';

    db.prepare(
      `INSERT OR IGNORE INTO ${TUPLES_TABLE_NAME}
        (id, tenant_id, resource_type, resource_id, relation, subject_type, subject_id, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      tenantId,
      resourceType,
      resourceId,
      relation,
      subjectType,
      subjectId,
      createdBy,
      createdAt,
    );

    const persisted = db
      .prepare(
        `SELECT id, tenant_id, resource_type, resource_id, relation, subject_type, subject_id, created_by, created_at
         FROM ${TUPLES_TABLE_NAME}
         WHERE tenant_id = ?
           AND resource_type = ?
           AND resource_id = ?
           AND relation = ?
           AND subject_type = ?
           AND subject_id = ?
         LIMIT 1`,
      )
      .get(
        tenantId,
        resourceType,
        resourceId,
        relation,
        subjectType,
        subjectId,
      );

    return hydrateTuple(persisted);
  }

  /**
   * Delete a persisted ReBAC relationship tuple from `gods_eye_rebac_tuples_f09`
   * scoped strictly to `tenantId`.
   * @param {{ tenantId: string, resourceType: string, resourceId: string, relation: string, subjectType: string, subjectId: string }} params
   */
  function deleteTuple({
    tenantId,
    resourceType,
    resourceId,
    relation,
    subjectType,
    subjectId,
  }) {
    const res = db
      .prepare(
        `DELETE FROM ${TUPLES_TABLE_NAME}
         WHERE tenant_id = ?
           AND resource_type = ?
           AND resource_id = ?
           AND relation = ?
           AND subject_type = ?
           AND subject_id = ?`,
      )
      .run(
        tenantId,
        resourceType,
        resourceId,
        relation,
        subjectType,
        subjectId,
      );
    const deletedCount = Number(res?.changes || 0);
    return {
      deleted: deletedCount > 0,
      deletedCount,
      tenantId,
      resourceType,
      resourceId,
      relation,
      subjectType,
      subjectId,
    };
  }

  /**
   * List persisted ReBAC tuples from `gods_eye_rebac_tuples_f09` scoped strictly to `tenantId`,
   * optionally filtered by `resourceType` and/or `resourceId`.
   * @param {{ tenantId: string, resourceType?: string | null, resourceId?: string | null }} params
   */
  function listTuples({ tenantId, resourceType = null, resourceId = null }) {
    const clauses = ['tenant_id = ?'];
    const args = [tenantId];

    if (resourceType) {
      clauses.push('resource_type = ?');
      args.push(resourceType);
    }
    if (resourceId) {
      clauses.push('resource_id = ?');
      args.push(resourceId);
    }

    const rows = db
      .prepare(
        `SELECT id, tenant_id, resource_type, resource_id, relation, subject_type, subject_id, created_by, created_at
         FROM ${TUPLES_TABLE_NAME}
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(...args);

    return rows.map(hydrateTuple);
  }

  /**
   * Write a CloudEvents 1.0 envelope into `gods_eye_transactional_outbox` for reliable delivery.
   * @param {{ tenantId: string, entityId: string, action: string, data: Record<string, unknown>, eventType?: string }} params
   */
  function enqueueOutbox({
    tenantId,
    entityId,
    action,
    data,
    eventType = EVENT_TYPE,
  }) {
    const envelope = buildCloudEvent({
      type: eventType,
      source: `/gods-eye/${FEATURE_ID.toLowerCase()}`,
      subject: `${entityId}:${action}`,
      tenantId,
      data,
    });
    const payloadStr = JSON.stringify(envelope);
    const checksum = sha256Json(envelope);

    const cols = ['id', 'tenant_id'];
    const vals = [envelope.id, tenantId];

    if (outboxMeta.hasFeatureId) {
      cols.push('feature_id');
      vals.push(FEATURE_ID);
    }
    if (outboxMeta.entityCol) {
      cols.push(outboxMeta.entityCol);
      vals.push(entityId);
    }
    if (outboxMeta.columns.has('event_type')) {
      cols.push('event_type');
      vals.push(eventType);
    }
    cols.push(outboxMeta.payloadCol);
    vals.push(payloadStr);

    if (outboxMeta.hasChecksum) {
      cols.push('checksum');
      vals.push(checksum);
    }
    if (outboxMeta.hasEventHash) {
      cols.push('event_hash');
      vals.push(checksum);
    }
    if (outboxMeta.hasStatus) {
      cols.push('status');
      vals.push('pending');
    }
    if (outboxMeta.attemptsCol) {
      cols.push(outboxMeta.attemptsCol);
      vals.push(0);
    }
    if (outboxMeta.columns.has('created_at')) {
      cols.push('created_at');
      vals.push(envelope.time);
    }

    const placeholders = cols.map(() => '?').join(', ');
    db.prepare(
      `INSERT INTO ${OUTBOX_TABLE_NAME} (${cols.join(', ')}) VALUES (${placeholders})`,
    ).run(...vals);

    return {
      id: envelope.id,
      tenantId,
      featureId: FEATURE_ID,
      entityId,
      eventType,
      status: 'pending',
      attempts: 0,
      checksum,
      envelope,
      createdAt: envelope.time,
      deliveredAt: null,
    };
  }

  /**
   * List transactional outbox entries scoped to `tenantId` and feature R32-F09.
   * @param {{ tenantId: string, status?: string | null, limit?: number }} params
   */
  function listOutbox({ tenantId, status = null, limit = 50 }) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const clauses = ['tenant_id = ?'];
    const args = [tenantId];

    if (outboxMeta.hasFeatureId) {
      clauses.push('feature_id = ?');
      args.push(FEATURE_ID);
    }
    if (status && outboxMeta.hasStatus) {
      clauses.push('status = ?');
      args.push(status);
    }

    const rows = db
      .prepare(
        `SELECT * FROM ${OUTBOX_TABLE_NAME}
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at ASC, rowid ASC
         LIMIT ?`,
      )
      .all(...args, safeLimit);

    return rows.map((row) => {
      const deliveredAt = outboxMeta.deliveredCol
        ? row[outboxMeta.deliveredCol]
        : null;
      return {
        id: row.id,
        tenantId: row.tenant_id,
        featureId: row.feature_id || FEATURE_ID,
        entityId: outboxMeta.entityCol ? row[outboxMeta.entityCol] : null,
        eventType: row.event_type || EVENT_TYPE,
        status: outboxMeta.hasStatus ? row.status : 'pending',
        attempts: outboxMeta.attemptsCol
          ? Number(row[outboxMeta.attemptsCol] || 0)
          : 0,
        envelope: JSON.parse(row[outboxMeta.payloadCol]),
        createdAt: row.created_at,
        deliveredAt,
        processedAt: deliveredAt,
      };
    });
  }

  /**
   * Atomically replay pending outbox events for a tenant, transitioning `pending` -> `delivered`,
   * incrementing `attempts`, setting `delivered_at`, and returning `{ replayedCount, deliveredIds }`.
   * @param {{ tenantId: string, limit?: number, dispatcher?: (entry: object) => (Promise<void> | void) }} params
   */
  async function replayOutbox({ tenantId, limit = 50, dispatcher = null }) {
    const pending = listOutbox({
      tenantId,
      status: outboxMeta.hasStatus ? 'pending' : null,
      limit,
    });

    const dispatched = [];
    const failed = [];

    for (const item of pending) {
      try {
        if (typeof dispatcher === 'function') {
          await dispatcher(item);
        }
        dispatched.push(item);
      } catch (err) {
        failed.push({
          id: item.id,
          error: err?.message || 'outbox_dispatch_failed',
        });
      }
    }

    const replayed = [];
    const deliveredIds = [];

    if (dispatched.length > 0 || failed.length > 0) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of dispatched) {
          const now = new Date().toISOString();
          const sets = [];
          const args = [];
          if (outboxMeta.hasStatus) {
            sets.push('status = ?');
            args.push('delivered');
          }
          if (outboxMeta.attemptsCol) {
            sets.push(
              `${outboxMeta.attemptsCol} = ${outboxMeta.attemptsCol} + 1`,
            );
          }
          if (outboxMeta.hasDeliveredAt) {
            sets.push('delivered_at = ?');
            args.push(now);
          }
          if (outboxMeta.hasProcessedAt) {
            sets.push('processed_at = ?');
            args.push(now);
          }
          if (
            !outboxMeta.hasDeliveredAt &&
            !outboxMeta.hasProcessedAt &&
            outboxMeta.deliveredCol
          ) {
            sets.push(`${outboxMeta.deliveredCol} = ?`);
            args.push(now);
          }

          if (sets.length > 0) {
            const whereClause = outboxMeta.hasStatus
              ? 'WHERE id = ? AND tenant_id = ? AND status = ?'
              : 'WHERE id = ? AND tenant_id = ?';
            const whereArgs = outboxMeta.hasStatus
              ? [item.id, tenantId, 'pending']
              : [item.id, tenantId];
            const updateRes = db
              .prepare(
                `UPDATE ${OUTBOX_TABLE_NAME}
                 SET ${sets.join(', ')}
                 ${whereClause}`,
              )
              .run(...args, ...whereArgs);
            if (Number(updateRes?.changes || 0) === 0) {
              continue;
            }
          }

          deliveredIds.push(item.id);
          replayed.push({
            ...item,
            status: 'delivered',
            attempts: item.attempts + 1,
            deliveredAt: now,
            processedAt: now,
          });
        }

        for (const failure of failed) {
          if (outboxMeta.attemptsCol) {
            db.prepare(
              `UPDATE ${OUTBOX_TABLE_NAME}
               SET ${outboxMeta.attemptsCol} = ${outboxMeta.attemptsCol} + 1
               WHERE id = ? AND tenant_id = ?`,
            ).run(failure.id, tenantId);
          }
        }

        db.exec('COMMIT');
      } catch (txErr) {
        db.exec('ROLLBACK');
        throw txErr;
      }
    }

    const remaining = outboxMeta.hasStatus
      ? listOutbox({ tenantId, status: 'pending', limit: 200 }).length
      : 0;

    return {
      replayedCount: deliveredIds.length,
      deliveredIds,
      failedCount: failed.length,
      remainingPending: remaining,
      replayed,
      failed,
    };
  }

  /**
   * Return aggregate counts of transactional outbox rows for a tenant.
   * @param {{ tenantId: string }} params
   */
  function getOutboxSummary({ tenantId }) {
    const clauses = ['tenant_id = ?'];
    const args = [tenantId];
    if (outboxMeta.hasFeatureId) {
      clauses.push('feature_id = ?');
      args.push(FEATURE_ID);
    }
    const whereSql = clauses.join(' AND ');
    if (outboxMeta.hasStatus) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
                  COALESCE(SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered,
                  COALESCE(SUM(CASE WHEN status IN ('delivered', 'published') THEN 1 ELSE 0 END), 0) AS published
           FROM ${OUTBOX_TABLE_NAME}
           WHERE ${whereSql}`,
        )
        .get(...args);
      return {
        total: Number(row?.total || 0),
        pending: Number(row?.pending || 0),
        delivered: Number(row?.delivered || 0),
        published: Number(row?.published || 0),
      };
    }
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total FROM ${OUTBOX_TABLE_NAME} WHERE ${whereSql}`,
      )
      .get(...args);
    return {
      total: Number(row?.total || 0),
      pending: Number(row?.total || 0),
      delivered: 0,
      published: 0,
    };
  }

  return {
    db,
    repo,
    featureId: FEATURE_ID,
    tableName: TABLE_NAME,
    tuplesTableName: TUPLES_TABLE_NAME,
    outboxTableName: OUTBOX_TABLE_NAME,
    eventType: EVENT_TYPE,
    getIdempotent(params) {
      return repo.getIdempotent(params);
    },
    saveIdempotent(params) {
      return repo.saveIdempotent(params);
    },
    recordUsage(params) {
      return repo.recordUsage(params);
    },
    getUsageSummary(params) {
      return repo.getUsageSummary(params);
    },
    create(params) {
      const id = params.id || crypto.randomUUID();
      const result = repo.create({ ...params, id });
      const outbox = enqueueOutbox({
        tenantId: params.tenantId,
        entityId: id,
        action: 'created',
        data: {
          id,
          title: result.record.title,
          status: result.record.status,
          version: result.record.version,
          checksum: result.record.checksum,
        },
      });
      return { ...result, outbox };
    },
    getById(params) {
      return repo.getById(params);
    },
    list(params) {
      return repo.list(params);
    },
    update(params) {
      const result = repo.update(params);
      const outbox = enqueueOutbox({
        tenantId: params.tenantId,
        entityId: params.id,
        action: 'updated',
        data: {
          id: params.id,
          title: result.record.title,
          status: result.record.status,
          version: result.record.version,
          checksum: result.record.checksum,
        },
      });
      return { ...result, outbox };
    },
    delete(params) {
      const result = repo.delete(params);
      const outbox = enqueueOutbox({
        tenantId: params.tenantId,
        entityId: params.id,
        action: 'deleted',
        data: {
          id: params.id,
          deletedBy: params.actorId,
        },
      });
      return { ...result, outbox };
    },
    listAuditEvents(params) {
      return repo.listAuditEvents(params);
    },
    writeTuple,
    deleteTuple,
    listTuples,
    enqueueOutbox,
    listOutbox,
    replayOutbox,
    getOutboxSummary,
  };
}
