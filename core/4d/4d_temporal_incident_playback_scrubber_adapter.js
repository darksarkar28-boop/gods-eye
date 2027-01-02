/**
 * SQLite persistence adapter for Feature R32-F02:
 * 4D Temporal Incident Playback Scrubber.
 * @module core/4d/4d_temporal_incident_playback_scrubber_adapter
 */

import { createSqliteRepository } from '../db/sqliteClient.js';
import {
  F02_EVENT_TYPE,
  F02_FEATURE_ID,
  F02_ROUTE_SLUG,
  F02_TABLE_NAME,
} from './4d_temporal_incident_playback_scrubber_schema.js';

/**
 * Create a SQLite-backed persistence adapter for Feature R32-F02.
 * Delegates all entity state, audit events, idempotency keys, and usage ledger
 * writes directly to SQLite with zero in-memory entity storage.
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF02Adapter({ db }) {
  if (!db) {
    throw new Error('createF02Adapter requires a SQLite db instance');
  }

  const repository = createSqliteRepository({
    db,
    tableName: F02_TABLE_NAME,
    featureId: F02_FEATURE_ID,
    eventType: F02_EVENT_TYPE,
  });

  return {
    featureId: F02_FEATURE_ID,
    routeSlug: F02_ROUTE_SLUG,
    eventType: F02_EVENT_TYPE,
    tableName: F02_TABLE_NAME,

    /**
     * Create a persisted R32-F02 entity row and append a hash-chained audit event.
     * @param {{ tenantId: string, id?: string, title: string, status?: string, payload: unknown, actorId: string, checksum?: string }} params
     */
    create(params) {
      return repository.create(params);
    },

    /**
     * Retrieve a single R32-F02 entity scoped by tenantId and id.
     * @param {{ tenantId: string, id: string }} params
     */
    getById(params) {
      return repository.getById(params);
    },

    /**
     * List R32-F02 entities scoped by tenantId with optional status and pagination.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    list(params) {
      return repository.list(params);
    },

    /**
     * Update an existing R32-F02 entity with optimistic locking and audit logging.
     * @param {{ tenantId: string, id: string, expectedVersion?: number, title?: string, status?: string, payload?: unknown, actorId: string, checksum?: string }} params
     */
    update(params) {
      return repository.update(params);
    },

    /**
     * Delete an existing R32-F02 entity and its audit trail for a tenant.
     * @param {{ tenantId: string, id: string, actorId: string }} params
     */
    delete(params) {
      return repository.delete(params);
    },

    /**
     * Look up a cached idempotent response in SQLite.
     * @param {{ tenantId: string, idempotencyKey?: string }} params
     */
    getIdempotent(params) {
      return repository.getIdempotent(params);
    },

    /**
     * Persist an idempotent response in SQLite.
     * @param {{ tenantId: string, idempotencyKey?: string, response: unknown }} params
     */
    saveIdempotent(params) {
      return repository.saveIdempotent(params);
    },

    /**
     * Record a usage ledger entry for R32-F02.
     * @param {{ tenantId: string, actorId: string, action: string, units?: number, latencyMs?: number, fallbackUsed?: boolean }} params
     */
    recordUsage(params) {
      return repository.recordUsage(params);
    },

    /**
     * Retrieve aggregated usage metrics for R32-F02 for a tenant.
     * @param {{ tenantId: string }} params
     */
    getUsageSummary(params) {
      return repository.getUsageSummary(params);
    },

    /**
     * List hash-chained audit events for R32-F02 for a tenant.
     * @param {{ tenantId: string, entityId?: string | null }} params
     */
    listAuditEvents(params) {
      return repository.listAuditEvents(params);
    },
  };
}
