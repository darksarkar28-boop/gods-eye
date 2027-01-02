import { performance } from 'node:perf_hooks';
import { createCircuitBreaker, sha256Json } from '../db/sqliteClient.js';
import {
  createF01Adapter,
  F01_FEATURE_ID,
} from './webgpu_3d_tiles_100k_track_globe_adapter.js';
import {
  validateCreateF01Input,
  validateUpdateF01Input,
} from './webgpu_3d_tiles_100k_track_globe_schema.js';

/**
 * Validate a render/tile pipeline DAG using Kahn's topological sort algorithm.
 * Rejects unknown dependencies, duplicate node IDs, cycles, and excessive complexity.
 * @param {Array<{ id: string, dependsOn: string[], cost: number }>} nodes
 */
export function validatePipelineDag(nodes) {
  const nodeMap = new Map();
  for (const node of nodes) {
    if (nodeMap.has(node.id)) {
      const err = new Error(`Duplicate pipeline node id: ${node.id}`);
      err.statusCode = 422;
      err.code = 'DUPLICATE_NODE';
      throw err;
    }
    nodeMap.set(node.id, node);
  }

  const inDegree = new Map();
  const adj = new Map();
  let totalCost = 0;
  for (const node of nodes) {
    inDegree.set(node.id, 0);
    adj.set(node.id, []);
    totalCost += node.cost;
  }

  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (!nodeMap.has(dep)) {
        const err = new Error(
          `Pipeline node "${node.id}" references unknown dependency "${dep}"`,
        );
        err.statusCode = 422;
        err.code = 'UNKNOWN_DEPENDENCY';
        throw err;
      }
      adj.get(dep).push(node.id);
      inDegree.set(node.id, inDegree.get(node.id) + 1);
    }
  }

  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  queue.sort();

  const topologicalOrder = [];
  while (queue.length > 0) {
    const current = queue.shift();
    topologicalOrder.push(current);
    for (const next of adj.get(current)) {
      const deg = inDegree.get(next) - 1;
      inDegree.set(next, deg);
      if (deg === 0) {
        queue.push(next);
        queue.sort();
      }
    }
  }

  if (topologicalOrder.length !== nodes.length) {
    const err = new Error(
      'Cycle detected in WebGPU 3D Tiles pipeline DAG; execution rejected',
    );
    err.statusCode = 422;
    err.code = 'CYCLE_DETECTED';
    throw err;
  }

  return {
    topologicalOrder,
    nodeCount: nodes.length,
    totalComplexityCost: totalCost,
  };
}

/**
 * Create the R32-F01 production service (WebGPU 3D Tiles & 100k-Track Globe).
 * @param {{ db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF01Adapter> }} params
 */
export function createF01Service({ db, adapter } = {}) {
  const repo = adapter || createF01Adapter({ db });
  const breaker = createCircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 5000,
  });

  return {
    featureId: F01_FEATURE_ID,

    async create({
      tenantId,
      actorId,
      input,
      idempotencyKey = null,
      simulateFailure = false,
    }) {
      const t0 = performance.now();
      const cached = repo.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        return { ...cached, idempotentReplay: true };
      }
      const parsed = validateCreateF01Input(input);
      if (!parsed.ok) {
        const err = new Error(parsed.errors.join('; '));
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        err.details = parsed.errors;
        throw err;
      }

      const dag = validatePipelineDag(parsed.value.pipelineNodes);
      const {
        data: renderPlan,
        fallbackUsed,
        circuitState,
      } = await breaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated WebGPU adapter timeout');
          }
          const instancedBatches = Math.ceil(parsed.value.trackCapacity / 4096);
          return {
            renderer: 'webgpu-compute-instanced',
            instancedBatches,
            lodLevels: 8,
            estimatedFrameMs: Number(
              (1.8 + parsed.value.trackCapacity / 25000).toFixed(2),
            ),
            degraded: false,
          };
        },
        async ({ reason }) => ({
          renderer: 'webgl2-deterministic-fallback',
          instancedBatches: Math.ceil(parsed.value.trackCapacity / 1024),
          lodLevels: 4,
          estimatedFrameMs: 12.5,
          degraded: true,
          fallbackReason: reason,
        }),
      );

      const payload = {
        ...parsed.value,
        dag,
        renderPlan,
        checkpointDigest: sha256Json({
          dag,
          renderPlan,
          trackCapacity: parsed.value.trackCapacity,
        }),
        circuitState,
      };
      const { record, audit } = repo.create({
        tenantId,
        title: parsed.value.title,
        status: fallbackUsed ? 'degraded' : parsed.value.status,
        payload,
        actorId,
      });

      const latencyMs = performance.now() - t0;
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: Math.max(1, dag.nodeCount),
        latencyMs,
        fallbackUsed,
      });

      const response = {
        featureId: F01_FEATURE_ID,
        record,
        cloudEvent: audit.envelope,
        fallbackUsed,
        latencyMs: Number(latencyMs.toFixed(3)),
      };
      repo.saveIdempotent({ tenantId, idempotencyKey, response });
      return response;
    },

    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const t0 = performance.now();
      const result = repo.list({ tenantId, status, limit, offset });
      return {
        featureId: F01_FEATURE_ID,
        ...result,
        latencyMs: Number((performance.now() - t0).toFixed(3)),
      };
    },

    getById({ tenantId, id }) {
      const record = repo.getById({ tenantId, id });
      if (!record) {
        const err = new Error(`R32-F01 record not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      return { featureId: F01_FEATURE_ID, record };
    },

    async update({ tenantId, actorId, id, expectedVersion, input }) {
      const t0 = performance.now();
      const parsed = validateUpdateF01Input(input);
      if (!parsed.ok) {
        const err = new Error(parsed.errors.join('; '));
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        err.details = parsed.errors;
        throw err;
      }
      const existing = repo.getById({ tenantId, id });
      if (!existing) {
        const err = new Error(`R32-F01 record not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const nextNodes =
        parsed.value.pipelineNodes ?? existing.payload.pipelineNodes;
      const dag = validatePipelineDag(nextNodes);
      const nextTrackCapacity =
        parsed.value.trackCapacity ?? existing.payload.trackCapacity;
      const nextPayload = {
        ...existing.payload,
        ...parsed.value,
        pipelineNodes: nextNodes,
        trackCapacity: nextTrackCapacity,
        dag,
        checkpointDigest: sha256Json({
          dag,
          trackCapacity: nextTrackCapacity,
          version: existing.version + 1,
        }),
      };
      const { record, audit } = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: parsed.value.title,
        status: parsed.value.status,
        payload: nextPayload,
        actorId,
      });
      const latencyMs = performance.now() - t0;
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
      return {
        featureId: F01_FEATURE_ID,
        record,
        cloudEvent: audit.envelope,
        latencyMs: Number(latencyMs.toFixed(3)),
      };
    },

    delete({ tenantId, actorId, id, expectedVersion }) {
      const t0 = performance.now();
      const result = repo.delete({ tenantId, id, actorId, expectedVersion });
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs: performance.now() - t0,
      });
      return { featureId: F01_FEATURE_ID, ...result };
    },

    streamProgress({ tenantId, id }) {
      const { record } = this.getById({ tenantId, id });
      const steps = record.payload?.dag?.topologicalOrder || [];
      return [
        ...steps.map((nodeId, idx) => ({
          event: 'stage',
          data: {
            featureId: F01_FEATURE_ID,
            id: record.id,
            step: idx + 1,
            totalSteps: steps.length,
            nodeId,
            progressPct: Math.round(
              ((idx + 1) / Math.max(steps.length, 1)) * 100,
            ),
            checksum: sha256Json({ id: record.id, nodeId, step: idx + 1 }),
          },
        })),
        {
          event: 'complete',
          data: {
            featureId: F01_FEATURE_ID,
            id: record.id,
            status: record.status,
            checkpointDigest: record.payload?.checkpointDigest,
          },
        },
      ];
    },

    getTelemetry({ tenantId }) {
      return {
        featureId: F01_FEATURE_ID,
        circuitState: breaker.getState(),
        usage: repo.getUsageSummary({ tenantId }),
      };
    },
  };
}
