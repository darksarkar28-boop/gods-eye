import crypto from 'node:crypto';
import {
  buildCloudEvent,
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F14_TABLE = 'gods_eye_search_sync_checkpoints_f14';
export const F14_DOCS_TABLE = 'gods_eye_f14_search_documents';
export const F14_CONTRACT = 'contracts.search.hybrid.http.v1';
export const F14_EVENT_TYPE =
  'com.aether.r32.r24_hybrid_lexical_vector_search_adapter.v1';
export const F14_FEATURE_ID = 'R32-F14';

/**
 * Validate that a required string parameter is present and non-empty.
 * @param {unknown} value
 * @param {string} fieldName
 * @returns {string}
 */
function requireNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    const err = new Error(`Invalid or missing ${fieldName}`);
    err.statusCode = 400;
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  return value.trim();
}

/**
 * Parse a JSON column safely with a fallback value.
 * @template T
 * @param {string | null | undefined} raw
 * @param {T} fallback
 * @returns {T}
 */
function safeJsonParse(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * Hydrate a row from gods_eye_f14_search_documents.
 * @param {Record<string, unknown> | undefined} row
 */
function hydrateSearchDocument(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    docKey: row.doc_key,
    title: row.title,
    body: row.body,
    tags: safeJsonParse(row.tags_json, []),
    vector: safeJsonParse(row.vector_json, []),
    r22Bitmask: Number(row.r22_bitmask),
    checksum: row.checksum,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Hydrate a row from gods_eye_search_sync_checkpoints_f14.
 * @param {Record<string, unknown> | undefined} row
 */
function hydrateCheckpoint(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    title: row.title,
    status: row.status,
    idempotencyKey: row.idempotency_key ?? null,
    version: Number(row.version),
    payload: safeJsonParse(row.payload_json, {}),
    checksum: row.checksum,
    auditChecksum: row.audit_checksum ?? null,
    createdBy: row.created_by,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Direct SQLite repository fallback for gods_eye_search_sync_checkpoints_f14
 * when ALLOWED_TABLES in core/db/sqliteClient.js has not yet whitelisted F14.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function createDirectCheckpointRepository(db) {
  const appendAuditSafe = ({ tenantId, entityId, actorId, action, data }) => {
    const envelope = buildCloudEvent({
      type: F14_EVENT_TYPE,
      source: `/gods-eye/${F14_FEATURE_ID.toLowerCase()}`,
      subject: `${entityId}:${action}`,
      tenantId,
      data,
    });
    let prevHash = '0'.repeat(64);
    try {
      const prev = db
        .prepare(
          `SELECT event_hash FROM gods_eye_audit_events
           WHERE tenant_id = ? AND feature_id = ?
           ORDER BY created_at DESC, rowid DESC LIMIT 1`,
        )
        .get(tenantId, F14_FEATURE_ID);
      if (prev?.event_hash) prevHash = prev.event_hash;
      const eventHash = sha256Json({ prevHash, envelope });
      db.prepare(
        `INSERT INTO gods_eye_audit_events
          (id, tenant_id, feature_id, entity_id, event_type, actor_id, envelope_json, prev_hash, event_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        envelope.id,
        tenantId,
        F14_FEATURE_ID,
        entityId,
        F14_EVENT_TYPE,
        actorId,
        JSON.stringify(envelope),
        prevHash,
        eventHash,
        envelope.time,
      );
      return { envelope, prevHash, eventHash };
    } catch {
      const eventHash = sha256Json({ prevHash, envelope });
      return { envelope, prevHash, eventHash };
    }
  };

  return {
    create({
      tenantId,
      id = crypto.randomUUID(),
      title,
      status = 'active',
      payload = {},
      actorId = 'system',
      idempotencyKey = null,
      checksum,
    }) {
      const cleanTenant = requireNonEmptyString(tenantId, 'tenantId');
      const cleanTitle = requireNonEmptyString(title, 'title');
      const now = new Date().toISOString();
      const computedChecksum =
        checksum ||
        sha256Json({
          id,
          tenantId: cleanTenant,
          title: cleanTitle,
          status,
          payload,
        });
      const audit = appendAuditSafe({
        tenantId: cleanTenant,
        entityId: id,
        actorId,
        action: 'created',
        data: {
          id,
          title: cleanTitle,
          status,
          version: 1,
          checksum: computedChecksum,
        },
      });
      db.prepare(
        `INSERT INTO ${F14_TABLE}
          (id, tenant_id, title, status, idempotency_key, payload_json, checksum, audit_checksum, version, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        cleanTenant,
        cleanTitle,
        status,
        idempotencyKey,
        JSON.stringify(payload),
        computedChecksum,
        audit.eventHash,
        actorId,
        actorId,
        now,
        now,
      );
      const record = hydrateCheckpoint(
        db
          .prepare(`SELECT * FROM ${F14_TABLE} WHERE id = ? AND tenant_id = ?`)
          .get(id, cleanTenant),
      );
      return { record, audit };
    },

    getById({ tenantId, id }) {
      const cleanTenant = requireNonEmptyString(tenantId, 'tenantId');
      const cleanId = requireNonEmptyString(id, 'id');
      const row = db
        .prepare(`SELECT * FROM ${F14_TABLE} WHERE id = ? AND tenant_id = ?`)
        .get(cleanId, cleanTenant);
      return hydrateCheckpoint(row);
    },

    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const cleanTenant = requireNonEmptyString(tenantId, 'tenantId');
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const safeOffset = Math.max(Number(offset) || 0, 0);
      const where = status
        ? 'WHERE tenant_id = ? AND status = ?'
        : 'WHERE tenant_id = ?';
      const args = status ? [cleanTenant, status] : [cleanTenant];
      const rows = db
        .prepare(
          `SELECT * FROM ${F14_TABLE} ${where}
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...args, safeLimit, safeOffset);
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${F14_TABLE} ${where}`)
        .get(...args);
      return {
        items: rows.map(hydrateCheckpoint),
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
      const cleanTenant = requireNonEmptyString(tenantId, 'tenantId');
      const existing = this.getById({ tenantId: cleanTenant, id });
      if (!existing) {
        const err = new Error(`Checkpoint not found: ${id}`);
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
          tenantId: cleanTenant,
          title: nextTitle,
          status: nextStatus,
          version: nextVersion,
          payload: nextPayload,
        });
      const audit = appendAuditSafe({
        tenantId: cleanTenant,
        entityId: id,
        actorId,
        action: 'updated',
        data: {
          id,
          title: nextTitle,
          status: nextStatus,
          version: nextVersion,
          checksum: computedChecksum,
        },
      });
      const res = db
        .prepare(
          `UPDATE ${F14_TABLE}
           SET title = ?, status = ?, version = ?, payload_json = ?, checksum = ?, audit_checksum = ?, updated_by = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND version = ?`,
        )
        .run(
          nextTitle,
          nextStatus,
          nextVersion,
          JSON.stringify(nextPayload),
          computedChecksum,
          audit.eventHash,
          actorId,
          now,
          id,
          cleanTenant,
          existing.version,
        );
      if (res.changes === 0) {
        const err = new Error('Concurrent modification detected');
        err.statusCode = 409;
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      const record = this.getById({ tenantId: cleanTenant, id });
      return { record, audit };
    },

    delete({ tenantId, id, actorId = 'system' }) {
      const cleanTenant = requireNonEmptyString(tenantId, 'tenantId');
      const existing = this.getById({ tenantId: cleanTenant, id });
      if (!existing) {
        const err = new Error(`Checkpoint not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      try {
        db.prepare(
          `DELETE FROM gods_eye_audit_events
           WHERE tenant_id = ? AND feature_id = ? AND entity_id = ?`,
        ).run(cleanTenant, F14_FEATURE_ID, id);
      } catch {
        // Audit table may not exist in minimal test fixtures.
      }
      db.prepare(`DELETE FROM ${F14_TABLE} WHERE id = ? AND tenant_id = ?`).run(
        id,
        cleanTenant,
      );
      return { deleted: true, id, deletedBy: actorId };
    },

    remove(params) {
      return this.delete(params);
    },
  };
}

/**
 * Resolve checkpoint repository using sqliteClient.createSqliteRepository
 * when whitelisted, falling back cleanly to direct SQLite queries.
 * @param {import('node:sqlite').DatabaseSync} db
 */
function resolveCheckpointRepository(db) {
  try {
    const repo = createSqliteRepository({
      db,
      tableName: F14_TABLE,
      featureId: F14_FEATURE_ID,
      eventType: F14_EVENT_TYPE,
    });
    return {
      ...repo,
      remove(params) {
        return typeof repo.remove === 'function'
          ? repo.remove(params)
          : repo.delete(params);
      },
    };
  } catch {
    return createDirectCheckpointRepository(db);
  }
}

/**
 * Create the Layer 2 SQLite persistence adapter for R32-F14
 * (R24 Hybrid Lexical-Vector Search Adapter).
 *
 * Accepts either a raw DatabaseSync instance or `{ db }`.
 * @param {import('node:sqlite').DatabaseSync | { db: import('node:sqlite').DatabaseSync }} dbOrConfig
 */
export function createF14Adapter(dbOrConfig) {
  const db =
    dbOrConfig && typeof dbOrConfig === 'object' && 'db' in dbOrConfig
      ? dbOrConfig.db
      : dbOrConfig;

  if (!db || typeof db.prepare !== 'function') {
    throw new Error('createF14Adapter requires a valid SQLite DatabaseSync db');
  }

  const checkpointRepo = resolveCheckpointRepository(db);

  const upsertDocStmt = db.prepare(`
    INSERT INTO ${F14_DOCS_TABLE}
      (id, tenant_id, doc_key, title, body, tags_json, vector_json, r22_bitmask, checksum, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, doc_key) DO UPDATE SET
      title = excluded.title,
      body = excluded.body,
      tags_json = excluded.tags_json,
      vector_json = excluded.vector_json,
      r22_bitmask = excluded.r22_bitmask,
      checksum = excluded.checksum,
      updated_at = excluded.updated_at
  `);

  const getDocByKeyStmt = db.prepare(`
    SELECT id, tenant_id, doc_key, title, body, tags_json, vector_json, r22_bitmask, checksum, created_at, updated_at
    FROM ${F14_DOCS_TABLE}
    WHERE tenant_id = ? AND doc_key = ?
  `);

  const deleteDocStmt = db.prepare(`
    DELETE FROM ${F14_DOCS_TABLE}
    WHERE tenant_id = ? AND doc_key = ?
  `);

  const listDocsStmt = db.prepare(`
    SELECT id, tenant_id, doc_key, title, body, tags_json, vector_json, r22_bitmask, checksum, created_at, updated_at
    FROM ${F14_DOCS_TABLE}
    WHERE tenant_id = ?
    ORDER BY updated_at DESC, rowid DESC
    LIMIT ? OFFSET ?
  `);

  const countDocsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F14_DOCS_TABLE}
    WHERE tenant_id = ?
  `);

  const queryCandidatesStmt = db.prepare(`
    SELECT id, tenant_id, doc_key, title, body, tags_json, vector_json, r22_bitmask, checksum, created_at, updated_at
    FROM ${F14_DOCS_TABLE}
    WHERE tenant_id = ? AND (r22_bitmask & ?) > 0
    ORDER BY updated_at DESC, rowid DESC
    LIMIT ?
  `);

  return {
    tableName: F14_TABLE,
    docsTableName: F14_DOCS_TABLE,
    contract: F14_CONTRACT,
    eventType: F14_EVENT_TYPE,
    checkpoints: checkpointRepo,

    /**
     * Create a sync checkpoint in gods_eye_search_sync_checkpoints_f14.
     */
    createCheckpoint({
      tenantId,
      id = crypto.randomUUID(),
      title,
      status = 'active',
      payload = {},
      actorId = 'system',
      idempotencyKey = null,
      checksum,
    }) {
      return checkpointRepo.create({
        tenantId,
        id,
        title,
        status,
        payload,
        actorId,
        idempotencyKey,
        checksum,
      });
    },

    /**
     * Retrieve a sync checkpoint by ID within a tenant.
     */
    getCheckpointById(tenantIdOrParams, id) {
      const params =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? tenantIdOrParams
          : { tenantId: tenantIdOrParams, id };
      return checkpointRepo.getById(params);
    },

    /**
     * List sync checkpoints for a tenant.
     */
    listCheckpoints(tenantIdOrParams, options = {}) {
      const params =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? tenantIdOrParams
          : { tenantId: tenantIdOrParams, ...options };
      return checkpointRepo.list(params);
    },

    /**
     * Update a sync checkpoint with optional optimistic locking.
     */
    updateCheckpoint({
      tenantId,
      id,
      expectedVersion,
      title,
      status,
      payload,
      actorId = 'system',
      checksum,
    }) {
      return checkpointRepo.update({
        tenantId,
        id,
        expectedVersion,
        title,
        status,
        payload,
        actorId,
        checksum,
      });
    },

    /**
     * Delete a sync checkpoint within a tenant.
     */
    deleteCheckpoint(tenantIdOrParams, id, actorId = 'system') {
      const params =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? tenantIdOrParams
          : { tenantId: tenantIdOrParams, id, actorId };
      return checkpointRepo.remove(params);
    },

    /**
     * Alias for deleteCheckpoint.
     */
    removeCheckpoint(tenantIdOrParams, id, actorId = 'system') {
      return this.deleteCheckpoint(tenantIdOrParams, id, actorId);
    },

    /**
     * Insert or update a search document in gods_eye_f14_search_documents
     * with a deterministic SHA-256 content checksum.
     */
    upsertDocument({
      tenantId,
      docKey,
      title,
      body = '',
      tags = [],
      vector,
      r22Bitmask = 7,
      checksum,
    }) {
      const cleanTenant = requireNonEmptyString(tenantId, 'tenantId');
      const cleanDocKey = requireNonEmptyString(docKey, 'docKey');
      const cleanTitle = requireNonEmptyString(title, 'title');
      const cleanBody = String(body ?? '');
      const cleanTags = Array.isArray(tags)
        ? tags.map((t) => String(t).trim()).filter(Boolean)
        : [];
      const cleanVector = Array.isArray(vector)
        ? vector.map((v) =>
            Math.max(-127, Math.min(127, Math.round(Number(v) || 0))),
          )
        : [];
      const maskInt = Number.isFinite(Number(r22Bitmask))
        ? Math.trunc(Number(r22Bitmask))
        : 7;
      const now = new Date().toISOString();
      const computedChecksum =
        checksum ||
        sha256Json({
          tenantId: cleanTenant,
          docKey: cleanDocKey,
          title: cleanTitle,
          body: cleanBody,
          tags: cleanTags,
          vector: cleanVector,
          r22Bitmask: maskInt,
        });

      upsertDocStmt.run(
        crypto.randomUUID(),
        cleanTenant,
        cleanDocKey,
        cleanTitle,
        cleanBody,
        JSON.stringify(cleanTags),
        JSON.stringify(cleanVector),
        maskInt,
        computedChecksum,
        now,
        now,
      );

      return hydrateSearchDocument(
        getDocByKeyStmt.get(cleanTenant, cleanDocKey),
      );
    },

    /**
     * Fetch a single search document by tenantId and docKey.
     */
    getDocumentByKey(tenantIdOrParams, docKey) {
      const params =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? tenantIdOrParams
          : { tenantId: tenantIdOrParams, docKey };
      const cleanTenant = requireNonEmptyString(params.tenantId, 'tenantId');
      const cleanDocKey = requireNonEmptyString(params.docKey, 'docKey');
      return hydrateSearchDocument(
        getDocByKeyStmt.get(cleanTenant, cleanDocKey),
      );
    },

    /**
     * Delete a search document strictly scoped to tenantId + docKey.
     */
    deleteDocument(tenantIdOrParams, docKey) {
      const params =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? tenantIdOrParams
          : { tenantId: tenantIdOrParams, docKey };
      const cleanTenant = requireNonEmptyString(params.tenantId, 'tenantId');
      const cleanDocKey = requireNonEmptyString(params.docKey, 'docKey');
      const res = deleteDocStmt.run(cleanTenant, cleanDocKey);
      return {
        deleted: res.changes > 0,
        tenantId: cleanTenant,
        docKey: cleanDocKey,
        changes: res.changes,
      };
    },

    /**
     * List indexed search documents for a tenant.
     */
    listDocuments(tenantIdOrParams, { limit = 50, offset = 0 } = {}) {
      const params =
        typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null
          ? tenantIdOrParams
          : { tenantId: tenantIdOrParams, limit, offset };
      const cleanTenant = requireNonEmptyString(params.tenantId, 'tenantId');
      const safeLimit = Math.min(Math.max(Number(params.limit) || 50, 1), 500);
      const safeOffset = Math.max(Number(params.offset) || 0, 0);
      const rows = listDocsStmt.all(cleanTenant, safeLimit, safeOffset);
      const totalRow = countDocsStmt.get(cleanTenant);
      return {
        items: rows.map(hydrateSearchDocument),
        total: Number(totalRow?.cnt || 0),
        limit: safeLimit,
        offset: safeOffset,
      };
    },

    /**
     * Query candidate documents strictly filtered by tenant_id and R22 bitmask.
     */
    queryCandidates({ tenantId, r22Mask = 7, limit = 1000 }) {
      const cleanTenant = requireNonEmptyString(tenantId, 'tenantId');
      const maskInt = Number.isFinite(Number(r22Mask))
        ? Math.trunc(Number(r22Mask))
        : 7;
      const safeLimit = Math.min(Math.max(Number(limit) || 1000, 1), 5000);
      const rows = queryCandidatesStmt.all(cleanTenant, maskInt, safeLimit);
      return rows.map(hydrateSearchDocument);
    },

    /**
     * Count indexed documents for a tenant.
     */
    countDocuments(tenantId) {
      const cleanTenant = requireNonEmptyString(tenantId, 'tenantId');
      const row = countDocsStmt.get(cleanTenant);
      return Number(row?.cnt || 0);
    },

    /**
     * Health probe for SQLite backing tables.
     */
    getHealth() {
      const probe = db.prepare('SELECT 1 AS ok').get();
      return {
        ok: Number(probe?.ok) === 1,
        table: F14_TABLE,
        docsTable: F14_DOCS_TABLE,
        contract: F14_CONTRACT,
        eventType: F14_EVENT_TYPE,
      };
    },
  };
}
