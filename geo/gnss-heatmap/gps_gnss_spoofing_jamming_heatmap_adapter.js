import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F42_TABLE = 'gods_eye_gnss_spoofing_cells_f42';
export const F42_SAMPLES_TABLE = 'gods_eye_f42_h3_interference_samples';
export const F42_CONTRACT = 'internal.core.v1';
export const F42_EVENT_TYPE =
  'com.aether.r32.gps_gnss_spoofing_jamming_heatmap.v1';

/**
 * Create SQLite persistence adapter for R32-F42 (GPS/GNSS Spoofing & Jamming Heatmap).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF42Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F42_TABLE,
    featureId: 'R32-F42',
    eventType: F42_EVENT_TYPE,
  });

  const hydrateSample = (row) => {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      cellId: row.cell_id,
      h3Index: row.h3_index,
      nicScore: row.nic_score,
      nacpScore: row.nacp_score,
      aisJumpKm: row.ais_jump_km,
      severity: row.severity,
      sampleCount: row.sample_count,
      checksum: row.checksum,
      sampledAt: row.sampled_at,
    };
  };

  return {
    contract: F42_CONTRACT,
    eventType: F42_EVENT_TYPE,
    tableName: F42_TABLE,
    samplesTableName: F42_SAMPLES_TABLE,
    repo,

    create(params) {
      return repo.create(params);
    },

    getById(params) {
      return repo.getById(params);
    },

    list(params) {
      return repo.list(params);
    },

    update(params) {
      return repo.update(params);
    },

    delete(params) {
      return repo.delete(params);
    },

    getIdempotent(params) {
      return repo.getIdempotent(params);
    },

    saveIdempotent(params) {
      return repo.saveIdempotent(params);
    },

    insertSample({
      tenantId,
      cellId,
      h3Index,
      feederHash,
      nicScore,
      nacpScore,
      aisJumpKm,
      severity,
      sampleCount = 1,
      sampledAt,
    }) {
      const id = `smp_${crypto.randomUUID()}`;
      const ts = sampledAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        cellId,
        h3Index,
        feederHash,
        nicScore,
        nacpScore,
        aisJumpKm,
        severity,
        sampleCount,
        sampledAt: ts,
      });

      db.prepare(
        `INSERT INTO ${F42_SAMPLES_TABLE}
          (id, tenant_id, cell_id, h3_index, feeder_hash, nic_score, nacp_score, ais_jump_km, severity, sample_count, checksum, sampled_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        tenantId,
        cellId,
        h3Index,
        feederHash,
        nicScore,
        nacpScore,
        aisJumpKm,
        severity,
        sampleCount,
        checksum,
        ts,
      );

      return {
        id,
        tenantId,
        cellId,
        h3Index,
        nicScore,
        nacpScore,
        aisJumpKm,
        severity,
        sampleCount,
        checksum,
        sampledAt: ts,
      };
    },

    listSamples({ tenantId, cellId, limit = 50 }) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      const rows = cellId
        ? db
            .prepare(
              `SELECT * FROM ${F42_SAMPLES_TABLE}
               WHERE tenant_id = ? AND cell_id = ?
               ORDER BY sampled_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(tenantId, cellId, safeLimit)
        : db
            .prepare(
              `SELECT * FROM ${F42_SAMPLES_TABLE}
               WHERE tenant_id = ?
               ORDER BY sampled_at DESC, rowid DESC
               LIMIT ?`,
            )
            .all(tenantId, safeLimit);
      return rows.map(hydrateSample);
    },

    deleteSamplesByCell({ tenantId, cellId }) {
      const info = db
        .prepare(
          `DELETE FROM ${F42_SAMPLES_TABLE}
           WHERE tenant_id = ? AND cell_id = ?`,
        )
        .run(tenantId, cellId);
      return Number(info?.changes || 0);
    },

    recent(tenantId, since, until) {
      // One vote per authenticated feeder per H3 index, even when a feeder
      // submits several batches or reports through more than one collection.
      return db
        .prepare(
          `SELECT * FROM (
        SELECT s.h3_index, s.sampled_at, s.severity,
        row_number() OVER (PARTITION BY s.h3_index, s.feeder_hash ORDER BY s.sampled_at DESC, s.rowid DESC) AS rank
        FROM ${F42_SAMPLES_TABLE} s JOIN ${F42_TABLE} c
        ON c.tenant_id=s.tenant_id AND c.id=s.cell_id
        WHERE s.tenant_id=? AND c.status='active' AND s.feeder_hash IS NOT NULL
          AND s.sampled_at>? AND s.sampled_at<=?
      ) WHERE rank=1 ORDER BY sampled_at DESC`,
        )
        .all(tenantId, since, until);
    },
    countSamples({ tenantId }) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS total FROM ${F42_SAMPLES_TABLE}
           WHERE tenant_id = ?`,
        )
        .get(tenantId);
      return Number(row?.total || 0);
    },
  };
}
