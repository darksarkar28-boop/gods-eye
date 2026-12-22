import crypto from 'node:crypto';
import {
  F35_TABLE,
  F35_CONTRACT,
  F35_EVENT_TYPE,
  createF35Adapter,
} from './self_optimizing_autonomous_domain_agent_v2_adapter.js';

export { F35_TABLE, F35_CONTRACT, F35_EVENT_TYPE };

const REACT_PHASES = ['plan', 'act', 'observe', 'optimize'];
const SLA_TARGET_MS = 1500;
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;

function createHttpError(message, statusCode, code, details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.status = statusCode;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function normalizeNodeId(node) {
  if (typeof node === 'string') return node.trim();
  if (node && typeof node === 'object') {
    const id = node.id ?? node.nodeId ?? node.name;
    return typeof id === 'string' ? id.trim() : String(id ?? '').trim();
  }
  return '';
}

function normalizeEdge(edge) {
  if (Array.isArray(edge) && edge.length >= 2) {
    return {
      from: String(edge[0] ?? '').trim(),
      to: String(edge[1] ?? '').trim(),
    };
  }
  if (edge && typeof edge === 'object') {
    const from = edge.from ?? edge.source ?? edge.u;
    const to = edge.to ?? edge.target ?? edge.v;
    return {
      from: String(from ?? '').trim(),
      to: String(to ?? '').trim(),
    };
  }
  return { from: '', to: '' };
}

/**
 * Validate a plan graph as a DAG using Kahn's algorithm for topological sort
 * and cycle detection.
 *
 * @param {Array<string | { id?: string, nodeId?: string, name?: string }>} nodes
 * @param {Array<[string, string] | { from?: string, to?: string, source?: string, target?: string }>} edges
 * @returns {{ acyclic: boolean, topologicalOrder: string[], cycleNodes: string[] }}
 */
export function validatePlanDag(nodes = [], edges = []) {
  const nodeSet = new Set();
  const orderedIds = [];

  for (const rawNode of Array.isArray(nodes) ? nodes : []) {
    const id = normalizeNodeId(rawNode);
    if (id && !nodeSet.has(id)) {
      nodeSet.add(id);
      orderedIds.push(id);
    }
  }

  const normalizedEdges = [];
  for (const rawEdge of Array.isArray(edges) ? edges : []) {
    const { from, to } = normalizeEdge(rawEdge);
    if (!from || !to) continue;
    if (!nodeSet.has(from)) {
      nodeSet.add(from);
      orderedIds.push(from);
    }
    if (!nodeSet.has(to)) {
      nodeSet.add(to);
      orderedIds.push(to);
    }
    normalizedEdges.push({ from, to });
  }

  const inDegree = new Map();
  const adjacency = new Map();

  for (const id of orderedIds) {
    inDegree.set(id, 0);
    adjacency.set(id, []);
  }

  for (const { from, to } of normalizedEdges) {
    adjacency.get(from).push(to);
    inDegree.set(to, (inDegree.get(to) || 0) + 1);
  }

  const queue = [];
  for (const id of orderedIds) {
    if (inDegree.get(id) === 0) {
      queue.push(id);
    }
  }

  const topologicalOrder = [];
  while (queue.length > 0) {
    const current = queue.shift();
    topologicalOrder.push(current);
    for (const neighbor of adjacency.get(current) || []) {
      const nextDegree = inDegree.get(neighbor) - 1;
      inDegree.set(neighbor, nextDegree);
      if (nextDegree === 0) {
        queue.push(neighbor);
      }
    }
  }

  const cycleNodes = orderedIds.filter((id) => (inDegree.get(id) || 0) > 0);
  return {
    acyclic: cycleNodes.length === 0,
    topologicalOrder,
    cycleNodes,
  };
}

function createSlidingWindowCircuitBreaker({
  failureThreshold = BREAKER_FAILURE_THRESHOLD,
  windowMs = BREAKER_WINDOW_MS,
} = {}) {
  const failures = [];

  function prune(now = Date.now()) {
    const cutoff = now - windowMs;
    while (failures.length > 0 && failures[0] <= cutoff) {
      failures.shift();
    }
  }

  return {
    recordFailure(now = Date.now()) {
      prune(now);
      failures.push(now);
    },

    recordSuccess(now = Date.now()) {
      prune(now);
    },

    isOpen(now = Date.now()) {
      prune(now);
      return failures.length >= failureThreshold;
    },

    snapshot(now = Date.now()) {
      prune(now);
      return {
        state: failures.length >= failureThreshold ? 'open' : 'closed',
        failuresInWindow: failures.length,
        threshold: failureThreshold,
        windowMs,
      };
    },
  };
}

function computeStepTokens(nodeId, phase, goalLength) {
  const base = 40 + phase.length * 7 + nodeId.length * 3;
  const goalFactor = Math.min(80, Math.floor(goalLength / 4));
  return base + goalFactor;
}

function computeRewardScore(phase, stepIndex) {
  const digest = crypto
    .createHash('sha256')
    .update(`${phase}:${stepIndex}`, 'utf8')
    .digest();
  const normalized = digest[0] / 255;
  const phaseBonus =
    phase === 'optimize' ? 0.25 : phase === 'observe' ? 0.15 : 0.1;
  return Number(Math.min(1, 0.55 + phaseBonus + normalized * 0.2).toFixed(4));
}

/**
 * Layer 2 domain service for R32-F35 (Self-Optimizing Autonomous Domain Agent v2).
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF35Service(db) {
  const adapter = createF35Adapter(db);
  const breaker = createSlidingWindowCircuitBreaker();

  return {
    list(tenantId, opts = {}) {
      return adapter.list({
        tenantId,
        status: opts.status,
        limit: opts.limit,
        offset: opts.offset,
      });
    },

    get(tenantId, id) {
      return adapter.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, opts = {}) {
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (!title) {
        throw createHttpError('title is required', 400, 'INVALID_TITLE');
      }

      const idempotencyKey = opts.idempotencyKey ?? input.idempotencyKey;
      if (idempotencyKey) {
        const cached = adapter.checkIdempotency({ tenantId, idempotencyKey });
        if (cached && cached.response) {
          return cached.response;
        }
      }

      const { record } = adapter.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'running',
        payload: input.payload ?? {},
      });

      if (idempotencyKey) {
        adapter.saveIdempotency({
          tenantId,
          idempotencyKey,
          statusCode: 201,
          response: record,
        });
      }

      return record;
    },

    update(tenantId, actorId, id, patch = {}, opts = {}) {
      const expectedVersion =
        opts.expectedVersion ?? patch.expectedVersion ?? undefined;
      const result = adapter.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title: patch.title,
        status: patch.status,
        payload: patch.payload,
      });

      if (result.conflict) {
        throw createHttpError(
          `Version conflict for agent run ${id}`,
          409,
          'VERSION_CONFLICT',
          { currentVersion: result.currentVersion },
        );
      }

      return result.record || null;
    },

    remove(tenantId, id, actorId) {
      adapter.deleteStepsByRun({ tenantId, runId: id });
      const { deleted } = adapter.delete({ tenantId, id, actorId });
      return Boolean(deleted);
    },

    executePlanGraph(
      tenantId,
      actorId,
      {
        runId,
        goal,
        nodes = [],
        edges = [],
        maxSteps = 8,
        tokenBudget = 4000,
        simulateFailure = false,
      } = {},
    ) {
      const spinStart = performance.now();
      const trimmedGoal = typeof goal === 'string' ? goal.trim() : '';
      if (!trimmedGoal) {
        throw createHttpError('goal is required', 400, 'INVALID_GOAL');
      }

      const dag = validatePlanDag(nodes, edges);
      if (!dag.acyclic) {
        throw createHttpError(
          'Plan graph contains a cycle and cannot be executed',
          400,
          'DAG_CYCLE_DETECTED',
          { cycleNodes: dag.cycleNodes },
        );
      }

      const effectiveRunId = runId || `run_${crypto.randomUUID()}`;
      const spinUpMs = Number((performance.now() - spinStart).toFixed(3));
      const slaMet = spinUpMs < SLA_TARGET_MS;

      // [SES-2] Degraded safe-stop fallback when circuit breaker is open
      if (breaker.isOpen()) {
        return {
          runId: effectiveRunId,
          goal: trimmedGoal,
          status: 'degraded',
          spinUpMs,
          slaMet,
          totalTokens: 0,
          avgReward: 0,
          stepCount: 0,
          steps: [],
          dagOrder: dag.topologicalOrder,
          degraded: true,
          budgetExhausted: false,
          fallback: 'SES-2',
          reason: 'CIRCUIT_BREAKER_OPEN',
        };
      }

      // Simulated execution failure records against the sliding-window breaker
      if (simulateFailure) {
        breaker.recordFailure();
        return {
          runId: effectiveRunId,
          goal: trimmedGoal,
          status: 'degraded',
          spinUpMs,
          slaMet,
          totalTokens: 0,
          avgReward: 0,
          stepCount: 0,
          steps: [],
          dagOrder: dag.topologicalOrder,
          degraded: true,
          budgetExhausted: false,
          fallback: 'SES-2',
          reason: 'EXECUTION_FAILED',
        };
      }

      const boundedMaxSteps = Math.max(0, Number(maxSteps) || 0);
      const boundedTokenBudget = Math.max(0, Number(tokenBudget) || 0);
      const orderedNodes =
        dag.topologicalOrder.length > 0 ? dag.topologicalOrder : ['default'];

      const nodeMetaMap = new Map();
      for (const node of Array.isArray(nodes) ? nodes : []) {
        const id = normalizeNodeId(node);
        if (id && typeof node === 'object') {
          nodeMetaMap.set(id, node);
        }
      }

      const persistedSteps = [];
      let totalTokens = 0;
      let totalReward = 0;
      let budgetExhausted = false;
      let stepIndex = 0;

      for (const nodeId of orderedNodes) {
        const nodeMeta = nodeMetaMap.get(nodeId) || {};
        const toolName =
          typeof nodeMeta.tool === 'string' && nodeMeta.tool.trim()
            ? nodeMeta.tool.trim()
            : `tool_${nodeId}`;

        for (const phase of REACT_PHASES) {
          if (stepIndex >= boundedMaxSteps) {
            budgetExhausted = true;
            break;
          }

          const tokensUsed = computeStepTokens(
            nodeId,
            phase,
            trimmedGoal.length,
          );
          if (totalTokens + tokensUsed > boundedTokenBudget) {
            budgetExhausted = true;
            break;
          }

          const rewardScore = computeRewardScore(phase, stepIndex);
          const stepOutput = {
            goal: trimmedGoal,
            nodeId,
            phase,
            toolName,
            actorId: actorId || 'system',
            contract: F35_CONTRACT,
            status: 'ok',
          };

          const saved = adapter.insertStep({
            tenantId,
            runId: effectiveRunId,
            stepIndex,
            nodeId,
            phase,
            toolName,
            tokensUsed,
            rewardScore,
            output: stepOutput,
          });

          persistedSteps.push(saved);
          totalTokens += tokensUsed;
          totalReward += rewardScore;
          stepIndex += 1;
        }

        if (budgetExhausted) break;
      }

      breaker.recordSuccess();

      const stepCount = persistedSteps.length;
      const avgReward =
        stepCount > 0 ? Number((totalReward / stepCount).toFixed(4)) : 0;

      return {
        runId: effectiveRunId,
        goal: trimmedGoal,
        status: budgetExhausted ? 'stopped_budget' : 'completed',
        spinUpMs,
        slaMet,
        totalTokens,
        avgReward,
        stepCount,
        steps: persistedSteps,
        dagOrder: orderedNodes,
        degraded: false,
        budgetExhausted,
      };
    },

    getStreamEvents(tenantId, runId) {
      const steps = adapter.listSteps({ tenantId, runId });
      const totalTokens = steps.reduce((sum, s) => sum + s.tokensUsed, 0);
      const totalReward = steps.reduce((sum, s) => sum + s.rewardScore, 0);
      const avgReward =
        steps.length > 0 ? Number((totalReward / steps.length).toFixed(4)) : 0;

      const events = steps.map((step) => ({
        event: 'agent_step',
        data: step,
      }));

      events.push({
        event: 'stream_complete',
        data: {
          runId,
          stepCount: steps.length,
          totalTokens,
          avgReward,
        },
      });

      return events;
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F35',
        contract: F35_CONTRACT,
        circuitBreaker: breaker.snapshot(),
        stepCount: adapter.countSteps({ tenantId }),
        slaTargetMs: SLA_TARGET_MS,
      };
    },
  };
}
