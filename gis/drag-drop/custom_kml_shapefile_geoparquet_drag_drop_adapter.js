import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F71_TABLE = 'gods_eye_gis_imports_f71';
export const F71_JOBS_TABLE = 'gods_eye_f71_gis_parse_jobs';
export const F71_CONTRACT = 'internal.core.v1';
export const F71_EVENT_TYPE =
  'com.aether.r32.custom_kml_shapefile_geoparquet_drag_drop.v1';

/**
 * SQLite persistence adapter for R32-F71 (Custom KML/Shapefile/GeoParquet Drag-Drop).
 */
export function createF71Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F71_TABLE,
    featureId: 'R32-F71',
    eventType: F71_EVENT_TYPE,
  });

  const insertJobStmt = db.prepare(`
    INSERT INTO ${F71_JOBS_TABLE} (
      id,
      tenant_id,
      import_id,
      file_format,
      size_mb,
      source_crs,
      target_crs,
      reprojected,
      client_side_only,
      feature_count,
      parse_ms,
      checksum,
      parsed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listJobsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      import_id,
      file_format,
      size_mb,
      source_crs,
      target_crs,
      reprojected,
      client_side_only,
      feature_count,
      parse_ms,
      checksum,
      parsed_at
    FROM ${F71_JOBS_TABLE}
    WHERE tenant_id = ? AND import_id = ?
    ORDER BY parsed_at DESC
    LIMIT ?
  `);

  const deleteJobsStmt = db.prepare(`
    DELETE FROM ${F71_JOBS_TABLE}
    WHERE tenant_id = ? AND import_id = ?
  `);

  const countJobsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F71_JOBS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F71_TABLE,
    jobsTable: F71_JOBS_TABLE,
    contract: F71_CONTRACT,
    eventType: F71_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteJobsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertParseJob({
      tenantId,
      importId,
      fileFormat,
      sizeMb,
      sourceCrs,
      targetCrs,
      reprojected,
      clientSideOnly,
      featureCount,
      parseMs,
      parsedAt,
    }) {
      const id = `f71_gis_${crypto.randomUUID().slice(0, 12)}`;
      const ts = parsedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        importId,
        fileFormat,
        sizeMb,
        sourceCrs,
        targetCrs,
        reprojected,
        clientSideOnly,
        featureCount,
        parseMs,
        parsedAt: ts,
      });
      insertJobStmt.run(
        id,
        tenantId,
        String(importId || 'default-import'),
        String(fileFormat || 'geoparquet'),
        Number(sizeMb ?? 0),
        String(sourceCrs || 'EPSG:4326'),
        String(targetCrs || 'EPSG:4326'),
        reprojected ? 1 : 0,
        clientSideOnly ? 1 : 0,
        Number(featureCount ?? 0),
        Number(parseMs ?? 0),
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        importId: String(importId || 'default-import'),
        fileFormat: String(fileFormat || 'geoparquet'),
        sizeMb: Number(sizeMb ?? 0),
        sourceCrs: String(sourceCrs || 'EPSG:4326'),
        targetCrs: String(targetCrs || 'EPSG:4326'),
        reprojected: Boolean(reprojected),
        clientSideOnly: Boolean(clientSideOnly),
        featureCount: Number(featureCount ?? 0),
        parseMs: Number(parseMs ?? 0),
        checksum,
        parsedAt: ts,
      };
    },
    listParseJobs(tenantId, importId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listJobsStmt.all(tenantId, importId, safeLimit).map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        importId: row.import_id,
        fileFormat: row.file_format,
        sizeMb: row.size_mb,
        sourceCrs: row.source_crs,
        targetCrs: row.target_crs,
        reprojected: Boolean(row.reprojected),
        clientSideOnly: Boolean(row.client_side_only),
        featureCount: row.feature_count,
        parseMs: row.parse_ms,
        checksum: row.checksum,
        parsedAt: row.parsed_at,
      }));
    },
    countParseJobs(tenantId) {
      const row = countJobsStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },
    recordUsageLedger({
      tenantId,
      actorId,
      action,
      units = 1,
      latencyMs = 0,
      fallbackUsed = false,
    }) {
      repo.recordUsage({
        tenantId,
        actorId,
        action,
        units,
        latencyMs,
        fallbackUsed,
      });
    },
  };
}
