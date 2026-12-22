import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF53Adapter,
  F53_CONTRACT,
  F53_EVENT_TYPE,
} from './submarine_cable_pipeline_proximity_guard_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const DEFAULT_PROTECTION_ZONE_M = 500;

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
    source: '/gods-eye/maritime/cable-guard/r32-f53',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F53 Domain Service: Submarine Cable & Pipeline Proximity Guard.
 * Evaluates vessel AIS telemetry against subsea cable/pipeline protection zones
 * (default 500m), applies fishing-vessel noise filtering to suppress false
 * anchor-drag alerts, enforces a sliding-window circuit breaker with [SES-2]
 * fallback, signs alerts with HMAC-SHA256, and records usage ledger entries.
 */
export function createF53Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF53Service requires a SQLite database instance');
  }
  const adapter = createF53Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f53-cable-guard-hmac-v1')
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

  function signAlert(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyAlertSignature(payload, sigHex) {
    const expected = Buffer.from(signAlert(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F53',
    contract: F53_CONTRACT,
    eventType: F53_EVENT_TYPE,
    verifyAlertSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F53_EVENT_TYPE, record.id, {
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

    list(tenantId, opts = {}) {
      return adapter.list({ tenantId, ...opts });
    },

    update(tenantId, actorId, id, input = {}, opts = {}) {
      const started = performance.now();
      const updated = adapter.update({
        tenantId,
        actorId,
        id,
        title: input.title,
        status: input.status,
        payload: input.payload,
        expectedVersion: opts.expectedVersion,
      });
      if (!updated) return null;
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
      const record = updated.record || updated;
      return {
        ...record,
        record,
        latencyMs,
      };
    },

    remove(tenantId, id, actorId) {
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

    evaluateProximity(tenantId, actorId, input = {}) {
      const started = performance.now();
      const corridorId = String(input.corridorId || '').trim();
      const mmsi = String(input.mmsi || '').trim();
      if (!corridorId || !mmsi) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'corridorId and mmsi are required',
        );
      }
      const parent = adapter.get({ tenantId, id: corridorId });
      if (!parent) {
        throw createHttpError(
          404,
          'NOT_FOUND',
          `R32-F53 subsea corridor not found: ${corridorId}`,
        );
      }

      const protectionZoneM =
        Number(input.protectionZoneM) > 0
          ? Number(input.protectionZoneM)
          : DEFAULT_PROTECTION_ZONE_M;
      const vesselTonnage = Math.max(0, Number(input.vesselTonnage || 0));
      const draftMeters = Math.max(0, Number(input.draftMeters || 0));
      const speedKnots = Math.max(0, Number(input.speedKnots || 0));
      const courseDeltaDeg = Math.max(0, Number(input.courseDeltaDeg || 0));
      const corridorDistanceM = Math.max(
        0,
        Number(input.corridorDistanceM ?? 0),
      );

      const now = Date.now();
      let degradedFallback = false;
      let fallbackReason = null;

      if (input.simulateUpstreamFailure || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackReason =
          '[SES-2] deterministic subsea corridor proximity guard fallback';
      }

      const fishingFiltered = vesselTonnage < 500 && draftMeters < 4.0;
      const anchorDragSuspected =
        !fishingFiltered &&
        corridorDistanceM <= protectionZoneM &&
        (speedKnots <= 3.5 || courseDeltaDeg >= 35);

      const alertSeverity = anchorDragSuspected
        ? 'critical'
        : !fishingFiltered && corridorDistanceM <= protectionZoneM
          ? 'warning'
          : 'none';

      const alert = adapter.insertAlert({
        tenantId,
        corridorId,
        mmsi,
        vesselTonnage,
        draftMeters,
        speedKnots,
        courseDeltaDeg,
        corridorDistanceM,
        fishingFiltered,
        anchorDragSuspected,
        alertSeverity,
      });

      const signature = signAlert({
        id: alert.id,
        corridorId,
        mmsi,
        corridorDistanceM,
        fishingFiltered,
        anchorDragSuspected,
        alertSeverity,
      });
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'guard',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      return {
        ...alert,
        protectionZoneM,
        degradedFallback,
        fallbackReason,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F53_EVENT_TYPE, alert.id, {
          corridorId,
          mmsi,
          corridorDistanceM,
          fishingFiltered,
          anchorDragSuspected,
          alertSeverity,
        }),
      };
    },

    listAlerts(tenantId, corridorId, limit = 50) {
      return adapter.listAlerts(tenantId, corridorId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      const totalAlerts = adapter.countAlerts(tenantId);
      return {
        featureId: 'R32-F53',
        contract: F53_CONTRACT,
        tenantId,
        totalAlerts,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        defaultProtectionZoneM: DEFAULT_PROTECTION_ZONE_M,
        checksum: sha256Json({
          featureId: 'R32-F53',
          tenantId,
          totalAlerts,
        }),
      };
    },
  };
}
