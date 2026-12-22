import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F57_TABLE = 'gods_eye_nl_geo_queries_f57';
export const F57_COMPILED_TABLE = 'gods_eye_f57_compiled_queries';
export const F57_CONTRACT = 'internal.core.v1';
export const F57_EVENT_TYPE =
  'com.aether.r32.natural_language_geospatial_query_bar.v1';

/**
 * SQLite persistence adapter for R32-F57 (Natural-Language Geospatial Query Bar).
 */
export function createF57Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F57_TABLE,
    featureId: 'R32-F57',
    eventType: F57_EVENT_TYPE,
  });

  const insertCompilationStmt = db.prepare(`
    INSERT INTO ${F57_COMPILED_TABLE} (
      id,
      tenant_id,
      query_profile_id,
      nl_prompt,
      compiled_sql,
      ast_valid,
      read_only_enforced,
      row_limit,
      spatial_region,
      estimated_latency_ms,
      checksum,
      compiled_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listCompilationsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      query_profile_id,
      nl_prompt,
      compiled_sql,
      ast_valid,
      read_only_enforced,
      row_limit,
      spatial_region,
      estimated_latency_ms,
      checksum,
      compiled_at
    FROM ${F57_COMPILED_TABLE}
    WHERE tenant_id = ? AND query_profile_id = ?
    ORDER BY compiled_at DESC
    LIMIT ?
  `);

  const deleteCompilationsStmt = db.prepare(`
    DELETE FROM ${F57_COMPILED_TABLE}
    WHERE tenant_id = ? AND query_profile_id = ?
  `);

  const countCompilationsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F57_COMPILED_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F57_TABLE,
    compiledTable: F57_COMPILED_TABLE,
    contract: F57_CONTRACT,
    eventType: F57_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteCompilationsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertCompilation({
      tenantId,
      queryProfileId,
      nlPrompt,
      compiledSql,
      astValid,
      readOnlyEnforced,
      rowLimit,
      spatialRegion,
      estimatedLatencyMs,
      compiledAt,
    }) {
      const id = `f57_cmp_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || '');
      const safeQueryProfileId = String(queryProfileId || '');
      const safeNlPrompt = String(nlPrompt || '');
      const safeCompiledSql = String(compiledSql || '');
      const safeAstValid = Boolean(astValid);
      const safeReadOnlyEnforced = Boolean(readOnlyEnforced);
      const safeRowLimit = Number.isFinite(Number(rowLimit))
        ? Math.min(Math.max(Math.trunc(Number(rowLimit)), 1), 1000)
        : 250;
      const safeSpatialRegion = String(spatialRegion || 'global');
      const safeEstimatedLatencyMs = Number.isFinite(Number(estimatedLatencyMs))
        ? Math.max(0, Number(estimatedLatencyMs))
        : 0;
      const ts = compiledAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        queryProfileId: safeQueryProfileId,
        nlPrompt: safeNlPrompt,
        compiledSql: safeCompiledSql,
        astValid: safeAstValid,
        readOnlyEnforced: safeReadOnlyEnforced,
        rowLimit: safeRowLimit,
        spatialRegion: safeSpatialRegion,
        estimatedLatencyMs: safeEstimatedLatencyMs,
        compiledAt: ts,
      });
      insertCompilationStmt.run(
        id,
        safeTenantId,
        safeQueryProfileId,
        safeNlPrompt,
        safeCompiledSql,
        safeAstValid ? 1 : 0,
        safeReadOnlyEnforced ? 1 : 0,
        safeRowLimit,
        safeSpatialRegion,
        safeEstimatedLatencyMs,
        checksum,
        ts,
      );
      return {
        id,
        tenantId: safeTenantId,
        queryProfileId: safeQueryProfileId,
        nlPrompt: safeNlPrompt,
        compiledSql: safeCompiledSql,
        astValid: safeAstValid,
        readOnlyEnforced: safeReadOnlyEnforced,
        rowLimit: safeRowLimit,
        spatialRegion: safeSpatialRegion,
        estimatedLatencyMs: safeEstimatedLatencyMs,
        checksum,
        compiledAt: ts,
      };
    },
    listCompilations(tenantId, queryProfileId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listCompilationsStmt
        .all(tenantId, queryProfileId, safeLimit)
        .map((r) => ({
          id: r.id,
          tenantId: r.tenant_id,
          queryProfileId: r.query_profile_id,
          nlPrompt: r.nl_prompt,
          compiledSql: r.compiled_sql,
          astValid: Boolean(r.ast_valid),
          readOnlyEnforced: Boolean(r.read_only_enforced),
          rowLimit: r.row_limit,
          spatialRegion: r.spatial_region,
          estimatedLatencyMs: r.estimated_latency_ms,
          checksum: r.checksum,
          compiledAt: r.compiled_at,
        }));
    },
    countCompilations(tenantId) {
      const row = countCompilationsStmt.get(tenantId);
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
