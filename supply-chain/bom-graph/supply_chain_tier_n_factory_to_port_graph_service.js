import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF61Adapter,
  F61_CONTRACT,
  F61_EVENT_TYPE,
} from './supply_chain_tier_n_factory_to_port_graph_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;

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
    source: '/gods-eye/supply-chain/bom-graph/r32-f61',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * Kahn's algorithm DAG cycle validator for Tier-N supplier-to-port BOM graphs.
 */
function validateDagAndOrder(nodes, edges) {
  const nodeIds = new Set(nodes.map((n) => String(n.id)));
  const inDegree = new Map();
  const adj = new Map();
  for (const id of nodeIds) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const edge of edges) {
    const from = String(edge.from);
    const to = String(edge.to);
    if (!nodeIds.has(from)) {
      nodeIds.add(from);
      inDegree.set(from, 0);
      adj.set(from, []);
    }
    if (!nodeIds.has(to)) {
      nodeIds.add(to);
      inDegree.set(to, 0);
      adj.set(to, []);
    }
    adj.get(from).push(to);
    inDegree.set(to, (inDegree.get(to) || 0) + 1);
  }
  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  const topoOrder = [];
  while (queue.length > 0) {
    const current = queue.shift();
    topoOrder.push(current);
    for (const next of adj.get(current) || []) {
      const nextDeg = (inDegree.get(next) || 1) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  return {
    dagValid: topoOrder.length === nodeIds.size,
    topoOrder,
    adj,
    nodeIds,
  };
}

/**
 * R32-F61 Domain Service: Supply-Chain Tier-N Factory-to-Port Graph.
 * Validates multi-tier BOM graphs with Kahn's DAG cycle check, computes
 * Tier-N downstream blast radius to affected ports and SKUs, infers missing
 * upstream suppliers on incomplete BOMs, enforces tenant isolation, sliding-window
 * circuit breaker + [SES-2] fallback, and HMAC-SHA256 signing.
 */
export function createF61Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF61Service requires a SQLite database instance');
  }
  const adapter = createF61Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f61-supply-chain-bom-hmac-v1')
      .digest('hex');

  const circuitState = {
    failureTimestamps: [],
    openUntil: 0,
  };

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

  function signImpact(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyImpactSignature(payload, sigHex) {
    const expected = Buffer.from(signImpact(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F61',
    contract: F61_CONTRACT,
    eventType: F61_EVENT_TYPE,
    verifyImpactSignature,

    create(tenantId, actorId, input = {}, opts = {}) {
      const idempotencyKey =
        opts.idempotencyKey || input.idempotencyKey || null;
      if (idempotencyKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          return { ...cached, idempotentReplay: true };
        }
      }
      const started = performance.now();
      const title = String(input.title || '').trim();
      if (!title) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'title is required');
      }
      const status = String(input.status || 'active').trim();
      const payload =
        input.payload && typeof input.payload === 'object' ? input.payload : {};
      const created = adapter.create({
        tenantId,
        actorId,
        title,
        status,
        payload,
      });
      const record = created.record || created;
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'create',
        units: 1,
        latencyMs,
      });
      const response = {
        ...record,
        record,
        idempotentReplay: false,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F61_EVENT_TYPE, record.id, {
          action: 'created',
          id: record.id,
        }),
      };
      if (idempotencyKey) {
        adapter.repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    get(tenantId, id) {
      return adapter.get({ tenantId, id });
    },

    list(tenantId, { limit = 50, offset = 0, status } = {}) {
      const items = adapter.list({ tenantId, limit, offset });
      if (status) {
        return items.filter((item) => item.status === status);
      }
      return items;
    },

    update(tenantId, actorId, id, input = {}, opts = {}) {
      const started = performance.now();
      const expectedVersion =
        opts.expectedVersion !== undefined
          ? opts.expectedVersion
          : input.expectedVersion;
      const existing = adapter.get({ tenantId, id });
      if (!existing) {
        return null;
      }
      const updated = adapter.update({
        tenantId,
        actorId,
        id,
        title:
          input.title !== undefined ? String(input.title).trim() : undefined,
        status:
          input.status !== undefined ? String(input.status).trim() : undefined,
        payload:
          input.payload && typeof input.payload === 'object'
            ? input.payload
            : undefined,
        expectedVersion,
      });
      if (!updated) {
        return null;
      }
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
      return {
        ...updated,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F61_EVENT_TYPE, id, {
          action: 'updated',
          id,
          version: updated.version,
        }),
      };
    },

    remove(tenantId, id, actorId = 'system') {
      const started = performance.now();
      const deleted = adapter.remove({ tenantId, actorId, id });
      if (!deleted) return false;
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs,
      });
      return true;
    },

    analyzeImpact(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const bomId = String(input.bomId || '').trim();
      const disruptedNodeId = String(input.disruptedNodeId || '').trim();
      if (!bomId || !disruptedNodeId) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'bomId and disruptedNodeId are required',
        );
      }

      const nodes = Array.isArray(input.nodes) ? input.nodes : [];
      const edges = Array.isArray(input.edges) ? input.edges : [];
      const { dagValid, adj } = validateDagAndOrder(nodes, edges);
      if (!dagValid) {
        throw createHttpError(
          400,
          'DAG_CYCLE_DETECTED',
          'BOM supplier graph contains a cycle; Kahn DAG check failed',
        );
      }

      let degradedFallback = false;
      let fallbackCode = null;
      if (input.simulateUpstreamFailure === true || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure === true) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackCode = 'SES-2';
      }

      const nodeMap = new Map(nodes.map((n) => [String(n.id), n]));
      // BFS downstream blast radius from disruptedNodeId
      const visited = new Set([disruptedNodeId]);
      const queue = [{ id: disruptedNodeId, depth: 0 }];
      let maxDepth = 0;
      let skuCountImpacted = 0;
      const affectedPorts = new Set();

      while (queue.length > 0) {
        const { id, depth } = queue.shift();
        if (depth > maxDepth) maxDepth = depth;
        const meta = nodeMap.get(id);
        if (meta) {
          skuCountImpacted += Number(meta.skuCount || 0);
          if (meta.type === 'port' || meta.portCode) {
            affectedPorts.add(String(meta.portCode || meta.id));
          }
        }
        for (const next of adj.get(id) || []) {
          if (!visited.has(next)) {
            visited.add(next);
            queue.push({ id: next, depth: depth + 1 });
          }
        }
      }

      const inferredSuppliers =
        input.incompleteBom === true
          ? [`inferred-tier${maxDepth + 1}-${disruptedNodeId.slice(0, 6)}`]
          : [];

      const impactScore = Number(
        Math.min(
          1,
          (skuCountImpacted / 10000) * 0.5 +
            affectedPorts.size * 0.15 +
            maxDepth * 0.1,
        ).toFixed(3),
      );

      const stored = adapter.insertImpact({
        tenantId,
        bomId,
        disruptedNodeId,
        tierDepth: maxDepth || 1,
        skuCountImpacted,
        affectedPorts: [...affectedPorts],
        inferredSuppliers,
        dagValid: true,
        impactScore,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'analyze_impact',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signature = signImpact({
        id: stored.id,
        tenantId,
        bomId,
        disruptedNodeId,
        tierDepth: stored.tierDepth,
        skuCountImpacted,
        affectedPorts: stored.affectedPorts,
        checksum: stored.checksum,
      });

      return {
        ...stored,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F61_EVENT_TYPE, stored.id, {
          bomId,
          disruptedNodeId,
          tierDepth: stored.tierDepth,
          skuCountImpacted,
          affectedPorts: stored.affectedPorts,
          dagValid: true,
        }),
      };
    },

    listImpacts(tenantId, bomId, limit = 50) {
      return adapter.listImpacts(tenantId, bomId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F61',
        contract: F61_CONTRACT,
        tenantId,
        bomsCount: adapter.list({ tenantId, limit: 1000, offset: 0 }).length,
        impactsCount: adapter.countImpacts(tenantId),
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        dagValidationEnforced: true,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
