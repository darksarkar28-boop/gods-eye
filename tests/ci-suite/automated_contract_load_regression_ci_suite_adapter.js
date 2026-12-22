import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F15_TABLE = 'gods_eye_ci_quality_snapshots_f15';
export const F15_RUNS_TABLE = 'gods_eye_f15_ci_runs';
export const F15_CONTRACT = 'internal.core.v1';
export const F15_EVENT_TYPE =
  'com.aether.r32.automated_contract_load_regression_ci_suite.v1';

/**
 * Hydrate a primary snapshot row from `gods_eye_ci_quality_snapshots_f15`.
 * @param {Record<string, unknown> | undefined | null} row
 */
function hydrateSnapshotRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    title: row.title,
    status: row.status,
    idempotencyKey: row.idempotency_key ?? null,
    version: Number(row.version ?? 1),
    payload:
      typeof row.payload_json === 'string'
        ? JSON.parse(row.payload_json)
        : (row.payload ?? {}),
    checksum: row.checksum ?? '',
    auditChecksum: row.audit_checksum ?? null,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Hydrate a CI run row from `gods_eye_f15_ci_runs`.
 * @param {Record<string, unknown> | undefined | null} row
 */
function hydrateRunRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    snapshotId: row.snapshot_id,
    runType: row.run_type,
    passed: Boolean(row.passed),
    idorFindingsCount: Number(row.idor_findings_count ?? 0),
    driftFindingsCount: Number(row.drift_findings_count ?? 0),
    p95LatencyMs: Number(row.p95_latency_ms ?? 0),
    estimatedCiMinutes: Number(row.estimated_ci_minutes ?? 0),
    report:
      typeof row.report_json === 'string'
        ? JSON.parse(row.report_json)
        : (row.report ?? {}),
    checksum: row.checksum,
    createdAt: row.created_at,
  };
}

/**
 * Build a direct SQLite repository for `gods_eye_ci_quality_snapshots_f15`
 * matching the repository contract when `createSqliteRepository` rejects the table.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function createDirectSnapshotRepository(db) {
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
      if (!tenantId) {
        throw new Error('tenantId is required to create a quality snapshot');
      }
      if (!title) {
        throw new Error('title is required to create a quality snapshot');
      }
      if (idempotencyKey) {
        const existing = db
          .prepare(
            `SELECT * FROM ${F15_TABLE}
             WHERE tenant_id = ? AND idempotency_key = ?
             LIMIT 1`,
          )
          .get(tenantId, idempotencyKey);
        if (existing) {
          return hydrateSnapshotRow(existing);
        }
      }
      const now = new Date().toISOString();
      const computedChecksum =
        checksum || sha256Json({ id, tenantId, title, status, payload });
      db.prepare(
        `INSERT INTO ${F15_TABLE}
          (id, tenant_id, title, status, idempotency_key, payload_json, checksum, audit_checksum, version, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        tenantId,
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
        .prepare(`SELECT * FROM ${F15_TABLE} WHERE id = ? AND tenant_id = ?`)
        .get(id, tenantId);
      return hydrateSnapshotRow(row);
    },

    getById({ tenantId, id }) {
      const row = db
        .prepare(`SELECT * FROM ${F15_TABLE} WHERE id = ? AND tenant_id = ?`)
        .get(id, tenantId);
      return hydrateSnapshotRow(row);
    },

    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const safeOffset = Math.max(Number(offset) || 0, 0);
      const where = status
        ? 'WHERE tenant_id = ? AND status = ?'
        : 'WHERE tenant_id = ?';
      const args = status ? [tenantId, status] : [tenantId];
      const rows = db
        .prepare(
          `SELECT * FROM ${F15_TABLE} ${where}
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...args, safeLimit, safeOffset);
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${F15_TABLE} ${where}`)
        .get(...args);
      return {
        items: rows.map(hydrateSnapshotRow),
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
      const existing = this.getById({ tenantId, id });
      if (!existing) {
        const err = new Error(`Snapshot not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      if (
        expectedVersion !== undefined &&
        Number(expectedVersion) !== existing.version
      ) {
        const err = new Error(
          `Optimistic lock conflict: expected version ${expectedVersion}, current is ${existing.version}`,
        );
        err.statusCode = 409;
        err.code = 'VERSION_CONFLICT';
        throw err;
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
          tenantId,
          title: nextTitle,
          status: nextStatus,
          version: nextVersion,
          payload: nextPayload,
        });
      const res = db
        .prepare(
          `UPDATE ${F15_TABLE}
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
          tenantId,
          existing.version,
        );
      if (res.changes === 0) {
        const err = new Error('Concurrent modification detected');
        err.statusCode = 409;
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      return this.getById({ tenantId, id });
    },

    remove({ tenantId, id, actorId = 'system' }) {
      const existing = this.getById({ tenantId, id });
      if (!existing) {
        const err = new Error(`Snapshot not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      db.prepare(`DELETE FROM ${F15_TABLE} WHERE id = ? AND tenant_id = ?`).run(
        id,
        tenantId,
      );
      return { deleted: true, id, deletedBy: actorId };
    },
  };
}

/**
 * Resolve the primary snapshot repository via `createSqliteRepository` (supporting
 * both positional and object call signatures), falling back cleanly if the shared
 * allowlist has not yet registered `F15_TABLE`.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function initSnapshotRepository(db) {
  try {
    if (createSqliteRepository.length >= 2) {
      const repo = createSqliteRepository(db, F15_TABLE);
      if (repo && typeof repo.create === 'function') {
        return { repo, mode: 'positional' };
      }
    }
    const repo = createSqliteRepository({
      db,
      tableName: F15_TABLE,
      featureId: 'R32-F15',
      eventType: F15_EVENT_TYPE,
    });
    if (repo && typeof repo.create === 'function') {
      return { repo, mode: 'object' };
    }
  } catch {
    // Fall back to direct parameterized SQLite CRUD on F15_TABLE.
  }
  return { repo: createDirectSnapshotRepository(db), mode: 'direct' };
}

/**
 * Normalize `(tenantId, id)` or `({ tenantId, id })` arguments.
 */
function normalizeTenantIdAndId(tenantIdOrParams, maybeId, maybeActorId) {
  if (
    tenantIdOrParams &&
    typeof tenantIdOrParams === 'object' &&
    !Array.isArray(tenantIdOrParams)
  ) {
    return {
      tenantId: tenantIdOrParams.tenantId,
      id: tenantIdOrParams.id,
      actorId: tenantIdOrParams.actorId ?? 'system',
    };
  }
  return {
    tenantId: tenantIdOrParams,
    id: maybeId,
    actorId: maybeActorId ?? 'system',
  };
}

/**
 * Compute deterministic SHA-256 checksum for an immutable CI run report.
 */
export function computeRunChecksum({
  id,
  tenantId,
  snapshotId,
  runType,
  passed,
  idorFindingsCount,
  driftFindingsCount,
  p95LatencyMs,
  estimatedCiMinutes,
  report,
}) {
  return sha256Json({
    contract: F15_CONTRACT,
    id,
    tenantId,
    snapshotId,
    runType,
    passed: Boolean(passed),
    idorFindingsCount: Number(idorFindingsCount),
    driftFindingsCount: Number(driftFindingsCount),
    p95LatencyMs: Number(p95LatencyMs),
    estimatedCiMinutes: Number(estimatedCiMinutes),
    report,
  });
}

/**
 * Create the SQLite persistence adapter for Batch 3 Feature R32-F15
 * (Automated Contract, Load & Regression CI Suite).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF15Adapter(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error(
      'createF15Adapter requires an active SQLite database instance',
    );
  }

  const { repo, mode } = initSnapshotRepository(db);

  const create = (params) => {
    const result = repo.create({
      actorId: 'system',
      status: 'active',
      payload: {},
      ...params,
    });
    return result && typeof result === 'object' && 'record' in result
      ? result.record
      : result;
  };

  const getById = (tenantIdOrParams, maybeId) => {
    const { tenantId, id } = normalizeTenantIdAndId(tenantIdOrParams, maybeId);
    if (mode === 'positional') {
      return repo.getById(tenantId, id);
    }
    return repo.getById({ tenantId, id });
  };

  const list = (tenantIdOrParams, maybeOpts = {}) => {
    const params =
      tenantIdOrParams &&
      typeof tenantIdOrParams === 'object' &&
      !Array.isArray(tenantIdOrParams)
        ? tenantIdOrParams
        : { tenantId: tenantIdOrParams, ...maybeOpts };
    if (mode === 'positional') {
      return repo.list(params.tenantId, params);
    }
    return repo.list(params);
  };

  const update = (params) => {
    const result = repo.update({
      actorId: 'system',
      ...params,
    });
    return result && typeof result === 'object' && 'record' in result
      ? result.record
      : result;
  };

  const remove = (tenantIdOrParams, maybeId, maybeActorId) => {
    const { tenantId, id, actorId } = normalizeTenantIdAndId(
      tenantIdOrParams,
      maybeId,
      maybeActorId,
    );
    if (typeof repo.remove === 'function') {
      return mode === 'positional'
        ? repo.remove(tenantId, id)
        : repo.remove({ tenantId, id, actorId });
    }
    return repo.delete({ tenantId, id, actorId });
  };

  const insertRun = ({
    id = crypto.randomUUID(),
    tenantId,
    snapshotId = 'default',
    runType = 'full',
    passed = false,
    idorFindingsCount = 0,
    driftFindingsCount = 0,
    p95LatencyMs = 0,
    estimatedCiMinutes = 0,
    report = {},
    checksum,
    createdAt = new Date().toISOString(),
  }) => {
    if (!tenantId) {
      throw new Error('tenantId is required to persist an F15 CI run');
    }
    const normalizedP95 = Number(Number(p95LatencyMs).toFixed(3));
    const normalizedCiMinutes = Number(Number(estimatedCiMinutes).toFixed(3));
    const computedChecksum =
      checksum ||
      computeRunChecksum({
        id,
        tenantId,
        snapshotId,
        runType,
        passed,
        idorFindingsCount,
        driftFindingsCount,
        p95LatencyMs: normalizedP95,
        estimatedCiMinutes: normalizedCiMinutes,
        report,
      });

    db.prepare(
      `INSERT INTO ${F15_RUNS_TABLE}
        (id, tenant_id, snapshot_id, run_type, passed, idor_findings_count, drift_findings_count, p95_latency_ms, estimated_ci_minutes, report_json, checksum, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      tenantId,
      snapshotId,
      runType,
      passed ? 1 : 0,
      Number(idorFindingsCount),
      Number(driftFindingsCount),
      normalizedP95,
      normalizedCiMinutes,
      JSON.stringify(report),
      computedChecksum,
      createdAt,
    );

    const row = db
      .prepare(`SELECT * FROM ${F15_RUNS_TABLE} WHERE id = ? AND tenant_id = ?`)
      .get(id, tenantId);
    return hydrateRunRow(row);
  };

  const getRunById = (tenantIdOrParams, maybeId) => {
    const { tenantId, id } = normalizeTenantIdAndId(tenantIdOrParams, maybeId);
    const row = db
      .prepare(`SELECT * FROM ${F15_RUNS_TABLE} WHERE id = ? AND tenant_id = ?`)
      .get(id, tenantId);
    return hydrateRunRow(row);
  };

  const listRuns = (tenantIdOrParams, maybeOpts = {}) => {
    const params =
      tenantIdOrParams &&
      typeof tenantIdOrParams === 'object' &&
      !Array.isArray(tenantIdOrParams)
        ? tenantIdOrParams
        : { tenantId: tenantIdOrParams, ...maybeOpts };
    const {
      tenantId,
      snapshotId = null,
      runType = null,
      limit = 50,
      offset = 0,
    } = params;
    if (!tenantId) {
      throw new Error('tenantId is required to list F15 CI runs');
    }
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);

    const clauses = ['tenant_id = ?'];
    const args = [tenantId];
    if (snapshotId) {
      clauses.push('snapshot_id = ?');
      args.push(snapshotId);
    }
    if (runType) {
      clauses.push('run_type = ?');
      args.push(runType);
    }
    const where = `WHERE ${clauses.join(' AND ')}`;

    const rows = db
      .prepare(
        `SELECT * FROM ${F15_RUNS_TABLE} ${where}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...args, safeLimit, safeOffset);
    const totalRow = db
      .prepare(`SELECT COUNT(*) AS cnt FROM ${F15_RUNS_TABLE} ${where}`)
      .get(...args);

    return {
      items: rows.map(hydrateRunRow),
      total: Number(totalRow?.cnt || 0),
      limit: safeLimit,
      offset: safeOffset,
    };
  };

  const verifyRunChecksum = (run) => {
    if (!run || !run.checksum) return false;
    const expected = computeRunChecksum(run);
    return expected === run.checksum;
  };

  return {
    table: F15_TABLE,
    runsTable: F15_RUNS_TABLE,
    contract: F15_CONTRACT,
    eventType: F15_EVENT_TYPE,
    create,
    getById,
    list,
    update,
    remove,
    delete: remove,
    insertRun,
    getRunById,
    listRuns,
    verifyRunChecksum,
  };
}
