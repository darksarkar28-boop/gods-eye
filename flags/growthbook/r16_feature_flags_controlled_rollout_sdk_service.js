import { performance } from 'node:perf_hooks';
import { buildCloudEvent } from '../../core/db/sqliteClient.js';
import {
  CONTRACT,
  CONTRACT_SCHEMA,
  DEFAULT_VARIANT,
  EVENT_TYPE,
  FEATURE_ID,
  LOCAL_SLA_MS,
  computeStickyBucket,
  createF25Adapter,
  matchesTargeting,
  murmurHash3_32,
  selectVariant,
} from './r16_feature_flags_controlled_rollout_sdk_adapter.js';

export { CONTRACT, CONTRACT_SCHEMA, EVENT_TYPE, FEATURE_ID, murmurHash3_32 };

const CB_FAILURE_THRESHOLD = 5;
const CB_WINDOW_MS = 30_000;
const CB_COOLDOWN_MS = 30_000;
const MAX_LATENCY_SAMPLES = 500;

function validationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = 'VALIDATION_ERROR';
  return err;
}

/**
 * Sliding-window circuit breaker (5 failures within 30s window).
 */
function createSlidingWindowBreaker({
  failureThreshold = CB_FAILURE_THRESHOLD,
  windowMs = CB_WINDOW_MS,
  cooldownMs = CB_COOLDOWN_MS,
} = {}) {
  let failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts > cutoff);
  };

  return {
    getState(nowMs = Date.now()) {
      prune(nowMs);
      if (openUntil > nowMs) return 'OPEN';
      if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
      return failureTimestamps.length > 0 ? 'DEGRADED' : 'CLOSED';
    },
    getFailureCount(nowMs = Date.now()) {
      prune(nowMs);
      return failureTimestamps.length;
    },
    recordSuccess() {
      failureTimestamps = [];
      openUntil = 0;
    },
    recordFailure(nowMs = Date.now()) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openUntil = nowMs + cooldownMs;
      }
      return this.getState(nowMs);
    },
    isOpen(nowMs = Date.now()) {
      return openUntil > nowMs;
    },
  };
}

function getOrCreateTelemetry(store, tenantId) {
  const key = String(tenantId);
  if (!store.has(key)) {
    store.set(key, {
      evaluations: 0,
      fallbackCount: 0,
      slaViolations: 0,
      latencySamples: [],
      variantCounts: {},
    });
  }
  return store.get(key);
}

function computePercentile(samples, percentile) {
  if (samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(4));
}

/**
 * Layer 2 service for R32-F25 (R16 Feature Flags & Controlled Rollout SDK).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF25Service(db) {
  const adapter = createF25Adapter(db);
  const breakers = new Map();
  const telemetryStore = new Map();

  const getBreaker = (tenantId) => {
    const key = String(tenantId);
    if (!breakers.has(key)) {
      breakers.set(key, createSlidingWindowBreaker());
    }
    return breakers.get(key);
  };

  const makeEvent = ({ tenantId, subject, data }) =>
    buildCloudEvent({
      type: EVENT_TYPE,
      source: `/gods-eye/${FEATURE_ID.toLowerCase()}`,
      subject,
      tenantId,
      data: {
        contract: CONTRACT,
        contractSchema: CONTRACT_SCHEMA,
        featureId: FEATURE_ID,
        ...data,
      },
    });

  const recordEvalTelemetry = (
    tenantId,
    { variant, evalLatencyMs, fallbackUsed },
  ) => {
    const entry = getOrCreateTelemetry(telemetryStore, tenantId);
    entry.evaluations += 1;
    if (fallbackUsed) entry.fallbackCount += 1;
    if (evalLatencyMs >= LOCAL_SLA_MS) entry.slaViolations += 1;
    entry.latencySamples.push(evalLatencyMs);
    if (entry.latencySamples.length > MAX_LATENCY_SAMPLES) {
      entry.latencySamples.shift();
    }
    entry.variantCounts[variant] = (entry.variantCounts[variant] || 0) + 1;
  };

  return {
    contract: CONTRACT,
    contractSchema: CONTRACT_SCHEMA,
    eventType: EVENT_TYPE,

    create({
      tenantId,
      actorId,
      title,
      status = 'active',
      idempotencyKey,
      payload = {},
    }) {
      if (!tenantId) throw validationError('tenantId is required');
      if (!actorId) throw validationError('actorId is required');
      if (!title) throw validationError('title is required');

      if (idempotencyKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return { ...cached, idempotentReplay: true };
      }

      const t0 = performance.now();
      const result = adapter.repo.create({
        tenantId,
        title,
        status,
        payload,
        actorId,
      });
      const latencyMs = performance.now() - t0;
      adapter.repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: 1,
        latencyMs,
      });

      if (idempotencyKey) {
        adapter.repo.saveIdempotent({
          tenantId,
          idempotencyKey,
          response: result,
        });
      }
      return result;
    },

    getById(tenantId, id) {
      if (!tenantId) throw validationError('tenantId is required');
      if (!id) throw validationError('id is required');
      return adapter.repo.getById({ tenantId, id });
    },

    list(tenantId, opts = {}) {
      if (!tenantId) throw validationError('tenantId is required');
      return adapter.repo.list({
        tenantId,
        status: opts.status ?? null,
        limit: opts.limit,
        offset: opts.offset,
      });
    },

    update({ tenantId, actorId, id, expectedVersion, title, status, payload }) {
      if (!tenantId) throw validationError('tenantId is required');
      if (!actorId) throw validationError('actorId is required');
      if (!id) throw validationError('id is required');

      const t0 = performance.now();
      const result = adapter.repo.update({
        tenantId,
        id,
        expectedVersion,
        title,
        status,
        payload,
        actorId,
      });
      const latencyMs = performance.now() - t0;
      adapter.repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
      return result;
    },

    remove(tenantId, id, actorId) {
      if (!tenantId) throw validationError('tenantId is required');
      if (!id) throw validationError('id is required');
      if (!actorId) throw validationError('actorId is required');
      return adapter.repo.delete({ tenantId, id, actorId });
    },

    upsertFlagRule({
      tenantId,
      flagKey,
      enabled = true,
      rolloutPct = 100,
      variants = [DEFAULT_VARIANT, 'treatment'],
      targeting = {},
      salt,
    }) {
      if (!tenantId || typeof tenantId !== 'string') {
        throw validationError('tenantId is required');
      }
      if (
        !flagKey ||
        typeof flagKey !== 'string' ||
        flagKey.trim().length === 0
      ) {
        throw validationError('flagKey must be a non-empty string');
      }
      const pct = Number(rolloutPct);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw validationError('rolloutPct must be a number between 0 and 100');
      }
      if (!Array.isArray(variants) || variants.length === 0) {
        throw validationError('variants must be a non-empty array');
      }

      const normalizedKey = flagKey.trim();
      const rule = adapter.upsertRule({
        tenantId,
        flagKey: normalizedKey,
        enabled,
        rolloutPct: pct,
        variants,
        targeting,
        salt,
      });

      const event = makeEvent({
        tenantId,
        subject: `flag_rule:${normalizedKey}`,
        data: {
          action: 'flag_rule_upserted',
          flagKey: normalizedKey,
          enabled: rule.enabled,
          rolloutPct: rule.rolloutPct,
          variants: rule.variants,
          version: rule.version,
        },
      });

      return { rule, event };
    },

    listFlagRules(tenantId) {
      if (!tenantId) throw validationError('tenantId is required');
      const items = adapter.listRules(tenantId);
      return { items, total: items.length };
    },

    evaluateFlag({
      tenantId,
      flagKey,
      subjectKey,
      attributes = {},
      simulateFailure = false,
    }) {
      if (!tenantId) throw validationError('tenantId is required');
      if (!flagKey || typeof flagKey !== 'string') {
        throw validationError('flagKey is required');
      }
      if (
        subjectKey === undefined ||
        subjectKey === null ||
        String(subjectKey).length === 0
      ) {
        throw validationError('subjectKey is required');
      }

      const t0 = performance.now();
      const nowMs = Date.now();
      const breaker = getBreaker(tenantId);

      const buildFallback = (reason, circuitState) => {
        const evalLatencyMs = Number((performance.now() - t0).toFixed(4));
        const slaCompliant = evalLatencyMs < LOCAL_SLA_MS;
        recordEvalTelemetry(tenantId, {
          variant: DEFAULT_VARIANT,
          evalLatencyMs,
          fallbackUsed: true,
        });
        const event = makeEvent({
          tenantId,
          subject: `flag_eval:${flagKey}`,
          data: {
            action: 'flag_evaluated_fallback',
            flagKey,
            subjectKey: String(subjectKey),
            variant: DEFAULT_VARIANT,
            reason,
            fallbackUsed: true,
            circuitState,
            evalLatencyMs,
            slaCompliant,
          },
        });
        return {
          flagKey,
          subjectKey: String(subjectKey),
          variant: DEFAULT_VARIANT,
          enabled: false,
          inRollout: false,
          bucket: null,
          hash: null,
          reason,
          fallbackUsed: true,
          fallbackPolicy: 'SES-2',
          circuitState,
          evalLatencyMs,
          slaCompliant,
          event,
        };
      };

      if (breaker.isOpen(nowMs)) {
        return buildFallback('circuit_open', 'OPEN');
      }

      try {
        if (simulateFailure) {
          throw new Error('simulated_flag_evaluation_failure');
        }

        const rule = adapter.getRule(tenantId, flagKey);
        breaker.recordSuccess();

        let variant = DEFAULT_VARIANT;
        let enabled = false;
        let inRollout = false;
        let bucket = null;
        let hash = null;
        let reason = 'rule_not_found';

        if (rule) {
          enabled = rule.enabled;
          if (!rule.enabled) {
            reason = 'flag_disabled';
          } else {
            const targetResult = matchesTargeting(rule.targeting, attributes);
            if (!targetResult.matched) {
              reason = targetResult.reason;
            } else {
              const bucketResult = computeStickyBucket(
                rule.flagKey,
                String(subjectKey),
                rule.salt,
              );
              hash = bucketResult.hash;
              bucket = bucketResult.bucket;
              const selected = selectVariant({
                variants: rule.variants,
                bucket,
                rolloutPct: rule.rolloutPct,
              });
              variant = selected.variant;
              inRollout = selected.inRollout;
              reason = inRollout ? 'rollout_matched' : 'outside_rollout_pct';
            }
          }
        }

        const evalLatencyMs = Number((performance.now() - t0).toFixed(4));
        const slaCompliant = evalLatencyMs < LOCAL_SLA_MS;
        const circuitState = breaker.getState(nowMs);

        recordEvalTelemetry(tenantId, {
          variant,
          evalLatencyMs,
          fallbackUsed: false,
        });

        const event = makeEvent({
          tenantId,
          subject: `flag_eval:${flagKey}`,
          data: {
            action: 'flag_evaluated',
            flagKey,
            subjectKey: String(subjectKey),
            variant,
            enabled,
            inRollout,
            bucket,
            hash,
            reason,
            fallbackUsed: false,
            circuitState,
            evalLatencyMs,
            slaCompliant,
          },
        });

        return {
          flagKey,
          subjectKey: String(subjectKey),
          variant,
          enabled,
          inRollout,
          bucket,
          hash,
          reason,
          fallbackUsed: false,
          circuitState,
          evalLatencyMs,
          slaCompliant,
          event,
        };
      } catch (err) {
        const nextState = breaker.recordFailure(nowMs);
        return buildFallback(err?.message || 'evaluation_error', nextState);
      }
    },

    getTelemetry(tenantId) {
      if (!tenantId) throw validationError('tenantId is required');
      const entry = getOrCreateTelemetry(telemetryStore, tenantId);
      const breaker = getBreaker(tenantId);
      const nowMs = Date.now();
      const samples = entry.latencySamples;
      const avgEvalLatencyMs =
        samples.length > 0
          ? Number(
              (samples.reduce((sum, v) => sum + v, 0) / samples.length).toFixed(
                4,
              ),
            )
          : 0;
      const maxEvalLatencyMs =
        samples.length > 0 ? Number(Math.max(...samples).toFixed(4)) : 0;
      const p95EvalLatencyMs = computePercentile(samples, 95);

      let usage = null;
      try {
        usage = adapter.repo.getUsageSummary({ tenantId });
      } catch {
        usage = null;
      }

      return {
        featureId: FEATURE_ID,
        contract: CONTRACT,
        contractSchema: CONTRACT_SCHEMA,
        eventType: EVENT_TYPE,
        tenantId,
        slaTargetMs: LOCAL_SLA_MS,
        evaluations: entry.evaluations,
        fallbackCount: entry.fallbackCount,
        slaViolations: entry.slaViolations,
        slaCompliant: entry.slaViolations === 0,
        avgEvalLatencyMs,
        maxEvalLatencyMs,
        p95EvalLatencyMs,
        variantCounts: { ...entry.variantCounts },
        circuitState: breaker.getState(nowMs),
        recentFailureCount: breaker.getFailureCount(nowMs),
        failureThreshold: CB_FAILURE_THRESHOLD,
        windowMs: CB_WINDOW_MS,
        usage,
      };
    },
  };
}
