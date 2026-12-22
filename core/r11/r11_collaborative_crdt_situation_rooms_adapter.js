import { createSqliteRepository } from '../db/sqliteClient.js';
import {
  EVENT_TYPE,
  FEATURE_ID,
  ROUTE_SLUG,
  TABLE_NAME,
} from './r11_collaborative_crdt_situation_rooms_schema.js';

/**
 * Create the SQLite persistence adapter for Feature R32-F04
 * ("R11 Collaborative CRDT Situation Rooms").
 * Wraps createSqliteRepository with zero in-memory entity storage.
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF04Adapter({ db }) {
  if (!db) {
    throw new Error(
      'createF04Adapter requires a live SQLite database instance (db)',
    );
  }

  const repository = createSqliteRepository({
    db,
    tableName: TABLE_NAME,
    featureId: FEATURE_ID,
    eventType: EVENT_TYPE,
  });

  return {
    featureId: FEATURE_ID,
    routeSlug: ROUTE_SLUG,
    eventType: EVENT_TYPE,
    tableName: TABLE_NAME,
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
