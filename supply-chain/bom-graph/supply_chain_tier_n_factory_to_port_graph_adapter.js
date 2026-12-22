import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F61_TABLE = 'gods_eye_supply_chain_boms_f61';
export const F61_IMPACTS_TABLE = 'gods_eye_f61_bom_impacts';
export const F61_CONTRACT = 'internal.core.v1';
export const F61_EVENT_TYPE =
  'com.aether.r32.supply_chain_tier_n_factory_to_port_graph.v1';

/**
 * SQLite persistence adapter for R32-F61 (Supply-Chain Tier-N Factory-to-Port Graph).
 */
export function createF61Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F61_TABLE,
    featureId: 'R32-F61',
    eventType: F61_EVENT_TYPE,
  });

  const insertImpactStmt = db.prepare(`
    INSERT INTO ${F61_IMPACTS_TABLE} (
      id,
      tenant_id,
      bom_id,
      disrupted_node_id,
      tier_depth,
      sku_count_impacted,
      affected_ports_json,
      inferred_suppliers_json,
      dag_valid,
      impact_score,
      checksum,
      computed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listImpactsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      bom_id,
      disrupted_node_id,
      tier_depth,
      sku_count_impacted,
      affected_ports_json,
      inferred_suppliers_json,
      dag_valid,
      impact_score,
      checksum,
      computed_at
    FROM ${F61_IMPACTS_TABLE}
    WHERE tenant_id = ? AND bom_id = ?
    ORDER BY computed_at DESC
    LIMIT ?
  `);

  const deleteImpactsStmt = db.prepare(`
    DELETE FROM ${F61_IMPACTS_TABLE}
    WHERE tenant_id = ? AND bom_id = ?
  `);

  const countImpactsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F61_IMPACTS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F61_TABLE,
    impactsTable: F61_IMPACTS_TABLE,
    contract: F61_CONTRACT,
    eventType: F61_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteImpactsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertImpact({
      tenantId,
      bomId,
      disruptedNodeId,
      tierDepth,
      skuCountImpacted,
      affectedPorts,
      inferredSuppliers,
      dagValid,
      impactScore,
      computedAt,
    }) {
      const id = `f61_imp_${crypto.randomUUID().slice(0, 12)}`;
      const ts = computedAt || new Date().toISOString();
      const portsArr = Array.isArray(affectedPorts) ? affectedPorts : [];
      const inferredArr = Array.isArray(inferredSuppliers)
        ? inferredSuppliers
        : [];
      const checksum = sha256Json({
        id,
        tenantId,
        bomId,
        disruptedNodeId,
        tierDepth,
        skuCountImpacted,
        affectedPorts: portsArr,
        inferredSuppliers: inferredArr,
        dagValid,
        impactScore,
        computedAt: ts,
      });
      insertImpactStmt.run(
        id,
        tenantId,
        String(bomId || 'unknown-bom'),
        String(disruptedNodeId || 'unknown-node'),
        Number(tierDepth ?? 1),
        Number(skuCountImpacted ?? 0),
        JSON.stringify(portsArr),
        JSON.stringify(inferredArr),
        dagValid ? 1 : 0,
        Number(impactScore ?? 0),
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        bomId: String(bomId || 'unknown-bom'),
        disruptedNodeId: String(disruptedNodeId || 'unknown-node'),
        tierDepth: Number(tierDepth ?? 1),
        skuCountImpacted: Number(skuCountImpacted ?? 0),
        affectedPorts: portsArr,
        inferredSuppliers: inferredArr,
        dagValid: Boolean(dagValid),
        impactScore: Number(impactScore ?? 0),
        checksum,
        computedAt: ts,
      };
    },
    listImpacts(tenantId, bomId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listImpactsStmt.all(tenantId, bomId, safeLimit).map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        bomId: row.bom_id,
        disruptedNodeId: row.disrupted_node_id,
        tierDepth: row.tier_depth,
        skuCountImpacted: row.sku_count_impacted,
        affectedPorts: JSON.parse(row.affected_ports_json || '[]'),
        inferredSuppliers: JSON.parse(row.inferred_suppliers_json || '[]'),
        dagValid: Boolean(row.dag_valid),
        impactScore: row.impact_score,
        checksum: row.checksum,
        computedAt: row.computed_at,
      }));
    },
    countImpacts(tenantId) {
      const row = countImpactsStmt.get(tenantId);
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
