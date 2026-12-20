import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F44_TABLE = 'gods_eye_satellite_overpasses_f44';
export const F44_CONJUNCTION_TABLE = 'gods_eye_f44_conjunction_events';
export const F44_CONTRACT = 'internal.core.v1';
export const F44_EVENT_TYPE =
  'com.aether.r32.sgp4_satellite_overpass_conjunction.v1';

export { sha256Json };

export function createF44Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F44_TABLE,
    featureId: 'R32-F44',
    eventType: F44_EVENT_TYPE,
  });

  const insertConjunctionStmt = db.prepare(`
    INSERT INTO ${F44_CONJUNCTION_TABLE} (
      id,
      tenant_id,
      overpass_id,
      norad_id,
      secondary_norad_id,
      tca_iso,
      miss_distance_km,
      max_elevation_deg,
      conjunction_risk,
      checksum,
      computed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listConjunctionsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      overpass_id,
      norad_id,
      secondary_norad_id,
      tca_iso,
      miss_distance_km,
      max_elevation_deg,
      conjunction_risk,
      checksum,
      computed_at
    FROM ${F44_CONJUNCTION_TABLE}
    WHERE tenant_id = ? AND overpass_id = ?
    ORDER BY computed_at DESC, id DESC
    LIMIT ?
  `);

  const deleteConjunctionsByOverpassStmt = db.prepare(`
    DELETE FROM ${F44_CONJUNCTION_TABLE}
    WHERE tenant_id = ? AND overpass_id = ?
  `);

  const countConjunctionsStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM ${F44_CONJUNCTION_TABLE}
    WHERE tenant_id = ?
  `);

  const countOverpassesStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM ${F44_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F44_TABLE,
    conjunctionTable: F44_CONJUNCTION_TABLE,
    contract: F44_CONTRACT,
    eventType: F44_EVENT_TYPE,

    create({ tenantId, actorId, title, status, payload }) {
      return repo.create({ tenantId, actorId, title, status, payload });
    },

    getById({ tenantId, id }) {
      return repo.getById({ tenantId, id });
    },

    list({ tenantId, status, limit, offset }) {
      return repo.list({ tenantId, status, limit, offset });
    },

    update({ tenantId, id, actorId, expectedVersion, title, status, payload }) {
      return repo.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title,
        status,
        payload,
      });
    },

    delete({ tenantId, id, actorId }) {
      return repo.delete({ tenantId, id, actorId });
    },

    getIdempotent({ tenantId, idempotencyKey }) {
      return repo.getIdempotent({ tenantId, idempotencyKey });
    },

    saveIdempotent({ tenantId, idempotencyKey, response }) {
      return repo.saveIdempotent({ tenantId, idempotencyKey, response });
    },

    insertConjunctionEvent({
      id,
      tenantId,
      overpassId,
      noradId,
      secondaryNoradId = null,
      tcaIso,
      missDistanceKm,
      maxElevationDeg,
      conjunctionRisk,
      checksum,
      computedAt,
    }) {
      insertConjunctionStmt.run(
        id,
        tenantId,
        overpassId,
        String(noradId),
        secondaryNoradId === null || secondaryNoradId === undefined
          ? null
          : String(secondaryNoradId),
        tcaIso,
        Number(missDistanceKm),
        Number(maxElevationDeg),
        conjunctionRisk,
        checksum,
        computedAt,
      );

      return {
        id,
        tenantId,
        overpassId,
        noradId: String(noradId),
        secondaryNoradId:
          secondaryNoradId === null || secondaryNoradId === undefined
            ? null
            : String(secondaryNoradId),
        tcaIso,
        missDistanceKm: Number(missDistanceKm),
        maxElevationDeg: Number(maxElevationDeg),
        conjunctionRisk,
        checksum,
        computedAt,
      };
    },

    listConjunctionEvents({ tenantId, overpassId, limit = 50 }) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
      const rows = listConjunctionsStmt.all(tenantId, overpassId, safeLimit);
      return rows.map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        overpassId: row.overpass_id,
        noradId: row.norad_id,
        secondaryNoradId: row.secondary_norad_id,
        tcaIso: row.tca_iso,
        missDistanceKm: row.miss_distance_km,
        maxElevationDeg: row.max_elevation_deg,
        conjunctionRisk: row.conjunction_risk,
        checksum: row.checksum,
        computedAt: row.computed_at,
      }));
    },

    deleteConjunctionEventsByOverpass({ tenantId, overpassId }) {
      const result = deleteConjunctionsByOverpassStmt.run(tenantId, overpassId);
      return { deleted: Number(result?.changes ?? 0) };
    },

    countConjunctionEvents({ tenantId }) {
      const row = countConjunctionsStmt.get(tenantId);
      return Number(row?.count ?? 0);
    },

    countOverpasses({ tenantId }) {
      const row = countOverpassesStmt.get(tenantId);
      return Number(row?.count ?? 0);
    },
  };
}
