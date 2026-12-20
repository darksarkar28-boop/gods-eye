import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F49_TABLE = 'gods_eye_ubo_graphs_f49';
export const F49_CONTRACT = 'internal.core.v1';
export const F49_EVENT_TYPE =
  'com.aether.r32.r42_vessel_tail_beneficial_ownership_graph.v1';

const EDGES_TABLE = 'gods_eye_f49_ownership_edges';

/**
 * Layer 1 SQLite persistence adapter for R32-F49
 * (R42 Vessel/Tail Beneficial-Ownership Graph).
 */
export function createF49Adapter(db) {
  if (!db) throw new Error('createF49Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F49_TABLE,
    featureId: 'R32-F49',
    eventType: F49_EVENT_TYPE,
  });

  const insertEdgeStmt = db.prepare(`
    INSERT INTO ${EDGES_TABLE} (
      id, tenant_id, graph_id, source_entity, target_entity, hop_depth,
      ownership_pct, sanctions_hit, registry_source, checksum, resolved_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listEdgesStmt = db.prepare(`
    SELECT id, tenant_id, graph_id, source_entity, target_entity, hop_depth,
           ownership_pct, sanctions_hit, registry_source, checksum, resolved_at
    FROM ${EDGES_TABLE}
    WHERE tenant_id = ? AND graph_id = ?
    ORDER BY hop_depth ASC, resolved_at DESC
    LIMIT ?
  `);

  const deleteEdgesStmt = db.prepare(`
    DELETE FROM ${EDGES_TABLE} WHERE tenant_id = ? AND graph_id = ?
  `);

  const countEdgesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${EDGES_TABLE} WHERE tenant_id = ?
  `);

  const countSanctionsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${EDGES_TABLE}
    WHERE tenant_id = ? AND sanctions_hit = 1
  `);

  function mapEdgeRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      graphId: row.graph_id,
      sourceEntity: row.source_entity,
      targetEntity: row.target_entity,
      hopDepth: Number(row.hop_depth),
      ownershipPct: Number(row.ownership_pct),
      sanctionsHit: Boolean(row.sanctions_hit),
      registrySource: row.registry_source,
      checksum: row.checksum,
      resolvedAt: row.resolved_at,
    };
  }

  return {
    repo,

    insertEdge(tenantId, edge) {
      const id = `edge_${crypto.randomBytes(8).toString('hex')}`;
      const resolvedAt = edge.resolvedAt || new Date().toISOString();
      const hopDepth = Number(edge.hopDepth ?? 1);
      const ownershipPct = Number(edge.ownershipPct ?? 0);
      const sanctionsHit = Boolean(edge.sanctionsHit);
      const registrySource = String(edge.registrySource || 'opensanctions');
      const checksum = sha256Json({
        id,
        tenantId,
        graphId: edge.graphId,
        sourceEntity: edge.sourceEntity,
        targetEntity: edge.targetEntity,
        hopDepth,
        ownershipPct,
        sanctionsHit,
        registrySource,
        resolvedAt,
      });
      insertEdgeStmt.run(
        id,
        tenantId,
        edge.graphId,
        edge.sourceEntity,
        edge.targetEntity,
        hopDepth,
        ownershipPct,
        sanctionsHit ? 1 : 0,
        registrySource,
        checksum,
        resolvedAt,
      );
      return {
        id,
        tenantId,
        graphId: edge.graphId,
        sourceEntity: edge.sourceEntity,
        targetEntity: edge.targetEntity,
        hopDepth,
        ownershipPct,
        sanctionsHit,
        registrySource,
        checksum,
        resolvedAt,
      };
    },

    listEdges(tenantId, graphId, limit = 100) {
      return listEdgesStmt.all(tenantId, graphId, limit).map(mapEdgeRow);
    },

    deleteEdgesForGraph(tenantId, graphId) {
      deleteEdgesStmt.run(tenantId, graphId);
    },

    countEdges(tenantId) {
      return Number(countEdgesStmt.get(tenantId)?.cnt ?? 0);
    },

    countSanctionsHits(tenantId) {
      return Number(countSanctionsStmt.get(tenantId)?.cnt ?? 0);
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
