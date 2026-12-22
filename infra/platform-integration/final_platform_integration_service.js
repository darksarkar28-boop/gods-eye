import { randomUUID } from 'node:crypto';
import {
  F40_CONTRACT,
  F40_EVENT_TYPE,
  F40_TABLE,
  createF40Adapter,
} from './final_platform_integration_adapter.js';

export const PARTICIPATING_REPOS = ['R13', 'R25', 'R28', 'R31', 'R32'];

export const DEFAULT_PIPELINE_NODES = [
  { id: 'R28', label: 'QUIC/Reality & WireGuard Egress' },
  { id: 'R25', label: 'Cloudflare Edge Email & OTP Extraction' },
  { id: 'R13', label: 'Multi-Connection Media Acquisition' },
  { id: 'R31', label: 'HLS Proxy & Design/Skill QA' },
  { id: 'R32', label: 'WebGPU 4D Geospatial Command' },
  { id: 'R03', label: 'Automated Alerting' },
];

export const DEFAULT_PIPELINE_EDGES = [
  { from: 'R28', to: 'R25' },
  { from: 'R25', to: 'R13' },
  { from: 'R13', to: 'R31' },
  { from: 'R31', to: 'R32' },
  { from: 'R32', to: 'R03' },
];

const CIRCUIT_BREAKER_FAILURE_THRESHOLD = 5;
const CIRCUIT_BREAKER_WINDOW_MS = 30_000;

function createHttpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Validates and topologically sorts a pipeline DAG using Kahn's algorithm.
 * Throws a 400 error with code `DAG_CYCLE_DETECTED` when a cycle is present.
 */
export function validatePipelineDag(nodes, edges) {
  if (!Array.isArray(nodes) || nodes.length === 0) {
    throw createHttpError(
      'Pipeline DAG requires a non-empty nodes array',
      400,
      'INVALID_DAG_NODES',
    );
  }
  if (!Array.isArray(edges)) {
    throw createHttpError(
      'Pipeline DAG requires an edges array',
      400,
      'INVALID_DAG_EDGES',
    );
  }

  const nodeIds = [];
  const nodeSet = new Set();
  for (const node of nodes) {
    const id =
      typeof node === 'string' ? node.trim() : String(node?.id ?? '').trim();
    if (!id) {
      throw createHttpError(
        'Each DAG node must have a non-empty id',
        400,
        'INVALID_DAG_NODE_ID',
      );
    }
    if (!nodeSet.has(id)) {
      nodeSet.add(id);
      nodeIds.push(id);
    }
  }

  const adjacency = new Map();
  const inDegree = new Map();
  for (const id of nodeIds) {
    adjacency.set(id, []);
    inDegree.set(id, 0);
  }

  const normalizedEdges = [];
  for (const edge of edges) {
    const from = Array.isArray(edge)
      ? String(edge[0] ?? '').trim()
      : String(edge?.from ?? edge?.source ?? '').trim();
    const to = Array.isArray(edge)
      ? String(edge[1] ?? '').trim()
      : String(edge?.to ?? edge?.target ?? '').trim();

    if (!from || !to) {
      throw createHttpError(
        'Each DAG edge must specify both source and target nodes',
        400,
        'INVALID_DAG_EDGE',
      );
    }
    if (!nodeSet.has(from) || !nodeSet.has(to)) {
      throw createHttpError(
        `DAG edge references unknown node(s): ${from} -> ${to}`,
        400,
        'UNKNOWN_DAG_NODE',
      );
    }

    adjacency.get(from).push(to);
    inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
    normalizedEdges.push({ from, to });
  }

  // Kahn's algorithm queue initialized with all nodes having in-degree 0
  const queue = [];
  for (const id of nodeIds) {
    if (inDegree.get(id) === 0) {
      queue.push(id);
    }
  }

  const stageOrder = [];
  while (queue.length > 0) {
    const current = queue.shift();
    stageOrder.push(current);

    for (const neighbor of adjacency.get(current)) {
      const nextDegree = inDegree.get(neighbor) - 1;
      inDegree.set(neighbor, nextDegree);
      if (nextDegree === 0) {
        queue.push(neighbor);
      }
    }
  }

  if (stageOrder.length !== nodeIds.length) {
    const remaining = nodeIds.filter((id) => !stageOrder.includes(id));
    throw createHttpError(
      `Cycle detected in platform integration DAG involving: ${remaining.join(', ')}`,
      400,
      'DAG_CYCLE_DETECTED',
    );
  }

  return {
    valid: true,
    stageOrder,
    nodeCount: nodeIds.length,
    edgeCount: normalizedEdges.length,
    edges: normalizedEdges,
  };
}

function createSlidingWindowCircuitBreaker({
  failureThreshold = CIRCUIT_BREAKER_FAILURE_THRESHOLD,
  windowMs = CIRCUIT_BREAKER_WINDOW_MS,
} = {}) {
  let failureTimestamps = [];

  function prune(now) {
    const cutoff = now - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts >= cutoff);
  }

  return {
    recordSuccess() {
      prune(Date.now());
    },
    recordFailure() {
      const now = Date.now();
      prune(now);
      failureTimestamps.push(now);
    },
    isOpen() {
      prune(Date.now());
      return failureTimestamps.length >= failureThreshold;
    },
    getState() {
      prune(Date.now());
      const open = failureTimestamps.length >= failureThreshold;
      return {
        state: open ? 'open' : 'closed',
        failuresInWindow: failureTimestamps.length,
        failureThreshold,
        windowMs,
        fallbackPolicy: '[SES-2] standalone_r32',
      };
    },
  };
}

function buildCloudEvent({ id, source, type, time, data }) {
  return {
    specversion: '1.0',
    id,
    source,
    type,
    time,
    datacontenttype: 'application/json',
    data,
  };
}

function getRecordVersion(record) {
  if (!record || typeof record !== 'object') return null;
  if (Number.isInteger(record.version)) return record.version;
  if (Number.isInteger(record.data?.version)) return record.data.version;
  return 1;
}

/**
 * Creates the R32-F40 Final Platform Integration service.
 */
export function createF40Service({ db }) {
  const adapter = createF40Adapter(db);
  const circuitBreaker = createSlidingWindowCircuitBreaker();

  function requireTenant(tenantId) {
    const normalized = String(tenantId ?? '').trim();
    if (!normalized) {
      throw createHttpError('tenantId is required', 400, 'MISSING_TENANT_ID');
    }
    return normalized;
  }

  async function create(tenantId, actorId, input = {}, idempotencyKey = null) {
    const tenant = requireTenant(tenantId);
    const key = idempotencyKey || input.idempotencyKey || null;

    if (key) {
      const existing = adapter.getIdempotent({
        tenantId: tenant,
        idempotencyKey: key,
      });
      if (existing) {
        return { ...existing, idempotentReplay: true };
      }
    }

    const nodes = input.nodes ?? DEFAULT_PIPELINE_NODES;
    const edges = input.edges ?? DEFAULT_PIPELINE_EDGES;
    const dag = validatePipelineDag(nodes, edges);

    const payload = {
      ...input,
      contract: F40_CONTRACT,
      eventType: F40_EVENT_TYPE,
      participatingRepos: Array.isArray(input.participatingRepos)
        ? input.participatingRepos
        : PARTICIPATING_REPOS,
      nodes,
      edges: dag.edges,
      stageOrder: dag.stageOrder,
      standaloneMode: Boolean(input.standaloneMode),
      version: 1,
      actorId: actorId || 'system',
    };

    const created = adapter.create(tenant, payload, actorId || 'system');
    if (key) {
      adapter.saveIdempotent({
        tenantId: tenant,
        idempotencyKey: key,
        response: created,
      });
    }
    return created;
  }

  function get(tenantId, id) {
    const tenant = requireTenant(tenantId);
    if (!id) {
      throw createHttpError(
        'Integration link id is required',
        400,
        'MISSING_ID',
      );
    }
    const record = adapter.getById(tenant, id);
    if (!record) {
      throw createHttpError(
        `Platform integration link not found: ${id}`,
        404,
        'NOT_FOUND',
      );
    }
    return record;
  }

  function list(tenantId, options = {}) {
    const tenant = requireTenant(tenantId);
    return adapter.list(tenant, options);
  }

  function update(
    tenantId,
    actorId,
    id,
    patch = {},
    expectedVersion = undefined,
  ) {
    const tenant = requireTenant(tenantId);
    const existing = get(tenant, id);

    const currentVersion = getRecordVersion(existing);
    const targetVersion =
      expectedVersion !== undefined ? expectedVersion : patch.expectedVersion;

    if (targetVersion !== undefined && targetVersion !== null) {
      const parsedExpected = Number(targetVersion);
      if (
        !Number.isInteger(parsedExpected) ||
        parsedExpected !== currentVersion
      ) {
        throw createHttpError(
          `Version conflict for ${id}: expected ${targetVersion}, current ${currentVersion}`,
          409,
          'VERSION_CONFLICT',
        );
      }
    }

    const nextPatch = { ...patch };
    delete nextPatch.expectedVersion;

    if (nextPatch.nodes !== undefined || nextPatch.edges !== undefined) {
      const nodes =
        nextPatch.nodes ??
        existing.nodes ??
        existing.data?.nodes ??
        DEFAULT_PIPELINE_NODES;
      const edges =
        nextPatch.edges ??
        existing.edges ??
        existing.data?.edges ??
        DEFAULT_PIPELINE_EDGES;
      const dag = validatePipelineDag(nodes, edges);
      nextPatch.nodes = nodes;
      nextPatch.edges = dag.edges;
      nextPatch.stageOrder = dag.stageOrder;
    }

    nextPatch.version = currentVersion + 1;
    nextPatch.updatedBy = actorId || 'system';
    nextPatch.updatedAt = new Date().toISOString();

    return adapter.update(tenant, id, nextPatch, actorId || 'system');
  }

  function remove(tenantId, actorId, id) {
    const tenant = requireTenant(tenantId);
    get(tenant, id);
    const deletedRuns = adapter.deleteRunsForLink(tenant, id);
    const deleted = adapter.delete(tenant, id, actorId || 'system');
    return {
      deleted: Boolean(deleted),
      id,
      deletedRuns,
    };
  }

  function executePipeline(tenantId, actorId, input = {}) {
    const tenant = requireTenant(tenantId);
    const startedAt = performance.now();
    const executedAt = new Date().toISOString();

    const linkId = String(
      input.linkId || input.id || 'default-r32-f40-pipeline',
    ).trim();
    const sourceRepo = String(input.sourceRepo || 'R32').trim();
    const nodes = input.nodes ?? DEFAULT_PIPELINE_NODES;
    const edges = input.edges ?? DEFAULT_PIPELINE_EDGES;

    // Validate DAG with Kahn's algorithm; throws 400 DAG_CYCLE_DETECTED on cycles
    const dag = validatePipelineDag(nodes, edges);

    const offlineRepos = Array.isArray(input.offlineRepos)
      ? input.offlineRepos
      : [];
    const breakerOpen = circuitBreaker.isOpen();

    if (input.simulateSiblingFailure === true) {
      circuitBreaker.recordFailure();
    } else if (!breakerOpen && offlineRepos.length === 0) {
      circuitBreaker.recordSuccess();
    }

    const standaloneMode = Boolean(
      input.standaloneMode === true ||
      offlineRepos.length > 0 ||
      circuitBreaker.isOpen(),
    );

    const fallbackReason = standaloneMode
      ? circuitBreaker.isOpen()
        ? '[SES-2] circuit_breaker_open_standalone_fallback'
        : offlineRepos.length > 0
          ? `[SES-2] sibling_offline_fallback:${offlineRepos.join(',')}`
          : '[SES-2] explicit_standalone_mode'
      : null;

    const effectiveStageOrder = standaloneMode
      ? dag.stageOrder.filter(
          (stage) => stage === 'R32' || !offlineRepos.includes(stage),
        )
      : dag.stageOrder;

    const runId = `f40-run-${randomUUID()}`;
    const cloudeventId = `evt-${randomUUID()}`;
    const status = standaloneMode ? 'succeeded_standalone' : 'succeeded';
    const latencyMs = Math.max(
      0,
      Math.round((performance.now() - startedAt) * 1000) / 1000,
    );

    const eventData = {
      runId,
      linkId,
      tenantId: tenant,
      actorId: actorId || 'system',
      contract: F40_CONTRACT,
      participatingRepos: PARTICIPATING_REPOS,
      stageOrder: effectiveStageOrder,
      fullStageOrder: dag.stageOrder,
      standaloneMode,
      fallbackReason,
      offlineRepos,
      status,
      latencyMs,
    };

    const cloudevent = buildCloudEvent({
      id: cloudeventId,
      source: `/repos/${sourceRepo}/r32-f40/platform-integration`,
      type: F40_EVENT_TYPE,
      time: executedAt,
      data: eventData,
    });

    const checksum = adapter.digestPayload({
      runId,
      tenantId: tenant,
      linkId,
      sourceRepo,
      stageOrder: effectiveStageOrder,
      standaloneMode,
      cloudeventId,
      status,
      executedAt,
    });

    const run = adapter.insertRun({
      id: runId,
      tenantId: tenant,
      linkId,
      sourceRepo,
      stageOrder: effectiveStageOrder,
      standaloneMode,
      cloudeventId,
      status,
      latencyMs,
      checksum,
      executedAt,
    });

    return {
      run,
      cloudevent,
      stageOrder: effectiveStageOrder,
      standaloneMode,
      fallbackReason,
      participatingRepos: PARTICIPATING_REPOS,
      circuitBreaker: circuitBreaker.getState(),
    };
  }

  function listRuns(tenantId, linkId = null, limit = 50) {
    const tenant = requireTenant(tenantId);
    return adapter.listRuns(tenant, linkId, limit);
  }

  function getTelemetry(tenantId) {
    const tenant = requireTenant(tenantId);
    const totalRuns = adapter.countRuns(tenant);
    const recentRuns = adapter.listRuns(tenant, null, 20);
    const standaloneRuns = recentRuns.filter((r) => r.standaloneMode).length;
    const avgLatencyMs =
      recentRuns.length > 0
        ? Math.round(
            (recentRuns.reduce((sum, r) => sum + Number(r.latencyMs || 0), 0) /
              recentRuns.length) *
              1000,
          ) / 1000
        : 0;

    return {
      featureId: 'R32-F40',
      tableName: F40_TABLE,
      contract: F40_CONTRACT,
      eventType: F40_EVENT_TYPE,
      participatingRepos: PARTICIPATING_REPOS,
      standaloneGuarantee: true,
      totalRuns,
      recentSampleSize: recentRuns.length,
      standaloneRunsInSample: standaloneRuns,
      avgLatencyMs,
      circuitBreaker: circuitBreaker.getState(),
      timestamp: new Date().toISOString(),
    };
  }

  return {
    create,
    get,
    list,
    update,
    remove,
    executePipeline,
    listRuns,
    getTelemetry,
    validatePipelineDag,
    getCircuitBreakerState: () => circuitBreaker.getState(),
  };
}
