/**
 * SQLite persistence adapter for Feature R32-F05: OSINT Entity & Sanctions Graph (R42).
 * Uses real SQLite persistence with zero in-memory entity state storage.
 * @module core/osint/osint_entity_sanctions_graph_r42_adapter
 */

import { createSqliteRepository } from '../db/sqliteClient.js';
import {
  F05_EVENT_TYPE,
  F05_FEATURE_ID,
  F05_ROUTE_SLUG,
  F05_TABLE_NAME,
} from './osint_entity_sanctions_graph_r42_schema.js';

/**
 * Create a SQLite-backed persistence adapter for Feature R32-F05.
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 * @returns {{
 *   featureId: string,
 *   tableName: string,
 *   eventType: string,
 *   routeSlug: string,
 *   getIdempotent: Function,
 *   saveIdempotent: Function,
 *   recordUsage: Function,
 *   getUsageSummary: Function,
 *   create: Function,
 *   getById: Function,
 *   list: Function,
 *   update: Function,
 *   delete: Function,
 *   listAuditEvents: Function,
 * }}
 */
export function createF05Adapter({ db }) {
  if (!db) {
    throw new Error('createF05Adapter requires a valid SQLite db instance');
  }

  const repository = createSqliteRepository({
    db,
    tableName: F05_TABLE_NAME,
    featureId: F05_FEATURE_ID,
    eventType: F05_EVENT_TYPE,
  });

  return {
    featureId: F05_FEATURE_ID,
    tableName: F05_TABLE_NAME,
    eventType: F05_EVENT_TYPE,
    routeSlug: F05_ROUTE_SLUG,
    getIdempotent: (args) => repository.getIdempotent(args),
    saveIdempotent: (args) => repository.saveIdempotent(args),
    recordUsage: (args) => repository.recordUsage(args),
    getUsageSummary: (args) => repository.getUsageSummary(args),
    create: (args) => repository.create(args),
    getById: (args) => repository.getById(args),
    list: (args) => repository.list(args),
    update: (args) => repository.update(args),
    delete: (args) => repository.delete(args),
    listAuditEvents: (args) => repository.listAuditEvents(args),
  };
}
