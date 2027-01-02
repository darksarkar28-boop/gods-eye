/**
 * Feature R32-F07: Blender & R09 4K Broadcast Reel Export — SQLite Persistence Adapter.
 * @module core/blender/blender_r09_4k_broadcast_reel_export_adapter
 */

import crypto from 'node:crypto';
import { createSqliteRepository } from '../db/sqliteClient.js';
import {
  EVENT_TYPE,
  FEATURE_ID,
  TABLE_NAME,
  WEBHOOK_DELIVERIES_TABLE,
} from './blender_r09_4k_broadcast_reel_export_schema.js';

function ensureDeliveriesTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${WEBHOOK_DELIVERIES_TABLE} (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      export_id TEXT NOT NULL,
      target_url TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      event_id TEXT NOT NULL,
      signature_hex TEXT,
      status TEXT NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      next_retry_at TEXT,
      last_error TEXT,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_f07_webhook_deliveries_tenant_idem
      ON ${WEBHOOK_DELIVERIES_TABLE} (tenant_id, idempotency_key);
    CREATE INDEX IF NOT EXISTS idx_f07_webhook_deliveries_tenant_export
      ON ${WEBHOOK_DELIVERIES_TABLE} (tenant_id, export_id);
  `);
}

function hydrateDelivery(row) {
  if (!row) return null;
  let payload = null;
  if (typeof row.payload_json === 'string') {
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      payload = row.payload_json;
    }
  }
  return {
    id: row.id,
    tenantId: row.tenant_id,
    exportId: row.export_id,
    targetUrl: row.target_url,
    idempotencyKey: row.idempotency_key,
    eventId: row.event_id,
    signatureHex: row.signature_hex ?? null,
    status: row.status,
    attemptCount: Number(row.attempt_count ?? 0),
    nextRetryAt: row.next_retry_at ?? null,
    lastError: row.last_error ?? null,
    payload,
    payloadJson: row.payload_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Create the durable SQLite persistence adapter for Feature R32-F07.
 * Wraps `createSqliteRepository` and manages the `gods_eye_f07_webhook_deliveries` table
 * with zero in-memory entity state storage.
 * @param {{ db: import('node:sqlite').DatabaseSync }} options
 */
export function createF07Adapter({ db } = {}) {
  if (!db) {
    throw new Error(
      'createF07Adapter requires an initialized SQLite db instance',
    );
  }

  ensureDeliveriesTable(db);

  const repo = createSqliteRepository({
    db,
    tableName: TABLE_NAME,
    featureId: FEATURE_ID,
    eventType: EVENT_TYPE,
  });

  const getDeliveryByIdempotencyKey = ({ tenantId, idempotencyKey }) => {
    if (!tenantId || !idempotencyKey) return null;
    const row = db
      .prepare(
        `SELECT id, tenant_id, export_id, target_url, idempotency_key, event_id,
                signature_hex, status, attempt_count, next_retry_at, last_error,
                payload_json, created_at, updated_at
         FROM ${WEBHOOK_DELIVERIES_TABLE}
         WHERE tenant_id = ? AND idempotency_key = ?
         LIMIT 1`,
      )
      .get(tenantId, idempotencyKey);
    return hydrateDelivery(row);
  };

  const getDeliveryById = ({ tenantId, id }) => {
    if (!tenantId || !id) return null;
    const row = db
      .prepare(
        `SELECT id, tenant_id, export_id, target_url, idempotency_key, event_id,
                signature_hex, status, attempt_count, next_retry_at, last_error,
                payload_json, created_at, updated_at
         FROM ${WEBHOOK_DELIVERIES_TABLE}
         WHERE tenant_id = ? AND id = ?
         LIMIT 1`,
      )
      .get(tenantId, id);
    return hydrateDelivery(row);
  };

  /**
   * Persist a durable webhook delivery record in `gods_eye_f07_webhook_deliveries`.
   * Enforces per-tenant idempotency-key uniqueness with zero duplicate side effects.
   * @param {{
   *   id?: string,
   *   tenantId: string,
   *   exportId: string,
   *   targetUrl: string,
   *   idempotencyKey: string,
   *   eventId?: string,
   *   signatureHex?: string | null,
   *   status?: string,
   *   attemptCount?: number,
   *   nextRetryAt?: string | null,
   *   lastError?: string | null,
   *   payload?: unknown,
   *   payloadJson?: string,
   * }} params
   */
  const recordDelivery = ({
    id = crypto.randomUUID(),
    tenantId,
    exportId,
    targetUrl,
    idempotencyKey,
    eventId = crypto.randomUUID(),
    signatureHex = null,
    status = 'pending',
    attemptCount = 1,
    nextRetryAt = null,
    lastError = null,
    payload = {},
    payloadJson,
  }) => {
    if (!tenantId || !exportId || !targetUrl || !idempotencyKey) {
      throw new Error(
        'recordDelivery requires tenantId, exportId, targetUrl, and idempotencyKey',
      );
    }

    const existing = getDeliveryByIdempotencyKey({ tenantId, idempotencyKey });
    if (existing) {
      return existing;
    }

    const now = new Date().toISOString();
    const serializedPayload =
      typeof payloadJson === 'string'
        ? payloadJson
        : JSON.stringify(payload ?? {});

    db.prepare(
      `INSERT OR IGNORE INTO ${WEBHOOK_DELIVERIES_TABLE}
        (id, tenant_id, export_id, target_url, idempotency_key, event_id,
         signature_hex, status, attempt_count, next_retry_at, last_error,
         payload_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      tenantId,
      exportId,
      targetUrl,
      idempotencyKey,
      eventId,
      signatureHex ?? null,
      status,
      Number(attemptCount),
      nextRetryAt ?? null,
      lastError ?? null,
      serializedPayload,
      now,
      now,
    );

    return getDeliveryByIdempotencyKey({ tenantId, idempotencyKey });
  };

  /**
   * Update the status and retry metadata of a persisted webhook delivery row.
   * @param {{
   *   tenantId: string,
   *   id?: string,
   *   idempotencyKey?: string,
   *   status: string,
   *   attemptCount?: number,
   *   nextRetryAt?: string | null,
   *   lastError?: string | null,
   *   signatureHex?: string | null,
   * }} params
   */
  const updateDeliveryStatus = ({
    tenantId,
    id,
    idempotencyKey,
    status,
    attemptCount,
    nextRetryAt,
    lastError,
    signatureHex,
  }) => {
    const existing = id
      ? getDeliveryById({ tenantId, id })
      : getDeliveryByIdempotencyKey({ tenantId, idempotencyKey });

    if (!existing) {
      const err = new Error(
        `Webhook delivery not found: ${id || idempotencyKey || 'unknown'}`,
      );
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const nextStatus = status !== undefined ? status : existing.status;
    const nextAttemptCount =
      attemptCount !== undefined ? Number(attemptCount) : existing.attemptCount;
    const resolvedNextRetryAt =
      nextRetryAt !== undefined ? nextRetryAt : existing.nextRetryAt;
    const resolvedLastError =
      lastError !== undefined ? lastError : existing.lastError;
    const resolvedSignatureHex =
      signatureHex !== undefined ? signatureHex : existing.signatureHex;
    const now = new Date().toISOString();

    db.prepare(
      `UPDATE ${WEBHOOK_DELIVERIES_TABLE}
       SET status = ?,
           attempt_count = ?,
           next_retry_at = ?,
           last_error = ?,
           signature_hex = ?,
           updated_at = ?
       WHERE id = ? AND tenant_id = ?`,
    ).run(
      nextStatus,
      nextAttemptCount,
      resolvedNextRetryAt ?? null,
      resolvedLastError ?? null,
      resolvedSignatureHex ?? null,
      now,
      existing.id,
      tenantId,
    );

    return getDeliveryById({ tenantId, id: existing.id });
  };

  /**
   * List persisted webhook deliveries scoped strictly to a tenant (and optionally an exportId).
   * @param {{ tenantId: string, exportId?: string | null }} params
   */
  const listDeliveries = ({ tenantId, exportId = null }) => {
    if (!tenantId) {
      return [];
    }
    const rows = exportId
      ? db
          .prepare(
            `SELECT id, tenant_id, export_id, target_url, idempotency_key, event_id,
                    signature_hex, status, attempt_count, next_retry_at, last_error,
                    payload_json, created_at, updated_at
             FROM ${WEBHOOK_DELIVERIES_TABLE}
             WHERE tenant_id = ? AND export_id = ?
             ORDER BY created_at DESC, rowid DESC`,
          )
          .all(tenantId, exportId)
      : db
          .prepare(
            `SELECT id, tenant_id, export_id, target_url, idempotency_key, event_id,
                    signature_hex, status, attempt_count, next_retry_at, last_error,
                    payload_json, created_at, updated_at
             FROM ${WEBHOOK_DELIVERIES_TABLE}
             WHERE tenant_id = ?
             ORDER BY created_at DESC, rowid DESC`,
          )
          .all(tenantId);

    return rows.map(hydrateDelivery);
  };

  return {
    featureId: FEATURE_ID,
    tableName: TABLE_NAME,
    webhookDeliveriesTable: WEBHOOK_DELIVERIES_TABLE,
    eventType: EVENT_TYPE,
    create: (params) => repo.create(params),
    getById: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    delete: (params) => {
      if (params?.tenantId && params?.id) {
        db.prepare(
          `DELETE FROM ${WEBHOOK_DELIVERIES_TABLE}
           WHERE tenant_id = ? AND export_id = ?`,
        ).run(params.tenantId, params.id);
      }
      return repo.delete(params);
    },
    getIdempotent: (params) => repo.getIdempotent(params),
    saveIdempotent: (params) => repo.saveIdempotent(params),
    recordUsage: (params) => repo.recordUsage(params),
    getUsageSummary: (params) => repo.getUsageSummary(params),
    listAuditEvents: (params) => repo.listAuditEvents(params),
    recordDelivery,
    getDeliveryByIdempotencyKey,
    updateDeliveryStatus,
    listDeliveries,
  };
}
