import crypto from 'node:crypto';
import { createF76Adapter, F76_CONTRACT, F76_EVENT_TYPE } from './predictive_chokepoint_conflict_risk_index_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const MIN_WALK_FORWARD_AUC = 0.75;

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
    source: '/gods-eye/risk/chokepoint-index/r32-f76',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

export function createF76Service({ db, hmacKey } = {}) {
  if (!db) throw new Error('createF76Service requires a SQLite database instance');
  const adapter = createF76Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto.createHash('sha256').update('r32-f76-chokepoint-risk-hmac-v1').digest('hex');

  const circuitState = { failureTimestamps: [], openUntil: 0 };

  function isCircuitOpen(now) {
    circuitState.failureTimestamps = circuitState.failureTimestamps.filter((ts) => now - ts <= CIRCUIT_WINDOW_MS);
    return now < circuitState.openUntil;
  }

  function recordCircuitFailure(now) {
    circuitState.failureTimestamps.push(now);
    circuitState.failureTimestamps = circuitState.failureTimestamps.filter((ts) => now - ts <= CIRCUIT_WINDOW_MS);
    if (circuitState.failureTimestamps.length >= CIRCUIT_FAILURE_THRESHOLD) {
      circuitState.openUntil = now + CIRCUIT_WINDOW_MS;
    }
  }

  function signPayload(payload) {
    return crypto.createHmac('sha256', signingKey).update(JSON.stringify(payload)).digest('hex');
  }

  function verifySignature(payload, sigHex) {
    const expected = Buffer.from(signPayload(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F76',
    contract: F76_CONTRACT,
    eventType: F76_EVENT_TYPE,
    verifySignature,

    create(tenantId, actorId, input = {}, opts = {}) {
      const idemKey = opts.idempotencyKey || input.idempotencyKey;
      if (idemKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey: idemKey });
        if (cached) return { ...cached, idempotentReplay: true };
      }
      const title = String(input.title || '').trim();
      if (title.length < 3 || title.length > 160) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'title must be 3-160 characters');
      }
      const created = adapter.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: input.payload || { corridorCode: input.corridorCode || 'MALACCA' },
        idempotencyKey: idemKey,
      });
      if (idemKey) adapter.repo.saveIdempotent({ tenantId, idempotencyKey: idemKey, response: created });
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
    scoreChokepoint(tenantId, actorId, input = {}) {
      const now = Date.now();
      if (isCircuitOpen(now)) {
        throw createHttpError(503, 'CIRCUIT_OPEN', 'Chokepoint risk ML circuit breaker is open');
      }
      if (input.simulateUpstreamFailure) {
        recordCircuitFailure(now);
        throw createHttpError(502, 'UPSTREAM_ML_FAILURE', 'ClickHouse ML scoring upstream failure');
      }
      const corridorCode = String(input.corridorCode || 'MALACCA').trim().toUpperCase();
      if (!corridorCode) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'corridorCode is required');
      }
      const aisAnomaly = Math.max(0, Math.min(1, Number(input.aisAnomaly ?? 0.42)));
      const gnssJamming = Math.max(0, Math.min(1, Number(input.gnssJamming ?? 0.35)));
      const notamDensity = Math.max(0, Math.min(1, Number(input.notamDensity ?? 0.28)));
      const walkForwardAuc = Number(input.walkForwardAuc ?? 0.81);
      if (!Number.isFinite(walkForwardAuc) || walkForwardAuc < MIN_WALK_FORWARD_AUC) {
        throw createHttpError(422, 'OVERFIT_GUARD_REJECTED', `walkForwardAuc must be >= ${MIN_WALK_FORWARD_AUC}`);
      }
      const horizonDays = Math.max(1, Math.min(30, Number(input.horizonDays ?? 14)));
      const riskScore = Number((aisAnomaly * 0.45 + gnssJamming * 0.35 + notamDensity * 0.2).toFixed(4));
      const factors = { aisAnomaly, gnssJamming, notamDensity, weights: { ais: 0.45, gnss: 0.35, notam: 0.2 } };
      const chokepointId = String(input.chokepointId || `chk_${corridorCode.toLowerCase()}`);
      const sigPayload = { tenantId, chokepointId, corridorCode, riskScore, walkForwardAuc, horizonDays };
      const signature = signPayload(sigPayload);
      const forecast = adapter.insertForecast({
        tenantId,
        chokepointId,
        corridorCode,
        riskScore,
        walkForwardAuc,
        horizonDays,
        factors,
        signature,
      });
      return {
        ...forecast,
        actorId,
        cloudEvent: buildCloudEvent(tenantId, F76_EVENT_TYPE, chokepointId, forecast),
      };
    },
    listForecasts(tenantId, chokepointId, limit = 50) {
      return adapter.listForecasts(tenantId, chokepointId, limit);
    },
    getTelemetry(tenantId) {
      const records = adapter.list({ tenantId, limit: 1000 });
      return {
        featureId: 'R32-F76',
        tenantId,
        totalRecords: records.length,
        totalForecasts: adapter.countForecasts(tenantId),
        circuitOpen: isCircuitOpen(Date.now()),
        minWalkForwardAuc: MIN_WALK_FORWARD_AUC,
      };
    },
  };
}
