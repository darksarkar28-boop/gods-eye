import crypto from 'node:crypto';
import {
  createF80Adapter,
  F80_CONTRACT,
  F80_EVENT_TYPE,
} from './autonomous_natural_language_ai_execution_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const ALLOWED_MCP_TOOLS = new Set([
  'query_geospatial_feeds',
  'render_3d_glb_overlay',
  'correlate_adsb_ais_anomalies',
  'exec_realtime_voice_command',
  'export_blender_scene',
]);

function createHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function buildCloudEvent(tenantId, type, subject, data) {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: '/gods-eye/ai/autonomous-nl-execution/r32-f80',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

function kahnTopologicalSort(nodes, edges) {
  const inDegree = new Map();
  const adj = new Map();
  for (const n of nodes) {
    inDegree.set(n, 0);
    adj.set(n, []);
  }
  for (const [from, to] of edges) {
    if (!adj.has(from) || !adj.has(to)) {
      throw createHttpError(
        400,
        'INVALID_DAG_EDGE',
        `Unknown DAG node in edge ${from} -> ${to}`,
      );
    }
    adj.get(from).push(to);
    inDegree.set(to, (inDegree.get(to) || 0) + 1);
  }
  const queue = [];
  for (const [n, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(n);
  }
  const order = [];
  while (queue.length > 0) {
    const cur = queue.shift();
    order.push(cur);
    for (const nxt of adj.get(cur)) {
      const nextDeg = inDegree.get(nxt) - 1;
      inDegree.set(nxt, nextDeg);
      if (nextDeg === 0) queue.push(nxt);
    }
  }
  if (order.length !== nodes.length) {
    throw createHttpError(
      422,
      'DAG_CYCLE_DETECTED',
      'Autonomous execution plan contains a cyclic dependency',
    );
  }
  return order;
}

export function createF80Service({ db, hmacKey } = {}) {
  if (!db)
    throw new Error('createF80Service requires a SQLite database instance');
  const adapter = createF80Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f80-autonomous-nl-hmac-v1')
      .digest('hex');

  const circuitState = { failureTimestamps: [], openUntil: 0 };

  function isCircuitOpen(now) {
    circuitState.failureTimestamps = circuitState.failureTimestamps.filter(
      (ts) => now - ts <= CIRCUIT_WINDOW_MS,
    );
    return now < circuitState.openUntil;
  }

  function recordCircuitFailure(now) {
    circuitState.failureTimestamps.push(now);
    circuitState.failureTimestamps = circuitState.failureTimestamps.filter(
      (ts) => now - ts <= CIRCUIT_WINDOW_MS,
    );
    if (circuitState.failureTimestamps.length >= CIRCUIT_FAILURE_THRESHOLD) {
      circuitState.openUntil = now + CIRCUIT_WINDOW_MS;
    }
  }

  function signExecution(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  return {
    featureId: 'R32-F80',
    contract: F80_CONTRACT,
    eventType: F80_EVENT_TYPE,

    create(tenantId, actorId, input = {}, opts = {}) {
      const idemKey = opts.idempotencyKey || input.idempotencyKey;
      if (idemKey) {
        const cached = adapter.repo.getIdempotent({
          tenantId,
          idempotencyKey: idemKey,
        });
        if (cached) return { ...cached, idempotentReplay: true };
      }
      const title = String(input.title || '').trim();
      if (title.length < 3 || title.length > 160) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'title must be 3-160 characters',
        );
      }
      const created = adapter.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: input.payload || { tools: Array.from(ALLOWED_MCP_TOOLS) },
        idempotencyKey: idemKey,
      });
      if (idemKey)
        adapter.repo.saveIdempotent({
          tenantId,
          idempotencyKey: idemKey,
          response: created,
        });
      return created;
    },
    get(tenantId, id) {
      return adapter.get({ tenantId, id });
    },
    list(tenantId, opts = {}) {
      return adapter.list({ tenantId, ...opts });
    },
    update(tenantId, actorId, id, input = {}, opts = {}) {
      return adapter.update({
        tenantId,
        actorId,
        id,
        title: input.title,
        status: input.status,
        payload: input.payload,
        expectedVersion: opts.expectedVersion ?? input.expectedVersion,
      });
    },
    remove(tenantId, id, actorId) {
      return adapter.remove({ tenantId, id, actorId });
    },
    executeAutonomousPlan(tenantId, actorId, input = {}) {
      const now = Date.now();
      if (isCircuitOpen(now)) {
        throw createHttpError(
          503,
          'CIRCUIT_OPEN',
          'Autonomous NL execution circuit breaker is open',
        );
      }
      if (input.simulateMcpFailure) {
        recordCircuitFailure(now);
        throw createHttpError(
          502,
          'MCP_EXEC_ERROR',
          'godseye-mcp execution failure',
        );
      }
      const nlPrompt = String(input.nlPrompt || '').trim();
      if (nlPrompt.length < 5) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'nlPrompt must be at least 5 characters',
        );
      }
      const mcpTools =
        Array.isArray(input.mcpTools) && input.mcpTools.length > 0
          ? input.mcpTools
          : [
              'query_geospatial_feeds',
              'correlate_adsb_ais_anomalies',
              'export_blender_scene',
            ];
      for (const tool of mcpTools) {
        if (!ALLOWED_MCP_TOOLS.has(tool)) {
          throw createHttpError(
            403,
            'MCP_TOOL_DENIED',
            `Disallowed MCP tool: ${tool}`,
          );
        }
      }
      const edges = Array.isArray(input.edges)
        ? input.edges
        : mcpTools.slice(0, -1).map((t, idx) => [t, mcpTools[idx + 1]]);
      const dagOrder = kahnTopologicalSort(mcpTools, edges);
      const sessionId = String(input.sessionId || 'default-nl-session').trim();
      const executionSig = signExecution({
        tenantId,
        sessionId,
        nlPrompt,
        dagOrder,
      });
      const plan = adapter.insertPlan({
        tenantId,
        sessionId,
        nlPrompt,
        mcpTools,
        dagOrder,
        guardrailStatus: 'approved',
        executionSig,
      });
      return {
        ...plan,
        actorId,
        cloudEvent: buildCloudEvent(tenantId, F80_EVENT_TYPE, sessionId, plan),
      };
    },
    listPlans(tenantId, sessionId, limit = 50) {
      return adapter.listPlans(tenantId, sessionId, limit);
    },
    getTelemetry(tenantId) {
      const records = adapter.list({ tenantId, limit: 1000 });
      return {
        featureId: 'R32-F80',
        tenantId,
        totalRecords: records.length,
        totalPlans: adapter.countPlans(tenantId),
        circuitOpen: isCircuitOpen(Date.now()),
        allowedMcpTools: Array.from(ALLOWED_MCP_TOOLS),
      };
    },
  };
}
