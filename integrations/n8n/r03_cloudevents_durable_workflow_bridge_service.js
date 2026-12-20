import crypto from 'node:crypto';
import { createCircuitBreaker } from '../../core/db/sqliteClient.js';
import {
  F13_CONTRACT,
  F13_EVENT_TYPE,
  F13_TABLE,
  createF13Adapter,
} from './r03_cloudevents_durable_workflow_bridge_adapter.js';

export { F13_CONTRACT, F13_EVENT_TYPE, F13_TABLE };

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_BACKOFF_MS = 250;
const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/;

function createHttpError(statusCode, code, message, details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.status = statusCode;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')}}`;
}

function requireSigningSecret(signingSecret) {
  if (typeof signingSecret !== 'string' || !signingSecret.trim()) {
    throw createHttpError(
      500,
      'MISSING_SIGNING_SECRET',
      'A non-empty signingSecret must be provided (hardcoded secrets are prohibited)',
    );
  }
  return signingSecret;
}

function requireTenantId(tenantId) {
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    throw createHttpError(
      400,
      'INVALID_TENANT_ID',
      'A non-empty tenantId is required',
    );
  }
  return tenantId.trim();
}

/**
 * Validate a workflow DAG using Kahn's algorithm for cycle detection and topological sorting.
 * @param {{ nodes: Array<{ id: string, action: string }>, edges?: Array<{ from: string, to: string }> }} dag
 */
export function validateWorkflowDag(dag) {
  if (!dag || typeof dag !== 'object' || Array.isArray(dag)) {
    throw createHttpError(
      400,
      'INVALID_DAG',
      'Workflow DAG must be an object containing nodes and edges',
    );
  }
  if (!Array.isArray(dag.nodes) || dag.nodes.length === 0) {
    throw createHttpError(
      400,
      'INVALID_DAG',
      'Workflow DAG must include a non-empty nodes array',
    );
  }
  if (dag.edges !== undefined && !Array.isArray(dag.edges)) {
    throw createHttpError(
      400,
      'INVALID_DAG',
      'Workflow DAG edges must be an array when provided',
    );
  }

  const nodeMap = new Map();
  const inDegree = new Map();
  const adjacency = new Map();

  for (const rawNode of dag.nodes) {
    if (!rawNode || typeof rawNode !== 'object') {
      throw createHttpError(
        400,
        'INVALID_DAG_NODE',
        'Each DAG node must be an object with id and action',
      );
    }
    const id = typeof rawNode.id === 'string' ? rawNode.id.trim() : '';
    const action =
      typeof rawNode.action === 'string' ? rawNode.action.trim() : '';
    if (!id || !action) {
      throw createHttpError(
        400,
        'INVALID_DAG_NODE',
        'Each DAG node requires non-empty string id and action fields',
      );
    }
    if (nodeMap.has(id)) {
      throw createHttpError(
        400,
        'DUPLICATE_NODE_ID',
        `Duplicate DAG node id detected: ${id}`,
      );
    }
    const normalizedNode = { ...rawNode, id, action };
    nodeMap.set(id, normalizedNode);
    inDegree.set(id, 0);
    adjacency.set(id, []);
  }

  const rawEdges = dag.edges ?? [];
  const normalizedEdges = [];
  const seenEdges = new Set();

  for (const rawEdge of rawEdges) {
    if (!rawEdge || typeof rawEdge !== 'object') {
      throw createHttpError(
        400,
        'INVALID_DAG_EDGE',
        'Each DAG edge must be an object with from and to node ids',
      );
    }
    const from = typeof rawEdge.from === 'string' ? rawEdge.from.trim() : '';
    const to = typeof rawEdge.to === 'string' ? rawEdge.to.trim() : '';
    if (!from || !to) {
      throw createHttpError(
        400,
        'INVALID_DAG_EDGE',
        'Each DAG edge requires non-empty from and to node ids',
      );
    }
    if (!nodeMap.has(from) || !nodeMap.has(to)) {
      throw createHttpError(
        400,
        'INVALID_DAG_EDGE',
        `DAG edge references unknown node(s): ${from} -> ${to}`,
      );
    }
    const edgeKey = `${from}\u0000${to}`;
    if (seenEdges.has(edgeKey)) {
      continue;
    }
    seenEdges.add(edgeKey);
    normalizedEdges.push({ from, to });
    adjacency.get(from).push(to);
    inDegree.set(to, inDegree.get(to) + 1);
  }

  const queue = [];
  for (const [nodeId, degree] of inDegree.entries()) {
    if (degree === 0) {
      queue.push(nodeId);
    }
  }

  const topologicalOrder = [];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head++];
    topologicalOrder.push(current);
    for (const neighbor of adjacency.get(current)) {
      const nextDegree = inDegree.get(neighbor) - 1;
      inDegree.set(neighbor, nextDegree);
      if (nextDegree === 0) {
        queue.push(neighbor);
      }
    }
  }

  if (topologicalOrder.length !== nodeMap.size) {
    const cycleNodes = [];
    for (const [nodeId, degree] of inDegree.entries()) {
      if (degree > 0) {
        cycleNodes.push(nodeId);
      }
    }
    throw createHttpError(
      400,
      'DAG_CYCLE_DETECTED',
      `DAG_CYCLE_DETECTED: Workflow DAG contains a cycle involving nodes [${cycleNodes.join(', ')}]`,
      { cycleNodes },
    );
  }

  return {
    valid: true,
    nodeCount: nodeMap.size,
    edgeCount: normalizedEdges.length,
    topologicalOrder,
    orderedNodes: topologicalOrder.map((id) => nodeMap.get(id)),
    nodes: Array.from(nodeMap.values()),
    edges: normalizedEdges,
  };
}

/**
 * Compute an HMAC-SHA256 hex signature over a CloudEvents 1.0 envelope.
 * @param {object} envelope
 * @param {string} signingSecret
 * @returns {string}
 */
export function signCloudEvent(envelope, signingSecret) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw createHttpError(
      400,
      'INVALID_CLOUDEVENT',
      'CloudEvent envelope must be a non-null object',
    );
  }
  const secret = requireSigningSecret(signingSecret);
  return crypto
    .createHmac('sha256', secret)
    .update(canonicalJson(envelope), 'utf8')
    .digest('hex');
}

/**
 * Verify an HMAC-SHA256 hex signature for a CloudEvents 1.0 envelope
 * using constant-time comparison (crypto.timingSafeEqual).
 * @param {object} envelope
 * @param {string} signatureHex
 * @param {string} signingSecret
 * @returns {boolean}
 */
export function verifyCloudEventSignature(
  envelope,
  signatureHex,
  signingSecret,
) {
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    Array.isArray(envelope) ||
    typeof signatureHex !== 'string' ||
    typeof signingSecret !== 'string' ||
    !signingSecret.trim()
  ) {
    return false;
  }
  const normalizedProvided = signatureHex.trim().toLowerCase();
  if (!HEX_SHA256_REGEX.test(normalizedProvided)) {
    return false;
  }
  const expectedHex = signCloudEvent(envelope, signingSecret);
  const providedBuf = Buffer.from(normalizedProvided, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function createSlidingWindowBreaker({
  failureThreshold = CIRCUIT_FAILURE_THRESHOLD,
  windowMs = CIRCUIT_WINDOW_MS,
} = {}) {
  const rawBreaker = createCircuitBreaker({
    failureThreshold,
    windowMs,
    cooldownMs: windowMs,
  });

  if (
    rawBreaker &&
    typeof rawBreaker.recordSuccess === 'function' &&
    typeof rawBreaker.recordFailure === 'function' &&
    typeof rawBreaker.isOpen === 'function' &&
    typeof rawBreaker.snapshot === 'function'
  ) {
    return rawBreaker;
  }

  let failureTimestamps = [];
  let openUntil = 0;

  function prune(nowMs) {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts > cutoff);
    if (openUntil > 0 && nowMs >= openUntil) {
      openUntil = 0;
    }
  }

  return {
    recordSuccess(nowMs = Date.now()) {
      prune(nowMs);
      failureTimestamps = [];
      openUntil = 0;
      if (typeof rawBreaker?.reset === 'function') {
        rawBreaker.reset();
      }
    },

    recordFailure(nowMs = Date.now()) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openUntil = nowMs + windowMs;
      }
    },

    isOpen(nowMs = Date.now()) {
      prune(nowMs);
      return openUntil > nowMs;
    },

    snapshot(nowMs = Date.now()) {
      prune(nowMs);
      const open = openUntil > nowMs;
      return {
        state: open
          ? 'OPEN'
          : failureTimestamps.length > 0
            ? 'DEGRADED'
            : 'CLOSED',
        isOpen: open,
        failuresInWindow: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openUntil: open ? new Date(openUntil).toISOString() : null,
      };
    },
  };
}

function buildCloudEventEnvelope({
  eventId,
  bridgeId,
  eventType,
  workflowName,
  tenantId,
  actorId,
  idempotencyKey,
  topologicalOrder,
  data,
  nowIso,
}) {
  return {
    specversion: '1.0',
    id: eventId,
    source: `/gods-eye/integrations/n8n/bridges/${bridgeId}`,
    type: eventType,
    subject: workflowName,
    time: nowIso,
    datacontenttype: 'application/json',
    dataschema: F13_CONTRACT,
    tenantid: tenantId,
    idempotencykey: idempotencyKey,
    data: {
      bridgeId,
      workflowName,
      actorId,
      topologicalOrder,
      payload: data ?? {},
    },
  };
}

function computeExponentialJitterBackoffMs(attemptCount, baseBackoffMs) {
  const exponential = baseBackoffMs * 2 ** Math.max(0, attemptCount - 1);
  const jitterCap = Math.max(1, Math.floor(exponential * 0.25));
  const jitter = crypto.randomInt(0, jitterCap + 1);
  return exponential + jitter;
}

/**
 * Create the R32-F13 CloudEvents & Durable Workflow Bridge service.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ signingSecret: string, maxAttempts?: number, baseBackoffMs?: number, failureThreshold?: number, windowMs?: number }} options
 */
export function createF13Service(db, options = {}) {
  const signingSecret = requireSigningSecret(options?.signingSecret);
  const maxAttempts = Number(options?.maxAttempts) || DEFAULT_MAX_ATTEMPTS;
  const baseBackoffMs =
    Number(options?.baseBackoffMs) || DEFAULT_BASE_BACKOFF_MS;
  const adapter = createF13Adapter(db);
  const breaker = createSlidingWindowBreaker({
    failureThreshold:
      Number(options?.failureThreshold) || CIRCUIT_FAILURE_THRESHOLD,
    windowMs: Number(options?.windowMs) || CIRCUIT_WINDOW_MS,
  });

  function buildSes2Fallback({
    reason,
    tenantId,
    bridgeId,
    workflowName,
    idempotencyKey,
    enqueueLatencyMs,
  }) {
    return {
      run: null,
      idempotentHit: false,
      degraded: true,
      fallbackUsed: true,
      fallbackCode: '[SES-2]',
      reason,
      contract: F13_CONTRACT,
      eventType: F13_EVENT_TYPE,
      tenantId,
      bridgeId,
      workflowName,
      idempotencyKey,
      enqueueLatencyMs,
      circuitState: breaker.snapshot(),
    };
  }

  return {
    contract: F13_CONTRACT,
    eventType: F13_EVENT_TYPE,
    tableName: F13_TABLE,

    /**
     * Validate DAG, build & sign CloudEvents 1.0 envelope, and persist idempotently
     * into the transactional outbox (`gods_eye_f13_workflow_runs`).
     */
    enqueueWorkflowEvent({
      tenantId,
      actorId = 'system',
      bridgeId = 'default-bridge',
      workflowName,
      dag,
      eventType = F13_EVENT_TYPE,
      data = {},
      idempotencyKey,
      simulateFailure = false,
    }) {
      const startNs = process.hrtime.bigint();
      const scopedTenantId = requireTenantId(tenantId);
      const resolvedWorkflowName =
        typeof workflowName === 'string' && workflowName.trim()
          ? workflowName.trim()
          : '';
      if (!resolvedWorkflowName) {
        throw createHttpError(
          400,
          'INVALID_WORKFLOW_NAME',
          'A non-empty workflowName is required',
        );
      }
      const resolvedBridgeId =
        typeof bridgeId === 'string' && bridgeId.trim()
          ? bridgeId.trim()
          : 'default-bridge';
      const resolvedIdempotencyKey =
        typeof idempotencyKey === 'string' && idempotencyKey.trim()
          ? idempotencyKey.trim()
          : crypto.randomUUID();
      const resolvedEventType =
        typeof eventType === 'string' && eventType.trim()
          ? eventType.trim()
          : F13_EVENT_TYPE;

      const dagValidation = validateWorkflowDag(dag);

      const existing = adapter.findRunByIdempotencyKey(
        scopedTenantId,
        resolvedIdempotencyKey,
      );
      if (existing) {
        return {
          run: existing,
          idempotentHit: true,
          fallbackUsed: false,
          signatureVerified: verifyCloudEventSignature(
            existing.envelope,
            existing.signatureHex,
            signingSecret,
          ),
          topologicalOrder: dagValidation.topologicalOrder,
          enqueueLatencyMs: existing.enqueueLatencyMs,
          circuitState: breaker.snapshot(),
        };
      }

      if (breaker.isOpen()) {
        const elapsedMs = Number(
          (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3),
        );
        return buildSes2Fallback({
          reason: 'circuit_open',
          tenantId: scopedTenantId,
          bridgeId: resolvedBridgeId,
          workflowName: resolvedWorkflowName,
          idempotencyKey: resolvedIdempotencyKey,
          enqueueLatencyMs: elapsedMs,
        });
      }

      if (simulateFailure) {
        breaker.recordFailure();
        const elapsedMs = Number(
          (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3),
        );
        return buildSes2Fallback({
          reason: 'simulated_bridge_failure',
          tenantId: scopedTenantId,
          bridgeId: resolvedBridgeId,
          workflowName: resolvedWorkflowName,
          idempotencyKey: resolvedIdempotencyKey,
          enqueueLatencyMs: elapsedMs,
        });
      }

      try {
        const eventId = crypto.randomUUID();
        const nowIso = new Date().toISOString();
        const normalizedDag = {
          nodes: dagValidation.nodes,
          edges: dagValidation.edges,
        };
        const envelope = buildCloudEventEnvelope({
          eventId,
          bridgeId: resolvedBridgeId,
          eventType: resolvedEventType,
          workflowName: resolvedWorkflowName,
          tenantId: scopedTenantId,
          actorId,
          idempotencyKey: resolvedIdempotencyKey,
          topologicalOrder: dagValidation.topologicalOrder,
          data,
          nowIso,
        });
        const signatureHex = signCloudEvent(envelope, signingSecret);
        const enqueueLatencyMs = Number(
          (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3),
        );

        const inserted = adapter.insertWorkflowRun({
          tenantId: scopedTenantId,
          bridgeId: resolvedBridgeId,
          eventId,
          eventType: resolvedEventType,
          workflowName: resolvedWorkflowName,
          idempotencyKey: resolvedIdempotencyKey,
          dag: normalizedDag,
          envelope,
          signatureHex,
          status: 'pending',
          attemptCount: 0,
          enqueueLatencyMs,
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        breaker.recordSuccess();

        return {
          run: inserted.run,
          idempotentHit: inserted.idempotentHit,
          fallbackUsed: false,
          signatureVerified: true,
          topologicalOrder: dagValidation.topologicalOrder,
          enqueueLatencyMs: inserted.run.enqueueLatencyMs,
          circuitState: breaker.snapshot(),
        };
      } catch (err) {
        breaker.recordFailure();
        const elapsedMs = Number(
          (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(3),
        );
        return buildSes2Fallback({
          reason: err?.message || 'outbox_enqueue_error',
          tenantId: scopedTenantId,
          bridgeId: resolvedBridgeId,
          workflowName: resolvedWorkflowName,
          idempotencyKey: resolvedIdempotencyKey,
          enqueueLatencyMs: elapsedMs,
        });
      }
    },

    /**
     * Poll `pending` and `retry_scheduled` rows in FIFO order.
     * Succeeded rows transition to `delivered` with topological execution trace;
     * failed rows increment `attempt_count` with exponential jitter backoff
     * (`retry_scheduled` -> `dead_letter` after 5 attempts).
     */
    pollOutbox({
      tenantId,
      limit = 20,
      failIds = [],
      respectRetrySchedule = false,
      nowMs = Date.now(),
    }) {
      const scopedTenantId = requireTenantId(tenantId);
      const failSet = new Set(Array.isArray(failIds) ? failIds : []);
      const nowIso = new Date(nowMs).toISOString();

      const pollableRuns = adapter.listPollableRuns(scopedTenantId, {
        limit,
        respectRetrySchedule,
        nowIso,
      });

      let deliveredCount = 0;
      let retryScheduledCount = 0;
      let deadLetterCount = 0;
      const processedRuns = [];

      for (const run of pollableRuns) {
        const signatureValid = verifyCloudEventSignature(
          run.envelope,
          run.signatureHex,
          signingSecret,
        );
        const shouldFail =
          !signatureValid ||
          failSet.has(run.id) ||
          failSet.has(run.eventId) ||
          failSet.has(run.idempotencyKey);

        const nextAttempt = run.attemptCount + 1;

        if (shouldFail) {
          breaker.recordFailure(nowMs);
          const errorReason = !signatureValid
            ? 'INVALID_CLOUDEVENT_SIGNATURE'
            : `DELIVERY_FAILED_ATTEMPT_${nextAttempt}`;
          const isDeadLetter = nextAttempt >= maxAttempts;
          const nextStatus = isDeadLetter ? 'dead_letter' : 'retry_scheduled';
          const backoffMs = isDeadLetter
            ? 0
            : computeExponentialJitterBackoffMs(nextAttempt, baseBackoffMs);
          const nextRetryAt = isDeadLetter
            ? null
            : new Date(nowMs + backoffMs).toISOString();

          const updated = adapter.updateWorkflowRunDelivery({
            tenantId: scopedTenantId,
            id: run.id,
            status: nextStatus,
            attemptCount: nextAttempt,
            nextRetryAt,
            lastError: errorReason,
            result: {
              failedAt: nowIso,
              attempt: nextAttempt,
              maxAttempts,
              backoffMs,
              deadLettered: isDeadLetter,
              reason: errorReason,
            },
            updatedAt: nowIso,
          });

          if (isDeadLetter) {
            deadLetterCount += 1;
          } else {
            retryScheduledCount += 1;
          }
          processedRuns.push(updated);
          continue;
        }

        const dagValidation = validateWorkflowDag(run.dag);
        const executionTrace = dagValidation.orderedNodes.map(
          (node, index) => ({
            step: index + 1,
            nodeId: node.id,
            action: node.action,
            status: 'completed',
            executedAt: nowIso,
          }),
        );

        const updated = adapter.updateWorkflowRunDelivery({
          tenantId: scopedTenantId,
          id: run.id,
          status: 'delivered',
          attemptCount: nextAttempt,
          nextRetryAt: null,
          lastError: null,
          result: {
            deliveredAt: nowIso,
            contract: F13_CONTRACT,
            signatureVerified: true,
            topologicalOrder: dagValidation.topologicalOrder,
            executionTrace,
          },
          updatedAt: nowIso,
        });

        breaker.recordSuccess(nowMs);
        deliveredCount += 1;
        processedRuns.push(updated);
      }

      return {
        polled: pollableRuns.length,
        deliveredCount,
        retryScheduledCount,
        deadLetterCount,
        runs: processedRuns,
        circuitState: breaker.snapshot(nowMs),
      };
    },

    /**
     * List workflow runs for a tenant with optional status and limit filters.
     */
    listRuns(tenantIdOrParams, options = {}) {
      if (typeof tenantIdOrParams === 'object' && tenantIdOrParams !== null) {
        return adapter.listWorkflowRuns(tenantIdOrParams.tenantId, {
          status: tenantIdOrParams.status ?? null,
          limit: tenantIdOrParams.limit ?? 50,
          offset: tenantIdOrParams.offset ?? 0,
        });
      }
      return adapter.listWorkflowRuns(tenantIdOrParams, options);
    },

    getRunById(tenantId, id) {
      return adapter.getRunById(tenantId, id);
    },

    // Full CRUD on primary table: gods_eye_cloudevents_outbox_f13
    create(params) {
      const scopedTenantId = requireTenantId(params?.tenantId);
      const dag = params?.dag ?? params?.payload?.dag;
      let nextPayload = params?.payload ?? {};
      if (dag !== undefined) {
        const validated = validateWorkflowDag(dag);
        nextPayload = {
          ...nextPayload,
          dag: { nodes: validated.nodes, edges: validated.edges },
          topologicalOrder: validated.topologicalOrder,
        };
      }
      return adapter.create({
        ...params,
        tenantId: scopedTenantId,
        payload: nextPayload,
      });
    },

    getById(tenantIdOrParams, maybeId) {
      return adapter.getById(tenantIdOrParams, maybeId);
    },

    list(tenantIdOrParams, options = {}) {
      return adapter.list(tenantIdOrParams, options);
    },

    update(params) {
      const scopedTenantId = requireTenantId(params?.tenantId);
      const dag = params?.dag ?? params?.payload?.dag;
      let nextPayload = params?.payload;
      if (dag !== undefined) {
        const validated = validateWorkflowDag(dag);
        nextPayload = {
          ...(nextPayload ?? {}),
          dag: { nodes: validated.nodes, edges: validated.edges },
          topologicalOrder: validated.topologicalOrder,
        };
      }
      return adapter.update({
        ...params,
        tenantId: scopedTenantId,
        ...(nextPayload !== undefined ? { payload: nextPayload } : {}),
      });
    },

    remove(tenantIdOrParams, maybeId, maybeActorId) {
      return adapter.remove(tenantIdOrParams, maybeId, maybeActorId);
    },

    signEvent(envelope) {
      return signCloudEvent(envelope, signingSecret);
    },

    verifyEvent(envelope, signatureHex) {
      return verifyCloudEventSignature(envelope, signatureHex, signingSecret);
    },

    getCircuitState() {
      return breaker.snapshot();
    },
  };
}
