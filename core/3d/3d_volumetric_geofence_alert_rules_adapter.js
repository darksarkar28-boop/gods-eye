import { createSqliteRepository } from '../db/sqliteClient.js';
import {
  F03_EVENT_TYPE,
  F03_FEATURE_ID,
  F03_ROUTE_SLUG,
  F03_TABLE_NAME,
} from './3d_volumetric_geofence_alert_rules_schema.js';

/**
 * Create a SQLite-backed persistence adapter for Feature R32-F03
 * ("3D Volumetric Geofence & Alert Rules").
 * Uses real SQLite storage via createSqliteRepository with zero in-memory entity state.
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF03Adapter({ db }) {
  if (!db) {
    throw new Error('createF03Adapter requires a SQLite db instance');
  }

  const repository = createSqliteRepository({
    db,
    tableName: F03_TABLE_NAME,
    featureId: F03_FEATURE_ID,
    eventType: F03_EVENT_TYPE,
  });

  return {
    featureId: F03_FEATURE_ID,
    routeSlug: F03_ROUTE_SLUG,
    eventType: F03_EVENT_TYPE,
    tableName: F03_TABLE_NAME,

    /**
     * Persist a new R32-F03 geofence alert rule record.
     * @param {{ tenantId: string, id?: string, title: string, status?: string, payload: Record<string, unknown>, actorId: string, checksum?: string }} params
     */
    create(params) {
      return repository.create(params);
    },

    /**
     * Fetch a single R32-F03 record scoped by tenantId and id.
     * @param {{ tenantId: string, id: string }} params
     */
    getById(params) {
      return repository.getById(params);
    },

    /**
     * List R32-F03 records scoped by tenantId with optional status filter and pagination.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    list(params) {
      return repository.list(params);
    },

    /**
     * Update an existing R32-F03 record with optimistic locking.
     * @param {{ tenantId: string, id: string, expectedVersion?: number, title?: string, status?: string, payload?: Record<string, unknown>, actorId: string, checksum?: string }} params
     */
    update(params) {
      return repository.update(params);
    },

    /**
     * Delete an R32-F03 record and its audit chain scoped by tenantId.
     * @param {{ tenantId: string, id: string, actorId: string }} params
     */
    delete(params) {
      return repository.delete(params);
    },

    /**
     * Retrieve a previously stored idempotent response for a tenant and key.
     * @param {{ tenantId: string, idempotencyKey?: string }} params
     */
    getIdempotent(params) {
      return repository.getIdempotent(params);
    },

    /**
     * Persist an idempotent response for a tenant and key.
     * @param {{ tenantId: string, idempotencyKey?: string, response: unknown }} params
     */
    saveIdempotent(params) {
      return repository.saveIdempotent(params);
    },

    /**
     * Record a usage and latency entry in the SQLite usage_ledger table.
     * @param {{ tenantId: string, actorId: string, action: string, units?: number, latencyMs?: number, fallbackUsed?: boolean }} params
     */
    recordUsage(params) {
      return repository.recordUsage(params);
    },

    /**
     * Aggregate usage and latency telemetry for a tenant from SQLite.
     * @param {{ tenantId: string }} params
     */
    getUsageSummary(params) {
      return repository.getUsageSummary(params);
    },

    /**
     * List hash-chained CloudEvents audit records for a tenant (optionally for one entity).
     * @param {{ tenantId: string, entityId?: string | null }} params
     */
    listAuditEvents(params) {
      return repository.listAuditEvents(params);
    },
  };
}
