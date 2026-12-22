import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F64_TABLE = 'gods_eye_mcp_geoint_servers_f64';
export const F64_INVOCATIONS_TABLE = 'gods_eye_f64_tool_invocations';
export const F64_CONTRACT = 'internal.core.v1';
export const F64_EVENT_TYPE =
  'com.aether.r32.mcp_geospatial_intelligence_tool_server.v1';

/**
 * SQLite persistence adapter for R32-F64 (MCP Geospatial-Intelligence Tool Server).
 */
export function createF64Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F64_TABLE,
    featureId: 'R32-F64',
    eventType: F64_EVENT_TYPE,
  });

  const insertInvocationStmt = db.prepare(`
    INSERT INTO ${F64_INVOCATIONS_TABLE} (
      id,
      tenant_id,
      server_id,
      tool_name,
      aoi_scope,
      aoi_authorized,
      result_count,
      latency_ms,
      checksum,
      invoked_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listInvocationsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      server_id,
      tool_name,
      aoi_scope,
      aoi_authorized,
      result_count,
      latency_ms,
      checksum,
      invoked_at
    FROM ${F64_INVOCATIONS_TABLE}
    WHERE tenant_id = ? AND server_id = ?
    ORDER BY invoked_at DESC
    LIMIT ?
  `);

  const deleteInvocationsStmt = db.prepare(`
    DELETE FROM ${F64_INVOCATIONS_TABLE}
    WHERE tenant_id = ? AND server_id = ?
  `);

  const countInvocationsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F64_INVOCATIONS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F64_TABLE,
    invocationsTable: F64_INVOCATIONS_TABLE,
    contract: F64_CONTRACT,
    eventType: F64_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteInvocationsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertInvocation({
      tenantId,
      serverId,
      toolName,
      aoiScope,
      aoiAuthorized,
      resultCount,
      latencyMs,
      invokedAt,
    }) {
      const id = `f64_inv_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || 'default');
      const safeServerId = String(serverId || '');
      const safeToolName = String(toolName || '');
      const safeAoiScope = String(aoiScope || '*');
      const safeAoiAuthorized = aoiAuthorized ? 1 : 0;
      const safeResultCount = Number.isFinite(Number(resultCount))
        ? Math.max(0, Math.round(Number(resultCount)))
        : 0;
      const safeLatencyMs = Number.isFinite(Number(latencyMs))
        ? Number(latencyMs)
        : 0;
      const ts = invokedAt || new Date().toISOString();

      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        serverId: safeServerId,
        toolName: safeToolName,
        aoiScope: safeAoiScope,
        aoiAuthorized: Boolean(safeAoiAuthorized),
        resultCount: safeResultCount,
        latencyMs: safeLatencyMs,
        invokedAt: ts,
      });

      insertInvocationStmt.run(
        id,
        safeTenantId,
        safeServerId,
        safeToolName,
        safeAoiScope,
        safeAoiAuthorized,
        safeResultCount,
        safeLatencyMs,
        checksum,
        ts,
      );

      return {
        id,
        tenantId: safeTenantId,
        serverId: safeServerId,
        toolName: safeToolName,
        aoiScope: safeAoiScope,
        aoiAuthorized: Boolean(safeAoiAuthorized),
        resultCount: safeResultCount,
        latencyMs: safeLatencyMs,
        checksum,
        invokedAt: ts,
      };
    },
    listInvocations(tenantId, serverId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listInvocationsStmt
        .all(tenantId, serverId, safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          serverId: row.server_id,
          toolName: row.tool_name,
          aoiScope: row.aoi_scope,
          aoiAuthorized: Boolean(row.aoi_authorized),
          resultCount: row.result_count,
          latencyMs: row.latency_ms,
          checksum: row.checksum,
          invokedAt: row.invoked_at,
        }));
    },
    countInvocations(tenantId) {
      const row = countInvocationsStmt.get(tenantId);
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
