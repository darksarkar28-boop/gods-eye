import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F40_TABLE = 'gods_eye_platform_integration_links_f40';
export const F40_RUNS_TABLE = 'gods_eye_f40_pipeline_runs';
export const F40_CONTRACT = 'internal.core.v1';
export const F40_EVENT_TYPE = 'com.aether.r32.final_platform_integration.v1';

/**
 * Creates the SQLite-backed persistence adapter for R32-F40 Final Platform Integration.
 * Uses only prepared SQLite statements and SHA-256 digests (no in-memory runtime store).
 */
export function createF40Adapter(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new TypeError(
      'createF40Adapter requires a SQLite db instance with prepare()',
    );
  }

  const repo = createSqliteRepository({
    db,
    tableName: F40_TABLE,
    featureId: 'R32-F40',
    eventType: F40_EVENT_TYPE,
  });

  const insertRunStmt = db.prepare(`
    INSERT INTO ${F40_RUNS_TABLE} (
      id,
      tenant_id,
      link_id,
      source_repo,
      stage_order_json,
      standalone_mode,
      cloudevent_id,
      status,
      latency_ms,
      checksum,
      executed_at
    ) VALUES (
      @id,
      @tenant_id,
      @link_id,
      @source_repo,
      @stage_order_json,
      @standalone_mode,
      @cloudevent_id,
      @status,
      @latency_ms,
      @checksum,
      @executed_at
    )
  `);

  const listRunsByLinkStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      link_id,
      source_repo,
      stage_order_json,
      standalone_mode,
      cloudevent_id,
      status,
      latency_ms,
      checksum,
      executed_at
    FROM ${F40_RUNS_TABLE}
    WHERE tenant_id = ? AND link_id = ?
    ORDER BY executed_at DESC, rowid DESC
    LIMIT ?
  `);

  const listRunsByTenantStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      link_id,
      source_repo,
      stage_order_json,
      standalone_mode,
      cloudevent_id,
      status,
      latency_ms,
      checksum,
      executed_at
    FROM ${F40_RUNS_TABLE}
    WHERE tenant_id = ?
    ORDER BY executed_at DESC, rowid DESC
    LIMIT ?
  `);

  const deleteRunsForLinkStmt = db.prepare(`
    DELETE FROM ${F40_RUNS_TABLE}
    WHERE tenant_id = ? AND link_id = ?
  `);

  const countRunsByLinkStmt = db.prepare(`
    SELECT COUNT(*) AS total
    FROM ${F40_RUNS_TABLE}
    WHERE tenant_id = ? AND link_id = ?
  `);

  const countRunsByTenantStmt = db.prepare(`
    SELECT COUNT(*) AS total
    FROM ${F40_RUNS_TABLE}
    WHERE tenant_id = ?
  `);

  function normalizeRunRow(row) {
    if (!row) return null;
    let stageOrder = [];
    try {
      const parsed = JSON.parse(row.stage_order_json || '[]');
      stageOrder = Array.isArray(parsed) ? parsed : [];
    } catch {
      stageOrder = [];
    }
    return {
      id: row.id,
      tenantId: row.tenant_id,
      linkId: row.link_id,
      sourceRepo: row.source_repo,
      stageOrder,
      standaloneMode: Boolean(row.standalone_mode),
      cloudeventId: row.cloudevent_id,
      status: row.status,
      latencyMs: Number(row.latency_ms),
      checksum: row.checksum,
      executedAt: row.executed_at,
    };
  }

  function digestPayload(payload) {
    return sha256Json(payload);
  }

  function insertRun(run) {
    const record = {
      id: run.id,
      tenant_id: run.tenantId,
      link_id: run.linkId,
      source_repo: run.sourceRepo,
      stage_order_json: JSON.stringify(
        Array.isArray(run.stageOrder) ? run.stageOrder : [],
      ),
      standalone_mode: run.standaloneMode ? 1 : 0,
      cloudevent_id: run.cloudeventId,
      status: run.status,
      latency_ms: Number.isFinite(run.latencyMs) ? run.latencyMs : 0,
      checksum: run.checksum || digestPayload(run),
      executed_at: run.executedAt || new Date().toISOString(),
    };
    insertRunStmt.run(record);
    return normalizeRunRow(record);
  }

  function listRuns(tenantId, linkId = null, limit = 50) {
    const safeLimit = Math.max(
      1,
      Math.min(200, Number.parseInt(String(limit ?? 50), 10) || 50),
    );
    const rows = linkId
      ? listRunsByLinkStmt.all(tenantId, linkId, safeLimit)
      : listRunsByTenantStmt.all(tenantId, safeLimit);
    return rows.map(normalizeRunRow);
  }

  function deleteRunsForLink(tenantId, linkId) {
    const info = deleteRunsForLinkStmt.run(tenantId, linkId);
    return Number(info?.changes ?? 0);
  }

  function countRuns(tenantId, linkId = null) {
    const row = linkId
      ? countRunsByLinkStmt.get(tenantId, linkId)
      : countRunsByTenantStmt.get(tenantId);
    return Number(row?.total ?? 0);
  }

  return {
    tableName: F40_TABLE,
    runsTableName: F40_RUNS_TABLE,
    contract: F40_CONTRACT,
    eventType: F40_EVENT_TYPE,
    repo,
    create: (tenantId, payload, actorId) =>
      typeof tenantId === 'object'
        ? repo.create(tenantId)
        : repo.create({
            tenantId,
            actorId: actorId || 'system',
            title: String(payload?.title || 'P8 Platform Integration Link'),
            status: String(payload?.status || 'active'),
            payload: payload || {},
          }),
    getById: (tenantId, id) =>
      typeof tenantId === 'object'
        ? repo.getById(tenantId)
        : repo.getById({ tenantId, id }),
    list: (tenantId, opts) =>
      typeof tenantId === 'object'
        ? repo.list(tenantId)
        : repo.list({ tenantId, ...(opts || {}) }),
    update: (tenantId, id, payload, opts, actorId) =>
      typeof tenantId === 'object'
        ? repo.update(tenantId)
        : repo.update({
            tenantId,
            id,
            actorId: actorId || 'system',
            expectedVersion: opts?.expectedVersion,
            title: payload?.title,
            status: payload?.status,
            payload,
          }),
    delete: (tenantId, id, actorId) =>
      typeof tenantId === 'object'
        ? repo.delete(tenantId)
        : repo.delete({ tenantId, id, actorId: actorId || 'system' }),
    getIdempotent: (tenantId, idempotencyKey) =>
      typeof tenantId === 'object'
        ? repo.getIdempotent(tenantId)
        : repo.getIdempotent({ tenantId, idempotencyKey }),
    saveIdempotent: (tenantId, idempotencyKey, response) =>
      typeof tenantId === 'object'
        ? repo.saveIdempotent(tenantId)
        : repo.saveIdempotent({ tenantId, idempotencyKey, response }),
    insertRun,
    listRuns,
    deleteRunsForLink,
    countRuns,
    digestPayload,
  };
}
