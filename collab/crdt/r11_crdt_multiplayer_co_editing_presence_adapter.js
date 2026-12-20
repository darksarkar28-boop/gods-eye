import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

export const F22_CONTRACT = 'OWN-06';
export const F22_CONTRACT_SCHEMA = 'contracts.collab.yjs.ws.v1';
export const F22_EVENT_TYPE =
  'com.aether.r32.r11_crdt_multiplayer_co_editing_presence.v1';
export const F22_FEATURE_ID = 'R32-F22';
export const F22_SLA_TARGET_MS = 40;
export const F22_BREAKER_THRESHOLD = 5;
export const F22_BREAKER_WINDOW_MS = 30_000;

/**
 * Canonical JSON serialization for deterministic SHA-256 hashing.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${canonicalizeJson(value[key])}`)
    .join(',')}}`;
}

/**
 * Compute real SHA-256 hex digest over canonical JSON.
 * @param {unknown} value
 * @returns {string}
 */
export function computeSha256(value) {
  return crypto
    .createHash('sha256')
    .update(canonicalizeJson(value), 'utf8')
    .digest('hex');
}

/**
 * Compute percentile from numeric samples (e.g. p = 95).
 * @param {number[]} values
 * @param {number} percentile
 * @returns {number}
 */
export function computePercentile(values, percentile = 95) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(3));
}

/**
 * Build a CloudEvents 1.0 structured envelope for R32-F22.
 * @param {{ subject: string, tenantId: string, data: unknown, source?: string, type?: string }} params
 */
export function buildF22CloudEvent({
  subject,
  tenantId,
  data,
  source = '/gods-eye/collab/crdt/r32-f22',
  type = F22_EVENT_TYPE,
}) {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    type,
    source,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    contract: F22_CONTRACT,
    contractSchema: F22_CONTRACT_SCHEMA,
    data,
  };
}

/**
 * Create a sliding-window circuit breaker (default: 5 failures / 30s window)
 * with deterministic [SES-2] fallback execution.
 * @param {{ failureThreshold?: number, windowMs?: number, cooldownMs?: number }} [options]
 */
export function createSlidingWindowBreaker({
  failureThreshold = F22_BREAKER_THRESHOLD,
  windowMs = F22_BREAKER_WINDOW_MS,
  cooldownMs = F22_BREAKER_WINDOW_MS,
} = {}) {
  const failureTimestamps = [];
  let openUntilMs = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
      failureTimestamps.shift();
    }
  };

  const getState = (nowMs = Date.now()) => {
    prune(nowMs);
    if (openUntilMs > nowMs) return 'OPEN';
    if (openUntilMs > 0 && openUntilMs <= nowMs) return 'HALF_OPEN';
    if (failureTimestamps.length > 0) return 'DEGRADED';
    return 'CLOSED';
  };

  return {
    getState,
    getMetrics(nowMs = Date.now()) {
      prune(nowMs);
      return {
        state: getState(nowMs),
        recentFailures: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openUntilMs: openUntilMs > nowMs ? openUntilMs : null,
      };
    },
    execute(primaryFn, fallbackFn, nowMs = Date.now()) {
      prune(nowMs);
      if (openUntilMs > nowMs) {
        const result = fallbackFn({
          reason: 'circuit_open',
          protocol: 'SES-2',
          openUntilMs,
        });
        return {
          ok: false,
          fallbackUsed: true,
          circuitState: 'OPEN',
          result,
        };
      }
      try {
        const result = primaryFn();
        failureTimestamps.length = 0;
        openUntilMs = 0;
        return {
          ok: true,
          fallbackUsed: false,
          circuitState: 'CLOSED',
          result,
        };
      } catch (err) {
        failureTimestamps.push(nowMs);
        prune(nowMs);
        if (failureTimestamps.length >= failureThreshold) {
          openUntilMs = nowMs + cooldownMs;
        }
        const nextState = openUntilMs > nowMs ? 'OPEN' : 'DEGRADED';
        const result = fallbackFn({
          reason: err?.message || 'crdt_delta_failure',
          protocol: 'SES-2',
          circuitState: nextState,
        });
        return {
          ok: false,
          fallbackUsed: true,
          circuitState: nextState,
          error: err?.message || 'crdt_delta_failure',
          result,
        };
      }
    },
    reset() {
      failureTimestamps.length = 0;
      openUntilMs = 0;
    },
  };
}

/**
 * Validate required inputs for CRDT delta ingestion.
 * @param {{ tenantId?: string, docId?: string, clientId?: string, clock?: number, operations?: unknown[] }} input
 */
export function validateDeltaInput({
  tenantId,
  docId,
  clientId,
  clock,
  operations,
}) {
  if (!tenantId || typeof tenantId !== 'string') {
    const err = new Error('tenantId is required');
    err.statusCode = 400;
    err.code = 'INVALID_TENANT';
    throw err;
  }
  if (!docId || typeof docId !== 'string') {
    const err = new Error('docId is required');
    err.statusCode = 400;
    err.code = 'INVALID_DOC_ID';
    throw err;
  }
  if (!clientId || typeof clientId !== 'string') {
    const err = new Error('clientId is required');
    err.statusCode = 400;
    err.code = 'INVALID_CLIENT_ID';
    throw err;
  }
  if (!Array.isArray(operations) || operations.length === 0) {
    const err = new Error('operations must be a non-empty array');
    err.statusCode = 400;
    err.code = 'INVALID_OPERATIONS';
    throw err;
  }
  if (clock !== undefined && (!Number.isInteger(clock) || clock < 1)) {
    const err = new Error('clock must be a positive integer when provided');
    err.statusCode = 400;
    err.code = 'INVALID_CLOCK';
    throw err;
  }
}

/**
 * Deterministically merge ordered CRDT deltas (last-writer-wins by (clock, clientId, opIndex)).
 * Supports set/put, delete/remove, and append operations against a JSON document map.
 * @param {Array<{ clientId: string, clock: number, operations: Array<object> }>} deltas
 * @returns {Record<string, unknown>}
 */
export function mergeCrdtDeltas(deltas) {
  const ordered = [...deltas].sort((a, b) => {
    if (a.clock !== b.clock) return a.clock - b.clock;
    return String(a.clientId).localeCompare(String(b.clientId));
  });

  const state = {};
  for (const delta of ordered) {
    const ops = Array.isArray(delta.operations) ? delta.operations : [];
    for (const op of ops) {
      if (!op || typeof op !== 'object') continue;
      const type = String(op.type || op.op || 'set').toLowerCase();
      const key = op.key ?? op.path ?? null;
      if (key === null) continue;
      if (type === 'delete' || type === 'remove' || type === 'del') {
        delete state[key];
      } else if (type === 'append') {
        const current = Array.isArray(state[key]) ? state[key] : [];
        state[key] = [...current, op.value];
      } else {
        state[key] = op.value;
      }
    }
  }
  return state;
}

/**
 * Measure synchronous execution duration in milliseconds using node:perf_hooks.
 * @template T
 * @param {() => T} fn
 * @returns {{ value: T, latencyMs: number }}
 */
export function measureLatencyMs(fn) {
  const start = performance.now();
  const value = fn();
  const latencyMs = Number((performance.now() - start).toFixed(3));
  return { value, latencyMs };
}

/**
 * Create the Layer 1 adapter for R32-F22 (OWN-06 / contracts.collab.yjs.ws.v1).
 */
export function createF22Adapter() {
  const breaker = createSlidingWindowBreaker({
    failureThreshold: F22_BREAKER_THRESHOLD,
    windowMs: F22_BREAKER_WINDOW_MS,
    cooldownMs: F22_BREAKER_WINDOW_MS,
  });

  return {
    contract: F22_CONTRACT,
    contractSchema: F22_CONTRACT_SCHEMA,
    featureId: F22_FEATURE_ID,
    eventType: F22_EVENT_TYPE,
    slaTargetMs: F22_SLA_TARGET_MS,
    breaker,
    validateDeltaInput,
    computeChecksum: computeSha256,
    mergeDeltas: mergeCrdtDeltas,
    buildCloudEvent: buildF22CloudEvent,
    computePercentile,
    measureLatencyMs,
  };
}
