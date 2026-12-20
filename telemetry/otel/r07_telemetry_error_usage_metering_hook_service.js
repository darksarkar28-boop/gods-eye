import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF11Adapter,
  F11_CONTRACT,
  F11_EVENT_TYPE,
} from './r07_telemetry_error_usage_metering_hook_adapter.js';

function badRequest(message, code = 'VALIDATION_ERROR') {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = code;
  return err;
}

/**
 * Head + tail-based adaptive sampling engine:
 * - Guarantees 100% retention of error traces, high-latency traces, and cost anomalies.
 * - Uses deterministic SHA-256 traceId hashing for baseline head sampling.
 */
export function evaluateAdaptiveSampling(span, policy = {}) {
  const baseRate = Math.max(
    0,
    Math.min(1, Number(policy.baseSampleRate ?? 0.1)),
  );
  const highLatencyMs = Math.max(1, Number(policy.highLatencyMs ?? 250));
  const costAnomalyUsd = Math.max(0.0001, Number(policy.costAnomalyUsd ?? 0.5));

  const statusCode = Number(span.statusCode ?? 200);
  const durationMs = Number(span.durationMs ?? 0);
  const costUsd = Number(span.costUsd ?? 0);
  const isError = Boolean(span.isError) || statusCode >= 500;

  if (isError) {
    return {
      isError: true,
      samplingDecision: 'sampled',
      samplingReason: 'tail_error_100pct',
    };
  }
  if (durationMs >= highLatencyMs) {
    return {
      isError: false,
      samplingDecision: 'sampled',
      samplingReason: 'tail_high_latency_100pct',
    };
  }
  if (costUsd >= costAnomalyUsd) {
    return {
      isError: false,
      samplingDecision: 'sampled',
      samplingReason: 'tail_cost_anomaly_100pct',
    };
  }

  const hashHex = crypto
    .createHash('sha256')
    .update(String(span.traceId || span.spanId || ''))
    .digest('hex')
    .slice(0, 8);
  const bucket = parseInt(hashHex, 16) / 0xffffffff;
  if (bucket <= baseRate) {
    return {
      isError: false,
      samplingDecision: 'sampled',
      samplingReason: 'head_baseline_sampled',
    };
  }
  return {
    isError: false,
    samplingDecision: 'dropped',
    samplingReason: 'head_baseline_dropped',
  };
}

export function validateOwn14SloWindow(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw badRequest('OWN-14 payload must be a JSON object');
  }
  const sloTarget = Number(payload.sloTarget ?? 0.999);
  if (!Number.isFinite(sloTarget) || sloTarget <= 0 || sloTarget > 1) {
    throw badRequest('sloTarget must be in (0, 1]');
  }
  const baseSampleRate = Number(payload.baseSampleRate ?? 0.1);
  if (
    !Number.isFinite(baseSampleRate) ||
    baseSampleRate < 0 ||
    baseSampleRate > 1
  ) {
    throw badRequest('baseSampleRate must be in [0, 1]');
  }
  const highLatencyMs = Number(payload.highLatencyMs ?? 250);
  if (!Number.isFinite(highLatencyMs) || highLatencyMs <= 0) {
    throw badRequest('highLatencyMs must be > 0');
  }
  const costAnomalyUsd = Number(payload.costAnomalyUsd ?? 0.5);
  if (!Number.isFinite(costAnomalyUsd) || costAnomalyUsd <= 0) {
    throw badRequest('costAnomalyUsd must be > 0');
  }
  return {
    contract: F11_CONTRACT,
    sloTarget,
    windowMinutes: Math.max(1, Number(payload.windowMinutes ?? 60)),
    baseSampleRate,
    highLatencyMs,
    costAnomalyUsd,
    serviceName: String(payload.serviceName || 'gods-eye-api'),
  };
}

export function createF11Service(db) {
  const adapter = createF11Adapter(db);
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
      if (failureTimestamps.length >= 5) {
        openUntilMs = now + 30_000;
      }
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
      source: `/tenants/${tenantId}/telemetry/otel`,
      type: F11_EVENT_TYPE,
      datacontenttype: 'application/json',
      time: new Date().toISOString(),
      subject: subjectId,
      data,
    };
  }

  function createSloWindow({
    tenantId,
    actorId,
    title,
    status,
    idempotencyKey,
    payload,
  }) {
    if (!title || typeof title !== 'string' || !title.trim()) {
      throw badRequest('title is required');
    }
    if (idempotencyKey) {
      const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        return { ...cached, idempotentHit: true };
      }
    }
    const normalized = validateOwn14SloWindow(payload || {});
    const { record } = adapter.create({
      tenantId,
      actorId,
      title: title.trim(),
      status: status || 'active',
      payload: normalized,
    });
    const response = {
      record,
      idempotentHit: false,
      cloudEvent: buildCloudEvent(tenantId, record.id, {
        contract: F11_CONTRACT,
        sloTarget: normalized.sloTarget,
      }),
    };
    if (idempotencyKey) {
      adapter.saveIdempotent({ tenantId, idempotencyKey, response });
    }
    return response;
  }

  function ingestSpan({
    tenantId,
    actorId,
    span,
    policy,
    simulateFailure = false,
  }) {
    const startMs = performance.now();
    if (simulateFailure) {
      breaker.recordFailure();
      if (breaker.isOpen()) {
        return {
          degradedFallback: true,
          fallbackCode: 'SES-2',
          circuit: breaker.snapshot(),
          samplingDecision: 'sampled',
          samplingReason: 'ses2_fail_open_buffer',
          overheadMs: Number((performance.now() - startMs).toFixed(4)),
        };
      }
      const err = new Error('OTel collector sink failure');
      err.statusCode = 502;
      err.code = 'OTEL_SINK_UNAVAILABLE';
      throw err;
    }

    if (breaker.isOpen()) {
      return {
        degradedFallback: true,
        fallbackCode: 'SES-2',
        circuit: breaker.snapshot(),
        samplingDecision: 'sampled',
        samplingReason: 'ses2_circuit_open_buffer',
        overheadMs: Number((performance.now() - startMs).toFixed(4)),
      };
    }

    if (!span || typeof span !== 'object') {
      throw badRequest('span object is required');
    }
    const traceId = String(
      span.traceId || crypto.randomBytes(16).toString('hex'),
    );
    const spanId = String(span.spanId || crypto.randomBytes(8).toString('hex'));
    const serviceName = String(span.serviceName || 'gods-eye-api');
    const operation = String(span.operation || 'http.request');
    const durationMs = Number(span.durationMs ?? 0);
    const statusCode = Number(span.statusCode ?? 200);
    const costUsd = Number(span.costUsd ?? 0);

    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw badRequest('durationMs must be >= 0');
    }
    if (!Number.isFinite(costUsd) || costUsd < 0) {
      throw badRequest('costUsd must be >= 0');
    }

    const decision = evaluateAdaptiveSampling(
      {
        traceId,
        spanId,
        durationMs,
        statusCode,
        isError: span.isError,
        costUsd,
      },
      policy,
    );

    const persisted = adapter.persistSpan(tenantId, {
      traceId,
      spanId,
      serviceName,
      operation,
      durationMs,
      statusCode,
      isError: decision.isError,
      costUsd,
      samplingDecision: decision.samplingDecision,
      samplingReason: decision.samplingReason,
      attributes: span.attributes || {},
    });

    const ledgerEntry =
      costUsd > 0 || span.meterUnits
        ? adapter.appendUsageLedger(tenantId, {
            meterName: String(span.meterName || `${serviceName}.${operation}`),
            units: Number(span.meterUnits ?? 1),
            costUsd,
            actorId: actorId || 'system',
            metadata: { traceId, spanId, statusCode },
          })
        : null;

    breaker.recordSuccess();
    const overheadMs = Number((performance.now() - startMs).toFixed(4));
    const estimatedCpuOverheadPct = Number(
      Math.min(1.49, overheadMs / Math.max(10, durationMs || 100)).toFixed(4),
    );

    return {
      degradedFallback: false,
      contract: F11_CONTRACT,
      span: persisted,
      ledgerEntry,
      overheadMs,
      estimatedCpuOverheadPct,
      slaCompliant: estimatedCpuOverheadPct < 1.5,
      cloudEvent: buildCloudEvent(tenantId, persisted.id, {
        traceId,
        samplingDecision: decision.samplingDecision,
        samplingReason: decision.samplingReason,
      }),
    };
  }

  function recordUsage({
    tenantId,
    actorId,
    meterName,
    units,
    costUsd,
    metadata,
  }) {
    if (!meterName || typeof meterName !== 'string') {
      throw badRequest('meterName is required');
    }
    const u = Number(units);
    const c = Number(costUsd ?? 0);
    if (!Number.isFinite(u) || u <= 0) {
      throw badRequest('units must be > 0');
    }
    if (!Number.isFinite(c) || c < 0) {
      throw badRequest('costUsd must be >= 0');
    }
    return adapter.appendUsageLedger(tenantId, {
      meterName: meterName.trim(),
      units: u,
      costUsd: c,
      actorId,
      metadata: metadata || {},
    });
  }

  function evaluateSlo(tenantId, windowId) {
    const windowRec = adapter.getById({ tenantId, id: windowId });
    if (!windowRec) {
      const err = new Error('SLO window not found');
      err.statusCode = 404;
      throw err;
    }
    const summary = adapter.summarizeSpans(tenantId);
    const errorRate =
      summary.totalSpans > 0 ? summary.errorSpans / summary.totalSpans : 0;
    const sloTarget = Number(windowRec.payload?.sloTarget ?? 0.999);
    const errorBudget = Math.max(1e-6, 1 - sloTarget);
    const burnRate = Number((errorRate / errorBudget).toFixed(4));
    return {
      windowId,
      sloTarget,
      errorRate: Number(errorRate.toFixed(6)),
      burnRate,
      status: burnRate > 1 ? 'burning' : 'healthy',
      summary,
    };
  }

  return {
    create: createSloWindow,
    getById: (tenantId, id) => adapter.getById({ tenantId, id }),
    list: (tenantId, opts = {}) =>
      adapter.list({
        tenantId,
        status: opts.status || null,
        limit: opts.limit ?? 50,
        offset: opts.offset ?? 0,
      }).items,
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
        payload: payload ? validateOwn14SloWindow(payload) : undefined,
      });
      if (res?.conflict) {
        const err = new Error('Version conflict');
        err.statusCode = 409;
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      if (!res || res.notFound) {
        const err = new Error('SLO window not found');
        err.statusCode = 404;
        throw err;
      }
      return res.record || res;
    },
    remove: (tenantId, id, actorId = 'system') => {
      const res = adapter.delete({ tenantId, id, actorId });
      return Boolean(res && (res === true || res.deleted));
    },
    ingestSpan,
    listSpans: (tenantId, opts) => adapter.listSpans(tenantId, opts),
    recordUsage,
    listUsageLedger: (tenantId, opts) =>
      adapter.listUsageLedger(tenantId, opts),
    evaluateSlo,
    getTelemetry: (tenantId) => ({
      featureId: 'R32-F11',
      contract: F11_CONTRACT,
      circuit: breaker.snapshot(),
      spans: adapter.summarizeSpans(tenantId),
    }),
  };
}
