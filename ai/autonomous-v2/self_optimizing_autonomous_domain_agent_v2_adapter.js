import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F35_TABLE = 'gods_eye_autonomous_agent_runs_f35';
export const F35_CONTRACT = 'internal.core.v1';
export const F35_EVENT_TYPE =
  'com.aether.r32.self_optimizing_autonomous_domain_agent_v2.v1';

const STEPS_TABLE = 'gods_eye_f35_agent_steps';

function mapStepRow(row) {
  if (!row) return null;
  let output = {};
  try {
    output = row.output_json ? JSON.parse(row.output_json) : {};
  } catch {
    output = {};
  }
  return {
    id: row.id,
    tenantId: row.tenant_id,
    runId: row.run_id,
    stepIndex: Number(row.step_index),
    nodeId: row.node_id,
    phase: row.phase,
    toolName: row.tool_name,
    tokensUsed: Number(row.tokens_used),
    rewardScore: Number(row.reward_score),
    output,
    checksum: row.checksum,
    createdAt: row.created_at,
  };
}

/**
 * Layer 1 SQLite adapter for R32-F35 (Self-Optimizing Autonomous Domain Agent v2).
 * Persists agent runs via createSqliteRepository and ReAct execution steps in
 * gods_eye_f35_agent_steps.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF35Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F35_TABLE,
    featureId: 'R32-F35',
    eventType: F35_EVENT_TYPE,
  });

  const insertStepStmt = db.prepare(`
    INSERT OR REPLACE INTO ${STEPS_TABLE} (
      id, tenant_id, run_id, step_index, node_id, phase,
      tool_name, tokens_used, reward_score, output_json, checksum, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listStepsStmt = db.prepare(`
    SELECT id, tenant_id, run_id, step_index, node_id, phase,
           tool_name, tokens_used, reward_score, output_json, checksum, created_at
    FROM ${STEPS_TABLE}
    WHERE tenant_id = ? AND run_id = ?
    ORDER BY step_index ASC
  `);

  const deleteStepsByRunStmt = db.prepare(`
    DELETE FROM ${STEPS_TABLE}
    WHERE tenant_id = ? AND run_id = ?
  `);

  const countStepsStmt = db.prepare(`
    SELECT COUNT(*) AS step_count
    FROM ${STEPS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    tableName: F35_TABLE,
    stepsTableName: STEPS_TABLE,
    contract: F35_CONTRACT,
    eventType: F35_EVENT_TYPE,
    repo,

    list(params) {
      return repo.list(params);
    },

    getById(params) {
      return repo.getById(params);
    },

    create(params) {
      return repo.create(params);
    },

    update(params) {
      return repo.update(params);
    },

    delete(params) {
      return repo.delete(params);
    },

    checkIdempotency(params) {
      return repo.getIdempotent(params);
    },

    saveIdempotency(params) {
      return repo.saveIdempotent(params);
    },

    insertStep({
      id,
      tenantId,
      runId,
      stepIndex,
      nodeId,
      phase,
      toolName,
      tokensUsed = 0,
      rewardScore = 0,
      output = {},
      createdAt,
    }) {
      const stepId = id || `step_${crypto.randomUUID()}`;
      const ts = createdAt || new Date().toISOString();
      const checksumPayload = {
        tenantId,
        runId,
        stepIndex,
        nodeId,
        phase,
        toolName,
        tokensUsed,
        rewardScore,
        output,
      };
      const checksum = sha256Json(checksumPayload);
      const outputJson = JSON.stringify(output);

      insertStepStmt.run(
        stepId,
        tenantId,
        runId,
        stepIndex,
        nodeId,
        phase,
        toolName,
        tokensUsed,
        rewardScore,
        outputJson,
        checksum,
        ts,
      );

      return {
        id: stepId,
        tenantId,
        runId,
        stepIndex,
        nodeId,
        phase,
        toolName,
        tokensUsed,
        rewardScore,
        output,
        checksum,
        createdAt: ts,
      };
    },

    listSteps({ tenantId, runId }) {
      return listStepsStmt.all(tenantId, runId).map(mapStepRow);
    },

    deleteStepsByRun({ tenantId, runId }) {
      const res = deleteStepsByRunStmt.run(tenantId, runId);
      return Number(res.changes || 0);
    },

    countSteps({ tenantId }) {
      const row = countStepsStmt.get(tenantId);
      return Number(row?.step_count || 0);
    },
  };
}
