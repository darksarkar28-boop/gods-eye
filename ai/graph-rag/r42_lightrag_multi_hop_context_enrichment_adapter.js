import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F28_TABLE = 'gods_eye_graph_sync_entities_f28';
export const F28_CONTRACT = 'contracts.rag.graph.http.v1';
export const F28_EVENT_TYPE =
  'com.aether.r32.r42_lightrag_multi_hop_context_enrichment.v1';

/**
 * Hydrate a row from gods_eye_f28_graph_nodes.
 * @param {object | undefined} row
 */
function hydrateNode(row) {
  if (!row) return null;
  return {
    tenantId: row.tenant_id,
    graphId: row.graph_id,
    nodeId: row.node_id,
    label: row.label,
    entityType: row.entity_type,
    properties: JSON.parse(row.properties_json || '{}'),
    tokens: JSON.parse(row.tokens_json || '[]'),
    checksum: row.checksum,
    updatedAt: row.updated_at,
  };
}

/**
 * Hydrate a row from gods_eye_f28_graph_edges.
 * @param {object | undefined} row
 */
function hydrateEdge(row) {
  if (!row) return null;
  return {
    tenantId: row.tenant_id,
    graphId: row.graph_id,
    edgeId: row.edge_id,
    sourceNodeId: row.source_node_id,
    targetNodeId: row.target_node_id,
    relation: row.relation,
    weight: Number(row.weight),
    properties: JSON.parse(row.properties_json || '{}'),
    createdAt: row.created_at,
  };
}

/**
 * Layer 1 SQLite adapter for R32-F28 (R42 LightRAG Multi-Hop Context Enrichment).
 * All graph nodes, edges, and sync entities are persisted strictly in SQLite.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF28Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F28_TABLE,
    featureId: 'R32-F28',
    eventType: F28_EVENT_TYPE,
  });

  const upsertNodeStmt = db.prepare(
    `INSERT INTO gods_eye_f28_graph_nodes
      (tenant_id, graph_id, node_id, label, entity_type, properties_json, tokens_json, checksum, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, graph_id, node_id) DO UPDATE SET
       label = excluded.label,
       entity_type = excluded.entity_type,
       properties_json = excluded.properties_json,
       tokens_json = excluded.tokens_json,
       checksum = excluded.checksum,
       updated_at = excluded.updated_at`,
  );

  const upsertEdgeStmt = db.prepare(
    `INSERT INTO gods_eye_f28_graph_edges
      (tenant_id, graph_id, edge_id, source_node_id, target_node_id, relation, weight, properties_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, graph_id, edge_id) DO UPDATE SET
       source_node_id = excluded.source_node_id,
       target_node_id = excluded.target_node_id,
       relation = excluded.relation,
       weight = excluded.weight,
       properties_json = excluded.properties_json,
       created_at = excluded.created_at`,
  );

  const listNodesStmt = db.prepare(
    `SELECT * FROM gods_eye_f28_graph_nodes
     WHERE tenant_id = ? AND graph_id = ?
     ORDER BY node_id ASC`,
  );

  const listEdgesStmt = db.prepare(
    `SELECT * FROM gods_eye_f28_graph_edges
     WHERE tenant_id = ? AND graph_id = ?
     ORDER BY edge_id ASC`,
  );

  const deleteNodesStmt = db.prepare(
    `DELETE FROM gods_eye_f28_graph_nodes
     WHERE tenant_id = ? AND graph_id = ?`,
  );

  const deleteEdgesStmt = db.prepare(
    `DELETE FROM gods_eye_f28_graph_edges
     WHERE tenant_id = ? AND graph_id = ?`,
  );

  const countNodesStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM gods_eye_f28_graph_nodes WHERE tenant_id = ?`,
  );

  const countEdgesStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM gods_eye_f28_graph_edges WHERE tenant_id = ?`,
  );

  return {
    repo,
    sha256Json,

    upsertNode({
      tenantId,
      graphId,
      nodeId,
      label,
      entityType,
      properties = {},
      tokens = [],
      checksum,
      updatedAt = new Date().toISOString(),
    }) {
      upsertNodeStmt.run(
        tenantId,
        graphId,
        nodeId,
        label,
        entityType,
        JSON.stringify(properties),
        JSON.stringify(tokens),
        checksum,
        updatedAt,
      );
      return {
        tenantId,
        graphId,
        nodeId,
        label,
        entityType,
        properties,
        tokens,
        checksum,
        updatedAt,
      };
    },

    upsertEdge({
      tenantId,
      graphId,
      edgeId,
      sourceNodeId,
      targetNodeId,
      relation,
      weight = 1.0,
      properties = {},
      createdAt = new Date().toISOString(),
    }) {
      upsertEdgeStmt.run(
        tenantId,
        graphId,
        edgeId,
        sourceNodeId,
        targetNodeId,
        relation,
        weight,
        JSON.stringify(properties),
        createdAt,
      );
      return {
        tenantId,
        graphId,
        edgeId,
        sourceNodeId,
        targetNodeId,
        relation,
        weight,
        properties,
        createdAt,
      };
    },

    listNodes({ tenantId, graphId }) {
      return listNodesStmt.all(tenantId, graphId).map(hydrateNode);
    },

    listEdges({ tenantId, graphId }) {
      return listEdgesStmt.all(tenantId, graphId).map(hydrateEdge);
    },

    getNeighborEdges({ tenantId, graphId, nodeIds }) {
      if (!nodeIds || nodeIds.length === 0) return [];
      const placeholders = nodeIds.map(() => '?').join(', ');
      const stmt = db.prepare(
        `SELECT * FROM gods_eye_f28_graph_edges
         WHERE tenant_id = ? AND graph_id = ?
           AND (source_node_id IN (${placeholders}) OR target_node_id IN (${placeholders}))`,
      );
      return stmt
        .all(tenantId, graphId, ...nodeIds, ...nodeIds)
        .map(hydrateEdge);
    },

    getNodesByIds({ tenantId, graphId, nodeIds }) {
      if (!nodeIds || nodeIds.length === 0) return [];
      const placeholders = nodeIds.map(() => '?').join(', ');
      const stmt = db.prepare(
        `SELECT * FROM gods_eye_f28_graph_nodes
         WHERE tenant_id = ? AND graph_id = ? AND node_id IN (${placeholders})`,
      );
      return stmt.all(tenantId, graphId, ...nodeIds).map(hydrateNode);
    },

    deleteGraphData({ tenantId, graphId }) {
      const edgesRes = deleteEdgesStmt.run(tenantId, graphId);
      const nodesRes = deleteNodesStmt.run(tenantId, graphId);
      return {
        nodesDeleted: Number(nodesRes.changes || 0),
        edgesDeleted: Number(edgesRes.changes || 0),
      };
    },

    getCounts({ tenantId }) {
      const nodeRow = countNodesStmt.get(tenantId);
      const edgeRow = countEdgesStmt.get(tenantId);
      return {
        nodeCount: Number(nodeRow?.cnt || 0),
        edgeCount: Number(edgeRow?.cnt || 0),
      };
    },
  };
}
