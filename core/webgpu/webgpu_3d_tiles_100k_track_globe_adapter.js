import { createSqliteRepository } from '../db/sqliteClient.js';

export const F01_FEATURE_ID = 'R32-F01';
export const F01_TABLE_NAME = 'gods_eye_core_f01_state_f01';
export const F01_EVENT_TYPE =
  'com.aether.r32.webgpu_3d_tiles_100k_track_globe.v1';

/**
 * Create the live SQLite persistence adapter for R32-F01.
 * Zero in-memory Map/array fallback: every state mutation persists to SQLite.
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF01Adapter({ db }) {
  if (!db) {
    throw new Error('createF01Adapter requires a live SQLite DatabaseSync db');
  }
  return createSqliteRepository({
    db,
    tableName: F01_TABLE_NAME,
    featureId: F01_FEATURE_ID,
    eventType: F01_EVENT_TYPE,
  });
}
