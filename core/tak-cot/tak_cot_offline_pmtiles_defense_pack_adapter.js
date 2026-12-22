/**
 * @fileoverview SQLite persistence adapter for Feature R32-F08
 * ("TAK/CoT & Offline PMTiles Defense Pack").
 * Backed exclusively by SQLite via createSqliteRepository and the
 * `gods_eye_f08_cot_events` table with zero in-memory entity storage.
 */

import crypto from 'node:crypto';
import { createSqliteRepository, sha256Json } from '../db/sqliteClient.js';
import {
  F08_COT_EVENTS_TABLE,
  F08_EVENT_TYPE,
  F08_FEATURE_ID,
  F08_ROUTE_SLUG,
  F08_TABLE_NAME,
} from './tak_cot_offline_pmtiles_defense_pack_schema.js';

/**
 * Compute real SHA-256 hex digest of a UTF-8 string.
 * @param {string} value
 * @returns {string}
 */
function sha256Text(value) {
  return crypto
    .createHash('sha256')
    .update(String(value), 'utf8')
    .digest('hex');
}

/**
 * Create the SQLite repository adapter for Feature R32-F08.
 * Wraps createSqliteRepository bound to table `gods_eye_core_f08_state_f08`
 * and manages normalized CoT XML rows in `gods_eye_f08_cot_events`.
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF08Adapter({ db }) {
  if (!db) {
    throw new Error('createF08Adapter requires a live SQLite db instance');
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS ${F08_COT_EVENTS_TABLE} (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      pack_id TEXT NOT NULL,
      uid TEXT NOT NULL,
      cot_type TEXT NOT NULL,
      how TEXT NOT NULL,
      lat REAL NOT NULL,
      lon REAL NOT NULL,
      hae REAL NOT NULL,
      cot_xml TEXT NOT NULL,
      sha256_digest TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_f08_cot_events_tenant_pack
      ON ${F08_COT_EVENTS_TABLE} (tenant_id, pack_id);
  `);

  const repo = createSqliteRepository({
    db,
    tableName: F08_TABLE_NAME,
    featureId: F08_FEATURE_ID,
    eventType: F08_EVENT_TYPE,
  });

  const deleteCotEventsStmt = db.prepare(
    `DELETE FROM ${F08_COT_EVENTS_TABLE} WHERE tenant_id = ? AND pack_id = ?`,
  );

  const insertCotEventStmt = db.prepare(
    `INSERT INTO ${F08_COT_EVENTS_TABLE}
      (id, tenant_id, pack_id, uid, cot_type, how, lat, lon, hae, cot_xml, sha256_digest, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const listCotEventsByPackStmt = db.prepare(
    `SELECT id, tenant_id, pack_id, uid, cot_type, how, lat, lon, hae, cot_xml, sha256_digest, created_at
     FROM ${F08_COT_EVENTS_TABLE}
     WHERE tenant_id = ? AND pack_id = ?
     ORDER BY created_at ASC, id ASC`,
  );

  const listCotEventsByTenantStmt = db.prepare(
    `SELECT id, tenant_id, pack_id, uid, cot_type, how, lat, lon, hae, cot_xml, sha256_digest, created_at
     FROM ${F08_COT_EVENTS_TABLE}
     WHERE tenant_id = ?
     ORDER BY created_at ASC, id ASC`,
  );

  /**
   * Map a raw SQLite row from `gods_eye_f08_cot_events` into a camelCase domain object.
   * @param {Record<string, unknown>} row
   */
  function mapCotEventRow(row) {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      packId: String(row.pack_id),
      uid: String(row.uid),
      cotType: String(row.cot_type),
      type: String(row.cot_type),
      how: String(row.how),
      lat: Number(row.lat),
      lon: Number(row.lon),
      hae: Number(row.hae),
      cotXml: String(row.cot_xml),
      sha256Digest: String(row.sha256_digest),
      createdAt: String(row.created_at),
    };
  }

  return {
    featureId: F08_FEATURE_ID,
    tableName: F08_TABLE_NAME,
    cotEventsTable: F08_COT_EVENTS_TABLE,
    eventType: F08_EVENT_TYPE,
    routeSlug: F08_ROUTE_SLUG,

    /**
     * Persist a new R32-F08 entity record in SQLite.
     * @param {Parameters<typeof repo.create>[0]} params
     */
    create(params) {
      return repo.create(params);
    },

    /**
     * Fetch a single R32-F08 entity record scoped by tenantId.
     * @param {{ tenantId: string, id: string }} params
     */
    getById(params) {
      return repo.getById(params);
    },

    /**
     * List R32-F08 entity records scoped by tenantId with optional status filter and pagination.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    list(params) {
      return repo.list(params);
    },

    /**
     * Update an existing R32-F08 entity record with optimistic locking.
     * @param {Parameters<typeof repo.update>[0]} params
     */
    update(params) {
      return repo.update(params);
    },

    /**
     * Delete an R32-F08 entity record, its persisted CoT events, and its associated audit entries.
     * @param {{ tenantId: string, id: string, actorId: string }} params
     */
    delete(params) {
      if (params?.tenantId && params?.id) {
        deleteCotEventsStmt.run(params.tenantId, params.id);
      }
      return repo.delete(params);
    },

    /**
     * Replace and persist normalized CoT events for a defense pack in `gods_eye_f08_cot_events`.
     * @param {{ tenantId: string, packId: string, events: Array<Record<string, unknown>> }} params
     * @returns {Array<{
     *   id: string,
     *   tenantId: string,
     *   packId: string,
     *   uid: string,
     *   cotType: string,
     *   type: string,
     *   how: string,
     *   lat: number,
     *   lon: number,
     *   hae: number,
     *   cotXml: string,
     *   sha256Digest: string,
     *   createdAt: string
     * }>}
     */
    saveCotEvents({ tenantId, packId, events = [] }) {
      if (!tenantId || typeof tenantId !== 'string') {
        throw new Error('saveCotEvents requires a valid tenantId');
      }
      if (!packId || typeof packId !== 'string') {
        throw new Error('saveCotEvents requires a valid packId');
      }
      if (!Array.isArray(events)) {
        throw new Error('saveCotEvents requires an events array');
      }

      deleteCotEventsStmt.run(tenantId, packId);

      const saved = [];
      const defaultCreatedAt = new Date().toISOString();
      for (const ev of events) {
        const id =
          typeof ev.id === 'string' && ev.id.trim()
            ? ev.id.trim()
            : `cot_${crypto.randomUUID()}`;
        const uid = String(ev.uid ?? '').trim();
        const cotType = String(
          ev.type ?? ev.cotType ?? ev.cot_type ?? '',
        ).trim();
        const how = String(ev.how ?? 'm-g').trim() || 'm-g';
        const lat = Number(ev.lat ?? ev.point?.lat ?? 0);
        const lon = Number(ev.lon ?? ev.point?.lon ?? 0);
        const hae = Number(ev.hae ?? ev.point?.hae ?? 0);
        const cotXml = String(ev.cotXml ?? ev.cot_xml ?? '');
        const sha256Digest =
          typeof ev.sha256Digest === 'string' && ev.sha256Digest
            ? ev.sha256Digest
            : typeof ev.sha256_digest === 'string' && ev.sha256_digest
              ? ev.sha256_digest
              : cotXml
                ? sha256Text(cotXml)
                : sha256Json({ uid, cotType, how, lat, lon, hae });
        const createdAt = String(
          ev.createdAt ?? ev.created_at ?? ev.time ?? defaultCreatedAt,
        );

        insertCotEventStmt.run(
          id,
          tenantId,
          packId,
          uid,
          cotType,
          how,
          lat,
          lon,
          hae,
          cotXml,
          sha256Digest,
          createdAt,
        );

        saved.push({
          id,
          tenantId,
          packId,
          uid,
          cotType,
          type: cotType,
          how,
          lat,
          lon,
          hae,
          cotXml,
          sha256Digest,
          createdAt,
        });
      }

      return saved;
    },

    /**
     * List persisted CoT events from `gods_eye_f08_cot_events` scoped by tenantId and optional packId.
     * @param {{ tenantId: string, packId?: string | null }} params
     */
    listCotEvents({ tenantId, packId = null }) {
      if (!tenantId || typeof tenantId !== 'string') {
        throw new Error('listCotEvents requires a valid tenantId');
      }
      const rows = packId
        ? listCotEventsByPackStmt.all(tenantId, packId)
        : listCotEventsByTenantStmt.all(tenantId);
      return rows.map(mapCotEventRow);
    },

    /**
     * Look up a previously stored idempotent response in SQLite.
     * @param {{ tenantId: string, idempotencyKey?: string }} params
     */
    getIdempotent(params) {
      return repo.getIdempotent(params);
    },

    /**
     * Persist an idempotent response in SQLite.
     * @param {{ tenantId: string, idempotencyKey?: string, response: unknown }} params
     */
    saveIdempotent(params) {
      return repo.saveIdempotent(params);
    },

    /**
     * Record a usage ledger entry in SQLite.
     * @param {Parameters<typeof repo.recordUsage>[0]} params
     */
    recordUsage(params) {
      return repo.recordUsage(params);
    },

    /**
     * Compute aggregate usage telemetry from the SQLite usage_ledger table.
     * @param {{ tenantId: string }} params
     */
    getUsageSummary(params) {
      return repo.getUsageSummary(params);
    },

    /**
     * List tamper-evident CloudEvents audit rows from SQLite.
     * @param {{ tenantId: string, entityId?: string | null }} params
     */
    listAuditEvents(params) {
      return repo.listAuditEvents(params);
    },

    /**
     * Verify SHA-256 hash chain integrity across stored audit events for a tenant.
     * @param {{ tenantId: string, entityId?: string | null }} params
     * @returns {{ valid: boolean, count: number, brokenAtIndex: number | null }}
     */
    verifyAuditChain({ tenantId, entityId = null }) {
      const events = repo.listAuditEvents({ tenantId, entityId });
      let expectedPrev = entityId ? null : '0'.repeat(64);
      for (let i = 0; i < events.length; i += 1) {
        const item = events[i];
        if (expectedPrev !== null && item.prevHash !== expectedPrev) {
          return { valid: false, count: events.length, brokenAtIndex: i };
        }
        const recomputed = sha256Json({
          prevHash: item.prevHash,
          envelope: item.envelope,
        });
        if (recomputed !== item.eventHash) {
          return { valid: false, count: events.length, brokenAtIndex: i };
        }
        expectedPrev = item.eventHash;
      }
      return { valid: true, count: events.length, brokenAtIndex: null };
    },
  };
}
