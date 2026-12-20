import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF21Adapter,
  F21_CONTRACT,
  F21_EVENT_TYPE,
  F21_TABLE,
} from './edge_caching_streaming_latency_optimization_adapter.js';

export { F21_CONTRACT, F21_EVENT_TYPE, F21_TABLE };

function serviceError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

export function computePercentile(values, p = 95) {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values]
    .map(Number)
    .filter(Number.isFinite)
    .sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(4));
}

/**
 * Layer 2 domain service for R32-F21 (Edge Caching, Streaming & Latency Optimization).
 * Implements singleflight request coalescing, SQLite-backed adaptive LRU caching,
 * P95 latency reduction benchmarking (>= 40% SLA), and sliding-window circuit breaker + [SES-2].
 */
export function createF21Service(db, { maxEntriesPerTenant = 256 } = {}) {
  const adapter = createF21Adapter(db, { maxEntriesPerTenant });
  const inFlight = new Map();
  let coalescedCount = 0;

  const failureTimestamps = [];
  let openUntilMs = 0;

  const breaker = {
    isOpen(now = Date.now()) {
      return openUntilMs > now;
    },
    recordFailure(now = Date.now()) {
      const cutoff = now - 30_000;
      while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
        failureTimestamps.shift();
      }
      failureTimestamps.push(now);
      if (failureTimestamps.length >= 5) openUntilMs = now + 30_000;
    },
    recordSuccess() {
      failureTimestamps.length = 0;
      openUntilMs = 0;
    },
    snapshot(now = Date.now()) {
      return {
        state: openUntilMs > now ? 'OPEN' : 'CLOSED',
        isOpen: openUntilMs > now,
        failuresInWindow: failureTimestamps.filter((t) => t >= now - 30_000)
          .length,
        failureThreshold: 5,
        windowMs: 30_000,
      };
    },
  };

  function buildCloudEvent(tenantId, subjectId, data) {
    return {
      specversion: '1.0',
      id: `evt_${crypto.randomBytes(8).toString('hex')}`,
      source: `/tenants/${tenantId}/core/perf`,
      type: F21_EVENT_TYPE,
      datacontenttype: 'application/json',
      time: new Date().toISOString(),
      subject: subjectId,
      data,
    };
  }

  async function fetchCoalesced({
    tenantId,
    cacheKey,
    ttlMs = 30_000,
    originPayload = null,
    originDelayMs = 0,
    simulateFailure = false,
  }) {
    const startMs = performance.now();
    const key = String(cacheKey || '').trim();
    if (!key) {
      throw serviceError(400, 'INVALID_CACHE_KEY', 'cacheKey is required');
    }

    if (simulateFailure) {
      breaker.recordFailure();
      const latencyMs = Number((performance.now() - startMs).toFixed(4));
      if (breaker.isOpen()) {
        return {
          degradedFallback: true,
          fallbackTag: '[SES-2]',
          cacheHit: false,
          coalesced: false,
          circuit: breaker.snapshot(),
          latencyMs,
        };
      }
      throw serviceError(
        502,
        'ORIGIN_FETCH_FAILED',
        'Simulated edge origin failure',
      );
    }

    if (breaker.isOpen()) {
      const latencyMs = Number((performance.now() - startMs).toFixed(4));
      return {
        degradedFallback: true,
        fallbackTag: '[SES-2]',
        cacheHit: false,
        coalesced: false,
        circuit: breaker.snapshot(),
        latencyMs,
      };
    }

    const cached = adapter.getCacheEntry(tenantId, key);
    if (cached) {
      breaker.recordSuccess();
      const latencyMs = Number((performance.now() - startMs).toFixed(4));
      return {
        degradedFallback: false,
        cacheHit: true,
        coalesced: false,
        entry: cached,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, key, {
          cacheHit: true,
          checksum: cached.checksum,
          latencyMs,
        }),
      };
    }

    const flightKey = `${tenantId}::${key}`;
    if (inFlight.has(flightKey)) {
      coalescedCount += 1;
      const entry = await inFlight.get(flightKey);
      const latencyMs = Number((performance.now() - startMs).toFixed(4));
      return {
        degradedFallback: false,
        cacheHit: false,
        coalesced: true,
        entry,
        latencyMs,
      };
    }

    const promise = (async () => {
      const delay = Math.min(250, Math.max(0, Number(originDelayMs) || 0));
      if (delay > 0) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
      const value =
        originPayload !== null && originPayload !== undefined
          ? originPayload
          : { key, resolvedAt: new Date().toISOString() };
      return adapter.setCacheEntry({ tenantId, cacheKey: key, value, ttlMs });
    })();

    inFlight.set(flightKey, promise);
    try {
      const entry = await promise;
      breaker.recordSuccess();
      const latencyMs = Number((performance.now() - startMs).toFixed(4));
      return {
        degradedFallback: false,
        cacheHit: false,
        coalesced: false,
        entry,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, key, {
          cacheHit: false,
          checksum: entry.checksum,
          latencyMs,
        }),
      };
    } finally {
      inFlight.delete(flightKey);
    }
  }

  function evaluateBenchmark({
    tenantId,
    baselineLatenciesMs = [],
    optimizedLatenciesMs = [],
  }) {
    if (
      !Array.isArray(baselineLatenciesMs) ||
      baselineLatenciesMs.length === 0 ||
      !Array.isArray(optimizedLatenciesMs) ||
      optimizedLatenciesMs.length === 0
    ) {
      throw serviceError(
        400,
        'INVALID_BENCHMARK_SAMPLES',
        'baselineLatenciesMs and optimizedLatenciesMs must be non-empty arrays',
      );
    }
    const baselineP95Ms = computePercentile(baselineLatenciesMs, 95);
    const optimizedP95Ms = computePercentile(optimizedLatenciesMs, 95);
    const reductionPct =
      baselineP95Ms > 0
        ? Number(
            (((baselineP95Ms - optimizedP95Ms) / baselineP95Ms) * 100).toFixed(
              2,
            ),
          )
        : 0;
    const slaCompliant = reductionPct >= 40;
    return {
      contract: F21_CONTRACT,
      baselineP95Ms,
      optimizedP95Ms,
      reductionPct,
      slaTargetReductionPct: 40,
      slaCompliant,
      cloudEvent: buildCloudEvent(tenantId, 'benchmark', {
        baselineP95Ms,
        optimizedP95Ms,
        reductionPct,
        slaCompliant,
      }),
    };
  }

  return {
    contract: F21_CONTRACT,
    eventType: F21_EVENT_TYPE,
    create({ tenantId, actorId, title, status, idempotencyKey, payload }) {
      if (!title || typeof title !== 'string' || !title.trim()) {
        throw serviceError(400, 'VALIDATION_ERROR', 'title is required');
      }
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return { ...cached, idempotentHit: true };
      }
      const created = adapter.create({
        tenantId,
        actorId,
        title: title.trim(),
        status: status || 'active',
        payload: {
          contract: F21_CONTRACT,
          ...payload,
        },
      });
      const response = {
        record: created.record,
        idempotentHit: false,
        cloudEvent: buildCloudEvent(tenantId, created.record.id, {
          status: created.record.status,
        }),
      };
      if (idempotencyKey) {
        adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },
    getById: (tenantId, id) => adapter.getById({ tenantId, id }),
    list: (tenantId, opts = {}) => adapter.list({ tenantId, ...opts }).items,
    update: ({
      tenantId,
      actorId,
      id,
      expectedVersion,
      title,
      status,
      payload,
    }) => {
      const res = adapter.update({
        tenantId,
        actorId,
        id,
        expectedVersion,
        title,
        status,
        payload,
      });
      return res.record || res;
    },
    remove: (tenantId, id, actorId = 'system') =>
      Boolean(adapter.delete({ tenantId, id, actorId })?.deleted),
    fetchCoalesced,
    invalidateCacheKey: (tenantId, cacheKey) =>
      adapter.invalidateCacheKey(tenantId, cacheKey),
    listCacheEntries: (tenantId, opts) =>
      adapter.listCacheEntries(tenantId, opts),
    evaluateBenchmark,
    getTelemetry: (tenantId) => ({
      featureId: 'R32-F21',
      contract: F21_CONTRACT,
      circuit: breaker.snapshot(),
      coalescedCount,
      cachedEntriesCount: adapter.listCacheEntries(tenantId, { limit: 200 })
        .length,
    }),
  };
}
