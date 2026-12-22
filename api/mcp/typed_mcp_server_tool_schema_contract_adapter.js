import crypto from 'node:crypto';
import {
  buildCloudEvent,
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F12_TABLE = 'gods_eye_mcp_tool_invocations_f12';
export const F12_TOOLS_TABLE = 'gods_eye_f12_mcp_tools';
export const F12_APPROVALS_TABLE = 'gods_eye_f12_approvals';
export const F12_CONTRACT = 'contracts.mcp.gateway.v1';
export const F12_EVENT_TYPE =
  'com.aether.r32.typed_mcp_server_tool_schema_contract.v1';

const FEATURE_ID = 'R32-F12';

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

function hydrateInvocation(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    title: row.title,
    status: row.status,
    idempotencyKey: row.idempotency_key ?? null,
    version: row.version,
    payload: JSON.parse(row.payload_json),
    checksum: row.checksum,
    auditChecksum: row.audit_checksum ?? null,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateTool(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    toolName: row.tool_name,
    toolVersion: row.tool_version,
    schema: JSON.parse(row.schema_json),
    requiredCapability: row.required_capability,
    requiresApproval: Boolean(row.requires_approval),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateApproval(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    invocationId: row.invocation_id,
    toolName: row.tool_name,
    status: row.status,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by ?? null,
    decisionReason: row.decision_reason ?? null,
    params: JSON.parse(row.params_json || '{}'),
    result: row.result_json ? JSON.parse(row.result_json) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function createDirectInvocationRepo(db) {
  return {
    create({
      tenantId,
      id = `inv_${crypto.randomUUID()}`,
      title,
      status = 'executed',
      idempotencyKey = null,
      payload = {},
      actorId = 'system',
      checksum,
      auditChecksum = null,
    }) {
      const now = new Date().toISOString();
      const computedChecksum =
        checksum || sha256Json({ id, tenantId, title, status, payload });
      const computedAudit =
        auditChecksum ||
        sha256Json({
          id,
          tenantId,
          actorId,
          checksum: computedChecksum,
          createdAt: now,
        });

      db.prepare(
        `INSERT INTO ${F12_TABLE}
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
        computedAudit,
        actorId,
        actorId,
        now,
        now,
      );

      const record = hydrateInvocation(
        db
          .prepare(`SELECT * FROM ${F12_TABLE} WHERE id = ? AND tenant_id = ?`)
          .get(id, tenantId),
      );
      const envelope = buildCloudEvent({
        type: F12_EVENT_TYPE,
        source: '/gods-eye/r32-f12',
        subject: `${id}:created`,
        tenantId,
        data: { id, title, status, version: 1, checksum: computedChecksum },
      });
      return {
        record,
        audit: {
          envelope,
          eventHash: computedAudit,
        },
      };
    },

    getById({ tenantId, id }) {
      const row = db
        .prepare(`SELECT * FROM ${F12_TABLE} WHERE id = ? AND tenant_id = ?`)
        .get(id, tenantId);
      return hydrateInvocation(row);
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
          `SELECT * FROM ${F12_TABLE} ${where}
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...args, safeLimit, safeOffset);
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${F12_TABLE} ${where}`)
        .get(...args);
      return {
        items: rows.map(hydrateInvocation),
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
        throw createHttpError(404, 'NOT_FOUND', `Entity not found: ${id}`);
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
          tenantId,
          title: nextTitle,
          status: nextStatus,
          version: nextVersion,
          payload: nextPayload,
        });
      const res = db
        .prepare(
          `UPDATE ${F12_TABLE}
           SET title = ?, status = ?, version = ?, payload_json = ?, checksum = ?, updated_by = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND version = ?`,
        )
        .run(
          nextTitle,
          nextStatus,
          nextVersion,
          JSON.stringify(nextPayload),
          computedChecksum,
          actorId,
          now,
          id,
          tenantId,
          existing.version,
        );
      if (res.changes === 0) {
        throw createHttpError(
          409,
          'VERSION_CONFLICT',
          'Concurrent modification detected',
        );
      }
      const record = this.getById({ tenantId, id });
      const envelope = buildCloudEvent({
        type: F12_EVENT_TYPE,
        source: '/gods-eye/r32-f12',
        subject: `${id}:updated`,
        tenantId,
        data: {
          id,
          title: nextTitle,
          status: nextStatus,
          version: nextVersion,
          checksum: computedChecksum,
        },
      });
      return { record, audit: { envelope, eventHash: computedChecksum } };
    },

    remove({ tenantId, id, actorId = 'system' }) {
      const existing = this.getById({ tenantId, id });
      if (!existing) {
        throw createHttpError(404, 'NOT_FOUND', `Entity not found: ${id}`);
      }
      db.prepare(`DELETE FROM ${F12_TABLE} WHERE id = ? AND tenant_id = ?`).run(
        id,
        tenantId,
      );
      return { deleted: true, id, deletedBy: actorId };
    },
  };
}

function initPrimaryRepository(db) {
  try {
    const repo = createSqliteRepository({
      db,
      tableName: F12_TABLE,
      featureId: FEATURE_ID,
      eventType: F12_EVENT_TYPE,
    });
    if (repo && typeof repo.create === 'function') {
      return repo;
    }
  } catch {
    // Fallback when sqliteClient ALLOWED_TABLES does not yet whitelist F12_TABLE.
  }

  try {
    const repo = createSqliteRepository(db, F12_TABLE);
    if (repo && typeof repo.create === 'function') {
      return repo;
    }
  } catch {
    // Fallback to direct prepared-statement repository on F12_TABLE.
  }

  return createDirectInvocationRepo(db);
}

/**
 * Create the Layer 2 SQLite persistence adapter for R32-F12
 * (Typed MCP Server & Tool-Schema Contract).
 *
 * Manages:
 * - Primary invocation ledger (`gods_eye_mcp_tool_invocations_f12`)
 * - Tool schema registry (`gods_eye_f12_mcp_tools`)
 * - Human-in-the-loop approval state machine (`gods_eye_f12_approvals`)
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF12Adapter(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error('createF12Adapter requires an open SQLite DatabaseSync');
  }

  const primaryRepo = initPrimaryRepository(db);

  const upsertToolStmt = db.prepare(
    `INSERT INTO ${F12_TOOLS_TABLE}
      (id, tenant_id, tool_name, tool_version, schema_json, required_capability, requires_approval, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (tenant_id, tool_name) DO UPDATE SET
      tool_version = excluded.tool_version,
      schema_json = excluded.schema_json,
      required_capability = excluded.required_capability,
      requires_approval = excluded.requires_approval,
      updated_at = excluded.updated_at`,
  );

  const getToolByNameStmt = db.prepare(
    `SELECT * FROM ${F12_TOOLS_TABLE}
     WHERE tenant_id = ? AND tool_name = ?`,
  );

  const listToolsStmt = db.prepare(
    `SELECT * FROM ${F12_TOOLS_TABLE}
     WHERE tenant_id = ?
     ORDER BY tool_name ASC`,
  );

  const insertApprovalStmt = db.prepare(
    `INSERT INTO ${F12_APPROVALS_TABLE}
      (id, tenant_id, invocation_id, tool_name, status, requested_by, decided_by, decision_reason, params_json, result_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'pending_approval', ?, NULL, NULL, ?, NULL, ?, ?)`,
  );

  const getApprovalByIdStmt = db.prepare(
    `SELECT * FROM ${F12_APPROVALS_TABLE}
     WHERE id = ? AND tenant_id = ?`,
  );

  const decideApprovalStmt = db.prepare(
    `UPDATE ${F12_APPROVALS_TABLE}
     SET status = ?, decided_by = ?, decision_reason = ?, result_json = ?, updated_at = ?
     WHERE id = ? AND tenant_id = ? AND status = 'pending_approval'`,
  );

  const findByIdempotencyKeyStmt = db.prepare(
    `SELECT * FROM ${F12_TABLE}
     WHERE tenant_id = ? AND idempotency_key = ?
     ORDER BY created_at DESC, rowid DESC
     LIMIT 1`,
  );

  const setInvocationMetadataStmt = db.prepare(
    `UPDATE ${F12_TABLE}
     SET idempotency_key = COALESCE(?, idempotency_key),
         audit_checksum = COALESCE(?, audit_checksum)
     WHERE id = ? AND tenant_id = ?`,
  );

  return {
    tableName: F12_TABLE,
    contract: F12_CONTRACT,
    eventType: F12_EVENT_TYPE,

    createInvocation({
      tenantId,
      id = `inv_${crypto.randomUUID()}`,
      title,
      status = 'executed',
      idempotencyKey = null,
      payload = {},
      actorId = 'system',
      checksum,
      auditChecksum = null,
    }) {
      const result = primaryRepo.create({
        tenantId,
        id,
        title,
        status,
        idempotencyKey,
        payload,
        actorId,
        checksum,
        auditChecksum,
      });
      const record = result?.record ?? result;
      const computedAudit =
        auditChecksum || result?.audit?.eventHash || record?.checksum || null;
      if (idempotencyKey || computedAudit) {
        setInvocationMetadataStmt.run(
          idempotencyKey,
          computedAudit,
          record.id,
          tenantId,
        );
      }
      const fresh = hydrateInvocation(
        db
          .prepare(`SELECT * FROM ${F12_TABLE} WHERE id = ? AND tenant_id = ?`)
          .get(record.id, tenantId),
      );
      return {
        record: fresh || record,
        audit: result?.audit ?? null,
      };
    },

    findInvocationByIdempotencyKey(tenantId, idempotencyKey) {
      if (!idempotencyKey) return null;
      const row = findByIdempotencyKeyStmt.get(tenantId, idempotencyKey);
      return hydrateInvocation(row);
    },

    getInvocationById(tenantId, id) {
      const rec = primaryRepo.getById({ tenantId, id });
      return rec || null;
    },

    listInvocations(tenantId, { status = null, limit = 50, offset = 0 } = {}) {
      return primaryRepo.list({ tenantId, status, limit, offset });
    },

    updateInvocation(params) {
      return primaryRepo.update(params);
    },

    removeInvocation({ tenantId, id, actorId = 'system' }) {
      if (typeof primaryRepo.remove === 'function') {
        return primaryRepo.remove({ tenantId, id, actorId });
      }
      return primaryRepo.delete({ tenantId, id, actorId });
    },

    upsertTool({
      tenantId,
      toolName,
      toolVersion = '1.0.0',
      schema,
      requiredCapability,
      requiresApproval = false,
      createdBy = 'system',
    }) {
      const now = new Date().toISOString();
      const id = `tool_${crypto.randomUUID()}`;
      upsertToolStmt.run(
        id,
        tenantId,
        toolName,
        toolVersion,
        JSON.stringify(schema),
        requiredCapability,
        requiresApproval ? 1 : 0,
        createdBy,
        now,
        now,
      );
      return hydrateTool(getToolByNameStmt.get(tenantId, toolName));
    },

    getToolByName(tenantId, toolName) {
      return hydrateTool(getToolByNameStmt.get(tenantId, toolName));
    },

    listTools(tenantId) {
      return listToolsStmt.all(tenantId).map(hydrateTool);
    },

    createApproval({
      tenantId,
      invocationId = `inv_${crypto.randomUUID()}`,
      toolName,
      requestedBy,
      params = {},
    }) {
      const id = `apr_${crypto.randomUUID()}`;
      const now = new Date().toISOString();
      insertApprovalStmt.run(
        id,
        tenantId,
        invocationId,
        toolName,
        requestedBy,
        JSON.stringify(params),
        now,
        now,
      );
      return hydrateApproval(getApprovalByIdStmt.get(id, tenantId));
    },

    getApprovalById(tenantId, approvalId) {
      return hydrateApproval(getApprovalByIdStmt.get(approvalId, tenantId));
    },

    listApprovals(tenantId, { status = null } = {}) {
      const rows = status
        ? db
            .prepare(
              `SELECT * FROM ${F12_APPROVALS_TABLE}
               WHERE tenant_id = ? AND status = ?
               ORDER BY updated_at DESC, rowid DESC`,
            )
            .all(tenantId, status)
        : db
            .prepare(
              `SELECT * FROM ${F12_APPROVALS_TABLE}
               WHERE tenant_id = ?
               ORDER BY updated_at DESC, rowid DESC`,
            )
            .all(tenantId);
      return rows.map(hydrateApproval);
    },

    transitionApproval({
      tenantId,
      approvalId,
      decision,
      decidedBy,
      decisionReason = '',
      result = null,
    }) {
      const existing = hydrateApproval(
        getApprovalByIdStmt.get(approvalId, tenantId),
      );
      if (!existing) {
        throw createHttpError(
          404,
          'APPROVAL_NOT_FOUND',
          `Approval not found: ${approvalId}`,
        );
      }
      if (existing.status !== 'pending_approval') {
        throw createHttpError(
          409,
          'INVALID_APPROVAL_TRANSITION',
          `Approval ${approvalId} is already in terminal state '${existing.status}'`,
        );
      }
      const now = new Date().toISOString();
      const res = decideApprovalStmt.run(
        decision,
        decidedBy,
        decisionReason,
        result !== null ? JSON.stringify(result) : null,
        now,
        approvalId,
        tenantId,
      );
      if (res.changes === 0) {
        throw createHttpError(
          409,
          'INVALID_APPROVAL_TRANSITION',
          `Concurrent transition prevented for approval ${approvalId}`,
        );
      }
      return hydrateApproval(getApprovalByIdStmt.get(approvalId, tenantId));
    },
  };
}
