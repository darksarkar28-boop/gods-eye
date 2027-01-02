import { randomUUID } from 'node:crypto';
import { createSqliteRepository } from '../db/sqliteClient.js';

export const F06_FEATURE_ID = 'R32-F06';
export const F06_TABLE_NAME = 'gods_eye_core_f06_state_f06';
export const F06_SIGNALS_TABLE = 'gods_eye_rf_signals_f06';
export const F06_EVENT_TYPE =
  'com.aether.r32.rf_jamming_satellite_pass_storm_layers.v1';

/**
 * Create the live SQLite repository adapter for R32-F06
 * (primary state table + indexed RF/Satellite/Storm signal pushdown table).
 * @param {{ db?: import('node:sqlite').DatabaseSync }} [params]
 */
export function createF06Adapter({ db } = {}) {
  const baseRepo = createSqliteRepository({
    db,
    tableName: F06_TABLE_NAME,
    featureId: F06_FEATURE_ID,
    eventType: F06_EVENT_TYPE,
  });

  const liveDb = db || baseRepo.db;

  return {
    ...baseRepo,

    /**
     * Persist normalized RF jamming, satellite pass, and storm signals into SQLite
     * for indexed predicate pushdown queries.
     * @param {{ tenantId: string, signals: Array<object> }} params
     */
    ingestSignals({ tenantId, signals }) {
      if (!Array.isArray(signals) || signals.length === 0) {
        return { inserted: 0, ids: [] };
      }
      const now = new Date().toISOString();
      const stmt = liveDb.prepare(`
        INSERT OR REPLACE INTO ${F06_SIGNALS_TABLE} (
          id, tenant_id, layer_type, h3_cell, rank, severity, bitmask,
          power_dbm, elevation_deg, wind_kt, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      const ids = [];
      for (const sig of signals) {
        const id =
          typeof sig.id === 'string' && sig.id.trim()
            ? sig.id.trim()
            : `sig_${randomUUID().slice(0, 12)}`;
        stmt.run(
          JSON.stringify([tenantId, sig.layer, id]),
          tenantId,
          sig.layer,
          sig.h3Cell,
          Number(sig.rank ?? 1),
          Number(sig.severity ?? 0.5),
          Number(sig.bitmask ?? 7),
          sig.powerDbm !== undefined ? Number(sig.powerDbm) : null,
          sig.elevationDeg !== undefined ? Number(sig.elevationDeg) : null,
          sig.windKt !== undefined ? Number(sig.windKt) : null,
          JSON.stringify({ ...sig.metadata, sourceId: id }),
          now,
        );
        ids.push(id);
      }
      return { inserted: ids.length, ids };
    },

    /**
     * Execute SQL-level predicate pushdown with R22 bitmap intersection on SQLite.
     * @param {{ tenantId: string, layers: string[], r22BitmapMask: number, h3Prefix?: string | null, minSeverity?: number }} params
     */
    querySignalsPushdown({
      tenantId,
      layers,
      r22BitmapMask,
      h3Prefix = null,
      minSeverity = 0,
    }) {
      if (!Array.isArray(layers) || layers.length === 0) return [];
      const placeholders = layers.map(() => '?').join(', ');
      const args = [tenantId, ...layers, r22BitmapMask, minSeverity];
      let sql = `
        SELECT id, layer_type, h3_cell, rank, severity, bitmask,
               power_dbm, elevation_deg, wind_kt, metadata_json, created_at
        FROM ${F06_SIGNALS_TABLE}
        WHERE tenant_id = ?
          AND layer_type IN (${placeholders})
          AND (bitmask & ?) != 0
          AND severity >= ?
      `;
      if (h3Prefix) {
        sql += ' AND h3_cell LIKE ?';
        args.push(`${h3Prefix}%`);
      }
      sql += ' ORDER BY rank ASC, severity DESC LIMIT 5000';

      const rows = liveDb.prepare(sql).all(...args);
      return rows.map((row) => ({
        id: JSON.parse(row.metadata_json || '{}').sourceId ?? row.id,
        layer: row.layer_type,
        h3Cell: row.h3_cell,
        rank: Number(row.rank),
        severity: Number(row.severity),
        bitmask: Number(row.bitmask),
        powerDbm: row.power_dbm !== null ? Number(row.power_dbm) : undefined,
        elevationDeg:
          row.elevation_deg !== null ? Number(row.elevation_deg) : undefined,
        windKt: row.wind_kt !== null ? Number(row.wind_kt) : undefined,
        metadata: JSON.parse(row.metadata_json || '{}'),
        createdAt: row.created_at,
      }));
    },
  };
}
