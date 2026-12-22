import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F80_TABLE = 'gods_eye_autonomous_nl_f80';
export const F80_PLANS_TABLE = 'gods_eye_f80_execution_plans';
export const F80_CONTRACT = 'internal.core.v1';
export const F80_EVENT_TYPE =
  'com.aether.r32.autonomous_natural_language_ai_execution.v1';

export function createF80Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F80_TABLE,
    featureId: 'R32-F80',
    eventType: F80_EVENT_TYPE,
  });

  const insertStmt = db.prepare(`
    INSERT INTO ${F80_PLANS_TABLE} (
      id, tenant_id, session_id, nl_prompt, mcp_tools_json,
      dag_order_json, guardrail_status, execution_sig, checksum, executed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listStmt = db.prepare(`
    SELECT id, tenant_id, session_id, nl_prompt, mcp_tools_json,
           dag_order_json, guardrail_status, execution_sig, checksum, executed_at
    FROM ${F80_PLANS_TABLE}
    WHERE tenant_id = ? AND session_id = ?
    ORDER BY executed_at DESC
    LIMIT ?
  `);

  const deleteStmt = db.prepare(`
    DELETE FROM ${F80_PLANS_TABLE} WHERE tenant_id = ? AND session_id = ?
  `);

  const countStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${F80_PLANS_TABLE} WHERE tenant_id = ?
  `);

  return {
    table: F80_TABLE,
    plansTable: F80_PLANS_TABLE,
    contract: F80_CONTRACT,
    eventType: F80_EVENT_TYPE,
    repo,
    create: (p) => repo.create(p),
    get: (p) => repo.getById(p),
    list: (p) => repo.list(p),
    update: (p) => repo.update(p),
    remove: ({ tenantId, actorId, id }) => {
      deleteStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertPlan({
      tenantId,
      sessionId,
      nlPrompt,
      mcpTools,
      dagOrder,
      guardrailStatus,
      executionSig,
      executedAt,
    }) {
      const id = `f80_pln_${crypto.randomUUID().slice(0, 12)}`;
      const ts = executedAt || new Date().toISOString();
      const mcpToolsJson = JSON.stringify(mcpTools || []);
      const dagOrderJson = JSON.stringify(dagOrder || []);
      const checksum = sha256Json({
        id,
        tenantId,
        sessionId,
        nlPrompt,
        mcpToolsJson,
        dagOrderJson,
        guardrailStatus,
        executionSig,
        ts,
      });
      insertStmt.run(
        id,
        tenantId,
        sessionId,
        nlPrompt,
        mcpToolsJson,
        dagOrderJson,
        guardrailStatus,
        executionSig,
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        sessionId,
        nlPrompt,
        mcpTools: mcpTools || [],
        dagOrder: dagOrder || [],
        guardrailStatus,
        executionSig,
        checksum,
        executedAt: ts,
      };
    },
    listPlans(tenantId, sessionId, limit = 50) {
      return listStmt
        .all(
          tenantId,
          sessionId,
          Math.max(1, Math.min(200, Number(limit) || 50)),
        )
        .map((r) => ({
          id: r.id,
          tenantId: r.tenant_id,
          sessionId: r.session_id,
          nlPrompt: r.nl_prompt,
          mcpTools: JSON.parse(r.mcp_tools_json || '[]'),
          dagOrder: JSON.parse(r.dag_order_json || '[]'),
          guardrailStatus: r.guardrail_status,
          executionSig: r.execution_sig,
          checksum: r.checksum,
          executedAt: r.executed_at,
        }));
    },
    countPlans(tenantId) {
      return Number(countStmt.get(tenantId)?.cnt || 0);
    },
  };
}
