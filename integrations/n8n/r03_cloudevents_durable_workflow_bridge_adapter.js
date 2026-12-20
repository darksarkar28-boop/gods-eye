import crypto from 'node:crypto';
import { createSqliteRepository } from '../../core/db/sqliteClient.js';

export const F13_TABLE = 'gods_eye_cloudevents_outbox_f13';
export const F13_RUNS_TABLE = 'gods_eye_f13_workflow_runs';
export const F13_CONTRACT = 'contracts.workflow.cloudevents.v1';
export const F13_EVENT_TYPE =
  'com.aether.r32.r03_cloudevents_durable_workflow_bridge.v1';

function createHttpError(statusCode, code, message, details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.status = statusCode;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function requireTenantId(tenantId) {
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    throw createHttpError(
      400,
      'INVALID_TENANT_ID',
      'A non-empty tenantId is required',
    );
  }
  return tenantId.trim();
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')}}`;
}

function sha256Json(value) {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(value), 'utf8')
    .digest('hex');
}

function hydrateOutboxRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    title: row.title,
    status: row.status,
    idempotencyKey: row.idempotency_key ?? null,
    payload:
      typeof row.payload_json === 'string'
        ? JSON.parse(row.payload_json)
        : row.payload,
    checksum: row.checksum ?? '',
    auditChecksum: row.audit_checksum ?? null,
    version: Number(row.version ?? 1),
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateWorkflowRunRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    bridgeId: row.bridge_id,
    eventId: row.event_id,
    eventType: row.event_type,
    workflowName: row.workflow_name,
    idempotencyKey: row.idempotency_key,
    dag: JSON.parse(row.dag_json),
    envelope: JSON.parse(row.envelope_json),
    signatureHex: row.signature_hex,
    status: row.status,
    attemptCount: Number(row.attempt_count ?? 0),
    nextRetryAt: row.next_retry_at ?? null,
    lastError: row.last_error ?? null,
    result: row.result_json ? JSON.parse(row.result_json) : null,
    enqueueLatencyMs: Number(row.enqueue_latency_ms ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function createDirectPrimaryRepository(db) {
  return {
    create({
      tenantId,
      id = crypto.randomUUID(),
      title,
      status = 'active',
      idempotencyKey = null,
      payload = {},
      actorId = 'system',
      checksum,
    }) {
      const scopedTenantId = requireTenantId(tenantId);
      const now = new Date().toISOString();
      const computedChecksum =
        checksum ||
        sha256Json({ id, tenantId: scopedTenantId, title, status, payload });
      db.prepare(
        `INSERT INTO ${F13_TABLE}
          (id, tenant_id, title, status, idempotency_key, payload_json, checksum, audit_checksum, version, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        scopedTenantId,
        title,
        status,
        idempotencyKey,
        JSON.stringify(payload),
        computedChecksum,
        computedChecksum,
        actorId,
        actorId,
        now,
        now,
      );
      const row = db
        .prepare(`SELECT * FROM ${F13_TABLE} WHERE id = ? AND tenant_id = ?`)
        .get(id, scopedTenantId);
      return hydrateOutboxRow(row);
    },

    getById({ tenantId, id }) {
      const scopedTenantId = requireTenantId(tenantId);
      const row = db
        .prepare(`SELECT * FROM ${F13_TABLE} WHERE id = ? AND tenant_id = ?`)
        .get(id, scopedTenantId);
      return hydrateOutboxRow(row);
    },

    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const scopedTenantId = requireTenantId(tenantId);
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const safeOffset = Math.max(Number(offset) || 0, 0);
      const where = status
        ? 'WHERE tenant_id = ? AND status = ?'
        : 'WHERE tenant_id = ?';
      const args = status ? [scopedTenantId, status] : [scopedTenantId];
      const rows = db
        .prepare(
          `SELECT * FROM ${F13_TABLE} ${where}
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...args, safeLimit, safeOffset);
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${F13_TABLE} ${where}`)
        .get(...args);
      return {
        items: rows.map(hydrateOutboxRow),
        total: Number(totalRow?.cnt || 0),
        limit: safeLimit,
        offset: safeOffset,
      };
    },

    update({
      tenantId,
      id,
      expectedVersion,
      title,
      status,
      payload,
      actorId = 'system',
      checksum,
    }) {
      const scopedTenantId = requireTenantId(tenantId);
      const existing = this.getById({ tenantId: scopedTenantId, id });
      if (!existing) {
        throw createHttpError(
          404,
          'NOT_FOUND',
          `Bridge record not found: ${id}`,
        );
      }
      if (
        expectedVersion !== undefined &&
        Number(expectedVersion) !== existing.version
      ) {
        throw createHttpError(
          409,
          'VERSION_CONFLICT',
          `Optimistic lock conflict: expected version ${expectedVersion}, current is ${existing.version}`,
        );
      }
      const nextTitle = title !== undefined ? title : existing.title;
      const nextStatus = status !== undefined ? status : existing.status;
      const nextPayload = payload !== undefined ? payload : existing.payload;
      const nextVersion = existing.version + 1;
      const now = new Date().toISOString();
      const computedChecksum =
        checksum ||
        sha256Json({
          id,
          tenantId: scopedTenantId,
          title: nextTitle,
          status: nextStatus,
          version: nextVersion,
          payload: nextPayload,
        });
      const res = db
        .prepare(
          `UPDATE ${F13_TABLE}
           SET title = ?, status = ?, version = ?, payload_json = ?, checksum = ?, audit_checksum = ?, updated_by = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND version = ?`,
        )
        .run(
          nextTitle,
          nextStatus,
          nextVersion,
          JSON.stringify(nextPayload),
          computedChecksum,
          computedChecksum,
          actorId,
          now,
          id,
          scopedTenantId,
          existing.version,
        );
      if (res.changes === 0) {
        throw createHttpError(
          409,
          'VERSION_CONFLICT',
          'Concurrent modification detected',
        );
      }
      return this.getById({ tenantId: scopedTenantId, id });
    },

    remove({ tenantId, id, actorId = 'system' }) {
      const scopedTenantId = requireTenantId(tenantId);
      const existing = this.getById({ tenantId: scopedTenantId, id });
      if (!existing) {
        throw createHttpError(
          404,
          'NOT_FOUND',
          `Bridge record not found: ${id}`,
        );
      }
      db.prepare(`DELETE FROM ${F13_TABLE} WHERE id = ? AND tenant_id = ?`).run(
        id,
        scopedTenantId,
      );
      return { deleted: true, id, deletedBy: actorId };
    },
  };
}

function resolvePrimaryRepository(db) {
  let repo = null;
  try {
    repo = createSqliteRepository(db, F13_TABLE);
  } catch {
    try {
      repo = createSqliteRepository({
        db,
        tableName: F13_TABLE,
        featureId: 'R32-F13',
        eventType: F13_EVENT_TYPE,
      });
    } catch {
      repo = null;
    }
  }
  if (repo && typeof repo.create === 'function') {
    return repo;
  }
  return createDirectPrimaryRepository(db);
}

/**
 * Create the SQLite persistence adapter for R32-F13
 * (R03 CloudEvents & Durable Workflow Bridge).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF13Adapter(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw createHttpError(
      500,
      'INVALID_DATABASE',
      'createF13Adapter requires an active SQLite database instance',
    );
  }

  const primaryRepo = resolvePrimaryRepository(db);

  function normalizeRecord(result) {
    if (!result) return null;
    if (result.record && typeof result.record === 'object') {
      return result.record;
    }
    return result;
  }

  return {
    tableName: F13_TABLE,
    runsTableName: F13_RUNS_TABLE,
    contract: F13_CONTRACT,
    eventType: F13_EVENT_TYPE,

    create(params) {
      const tenantId = requireTenantId(params?.tenantId);
      const created = primaryRepo.create({
        ...params,
        tenantId,
        actorId: params?.actorId || 'system',
        status: params?.status || 'active',
        payload: params?.payload ?? {},
      });
      return normalizeRecord(created);
    },

    getById(tenantIdOrParams, maybeId) {
      const tenantId =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? requireTenantId(tenantIdOrParams.tenantId)
          : requireTenantId(tenantIdOrParams);
      const id =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? tenantIdOrParams.id
          : maybeId;
      return primaryRepo.getById({ tenantId, id });
    },

    list(tenantIdOrParams, options = {}) {
      const params =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? {
              ...tenantIdOrParams,
              tenantId: requireTenantId(tenantIdOrParams.tenantId),
            }
          : {
              ...options,
              tenantId: requireTenantId(tenantIdOrParams),
            };
      return primaryRepo.list(params);
    },

    update(params) {
      const tenantId = requireTenantId(params?.tenantId);
      const updated = primaryRepo.update({
        ...params,
        tenantId,
        actorId: params?.actorId || 'system',
      });
      return normalizeRecord(updated);
    },

    remove(tenantIdOrParams, maybeId, maybeActorId = 'system') {
      const params =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? {
              ...tenantIdOrParams,
              tenantId: requireTenantId(tenantIdOrParams.tenantId),
              actorId: tenantIdOrParams.actorId || 'system',
            }
          : {
              tenantId: requireTenantId(tenantIdOrParams),
              id: maybeId,
              actorId: maybeActorId,
            };
      if (typeof primaryRepo.remove === 'function') {
        return primaryRepo.remove(params);
      }
      return primaryRepo.delete(params);
    },

    findRunByIdempotencyKey(tenantId, idempotencyKey) {
      const scopedTenantId = requireTenantId(tenantId);
      if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim()) {
        return null;
      }
      const row = db
        .prepare(
          `SELECT * FROM ${F13_RUNS_TABLE}
           WHERE tenant_id = ? AND idempotency_key = ?`,
        )
        .get(scopedTenantId, idempotencyKey.trim());
      return hydrateWorkflowRunRow(row);
    },

    getRunById(tenantId, id) {
      const scopedTenantId = requireTenantId(tenantId);
      const row = db
        .prepare(
          `SELECT * FROM ${F13_RUNS_TABLE}
           WHERE id = ? AND tenant_id = ?`,
        )
        .get(id, scopedTenantId);
      return hydrateWorkflowRunRow(row);
    },

    insertWorkflowRun({
      id = crypto.randomUUID(),
      tenantId,
      bridgeId,
      eventId,
      eventType = F13_EVENT_TYPE,
      workflowName,
      idempotencyKey,
      dag,
      envelope,
      signatureHex,
      status = 'pending',
      attemptCount = 0,
      nextRetryAt = null,
      lastError = null,
      result = null,
      enqueueLatencyMs = 0,
      createdAt = new Date().toISOString(),
      updatedAt = createdAt,
    }) {
      const scopedTenantId = requireTenantId(tenantId);
      const existing = this.findRunByIdempotencyKey(
        scopedTenantId,
        idempotencyKey,
      );
      if (existing) {
        return { run: existing, idempotentHit: true };
      }

      const stmt = db.prepare(
        `INSERT INTO ${F13_RUNS_TABLE}
          (id, tenant_id, bridge_id, event_id, event_type, workflow_name, idempotency_key,
           dag_json, envelope_json, signature_hex, status, attempt_count, next_retry_at,
           last_error, result_json, enqueue_latency_ms, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      try {
        stmt.run(
          id,
          scopedTenantId,
          bridgeId,
          eventId,
          eventType,
          workflowName,
          idempotencyKey,
          JSON.stringify(dag),
          JSON.stringify(envelope),
          signatureHex,
          status,
          attemptCount,
          nextRetryAt,
          lastError,
          result ? JSON.stringify(result) : null,
          Number(enqueueLatencyMs.toFixed(3)),
          createdAt,
          updatedAt,
        );
      } catch (err) {
        if (String(err?.message || '').includes('UNIQUE')) {
          const raceExisting = this.findRunByIdempotencyKey(
            scopedTenantId,
            idempotencyKey,
          );
          if (raceExisting) {
            return { run: raceExisting, idempotentHit: true };
          }
        }
        throw err;
      }

      return {
        run: this.getRunById(scopedTenantId, id),
        idempotentHit: false,
      };
    },

    listWorkflowRuns(tenantId, { status = null, limit = 50, offset = 0 } = {}) {
      const scopedTenantId = requireTenantId(tenantId);
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const safeOffset = Math.max(Number(offset) || 0, 0);
      const where = status
        ? 'WHERE tenant_id = ? AND status = ?'
        : 'WHERE tenant_id = ?';
      const args = status ? [scopedTenantId, status] : [scopedTenantId];
      const rows = db
        .prepare(
          `SELECT * FROM ${F13_RUNS_TABLE} ${where}
           ORDER BY created_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...args, safeLimit, safeOffset);
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${F13_RUNS_TABLE} ${where}`)
        .get(...args);
      return {
        items: rows.map(hydrateWorkflowRunRow),
        total: Number(totalRow?.cnt || 0),
        limit: safeLimit,
        offset: safeOffset,
      };
    },

    listPollableRuns(
      tenantId,
      {
        limit = 20,
        respectRetrySchedule = false,
        nowIso = new Date().toISOString(),
      } = {},
    ) {
      const scopedTenantId = requireTenantId(tenantId);
      const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 200);
      const rows = respectRetrySchedule
        ? db
            .prepare(
              `SELECT * FROM ${F13_RUNS_TABLE}
               WHERE tenant_id = ?
                 AND (
                   status = 'pending'
                   OR (status = 'retry_scheduled' AND (next_retry_at IS NULL OR next_retry_at <= ?))
                 )
               ORDER BY created_at ASC, rowid ASC
               LIMIT ?`,
            )
            .all(scopedTenantId, nowIso, safeLimit)
        : db
            .prepare(
              `SELECT * FROM ${F13_RUNS_TABLE}
               WHERE tenant_id = ? AND status IN ('pending', 'retry_scheduled')
               ORDER BY created_at ASC, rowid ASC
               LIMIT ?`,
            )
            .all(scopedTenantId, safeLimit);
      return rows.map(hydrateWorkflowRunRow);
    },

    updateWorkflowRunDelivery({
      tenantId,
      id,
      status,
      attemptCount,
      nextRetryAt = null,
      lastError = null,
      result = null,
      updatedAt = new Date().toISOString(),
    }) {
      const scopedTenantId = requireTenantId(tenantId);
      const res = db
        .prepare(
          `UPDATE ${F13_RUNS_TABLE}
           SET status = ?,
               attempt_count = ?,
               next_retry_at = ?,
               last_error = ?,
               result_json = ?,
               updated_at = ?
           WHERE id = ? AND tenant_id = ?`,
        )
        .run(
          status,
          attemptCount,
          nextRetryAt,
          lastError,
          result ? JSON.stringify(result) : null,
          updatedAt,
          id,
          scopedTenantId,
        );
      if (res.changes === 0) {
        throw createHttpError(
          404,
          'RUN_NOT_FOUND',
          `Workflow run not found: ${id}`,
        );
      }
      return this.getRunById(scopedTenantId, id);
    },
  };
}
