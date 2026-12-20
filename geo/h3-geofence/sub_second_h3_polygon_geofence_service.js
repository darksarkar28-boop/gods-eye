import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF48Adapter,
  F48_CONTRACT,
  F48_EVENT_TYPE,
} from './sub_second_h3_polygon_geofence_adapter.js';

const BREAKER_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;
const DEFAULT_HYSTERESIS_METERS = 150;
const MIN_CONFIRM_PINGS = 2;
const TARGET_EVAL_LATENCY_MS = 50;

function makeHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function sha256Checksum(payload) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
}

function signAlertHmac(secret, payload) {
  return crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
}

function verifyAlertHmac(secret, payload, signatureHex) {
  if (typeof signatureHex !== 'string' || signatureHex.length !== 64) {
    return false;
  }
  const expected = signAlertHmac(secret, payload);
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signatureHex, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function createCircuitBreaker() {
  const failuresByTenant = new Map();
  return {
    recordFailure(tenantId) {
      const now = Date.now();
      const list = (failuresByTenant.get(tenantId) || []).filter(
        (ts) => now - ts < BREAKER_WINDOW_MS,
      );
      list.push(now);
      failuresByTenant.set(tenantId, list);
    },
    recordSuccess(tenantId) {
      failuresByTenant.delete(tenantId);
    },
    isOpen(tenantId) {
      const now = Date.now();
      const list = (failuresByTenant.get(tenantId) || []).filter(
        (ts) => now - ts < BREAKER_WINDOW_MS,
      );
      failuresByTenant.set(tenantId, list);
      return list.length >= BREAKER_THRESHOLD;
    },
    state(tenantId) {
      return this.isOpen(tenantId) ? 'open' : 'closed';
    },
  };
}

function buildCloudEvent(tenantId, data) {
  return {
    specversion: '1.0',
    id: `ce_${crypto.randomBytes(8).toString('hex')}`,
    source: `urn:gods-eye:tenant:${tenantId}:r32-f48`,
    type: F48_EVENT_TYPE,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data,
  };
}

/**
 * Layer 2 domain service for R32-F48 (Sub-Second H3 Polygon Geofence Engine).
 * Evaluates entity H3 cell membership against tenant geofence cell sets with
 * hysteresis buffering (default 150m), 2-ping confirmation to suppress GPS
 * jitter false alarms, sub-50ms server-measured latency tracking, HMAC-SHA256
 * alert signing, and CloudEvents 1.0 envelopes.
 */
export function createF48Service({ db, hmacSecret } = {}) {
  const adapter = createF48Adapter(db);
  const breaker = createCircuitBreaker();
  const signingKey =
    hmacSecret ||
    process.env.F48_HMAC_SECRET ||
    crypto
      .createHash('sha256')
      .update('gods-eye-r32-f48-geofence-key', 'utf8')
      .digest('hex');

  return {
    contract: F48_CONTRACT,
    eventType: F48_EVENT_TYPE,

    list(tenantId, { limit = 50, status, offset = 0 } = {}) {
      return adapter.repo.list({ tenantId, limit, status, offset });
    },

    get(tenantId, id) {
      return adapter.repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, { idempotencyKey } = {}) {
      if (idempotencyKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return { ...cached, idempotentReplay: true };
      }
      const title = String(input?.title || '').trim();
      if (!title) {
        throw makeHttpError(400, 'INVALID_TITLE', 'title is required');
      }
      const h3Cells = Array.isArray(input.h3Cells)
        ? input.h3Cells.map((c) => String(c).trim()).filter(Boolean)
        : Array.isArray(input.payload?.h3Cells)
          ? input.payload.h3Cells.map((c) => String(c).trim()).filter(Boolean)
          : [];
      const hysteresisMeters = Number(
        input.hysteresisMeters ??
          input.payload?.hysteresisMeters ??
          DEFAULT_HYSTERESIS_METERS,
      );
      if (!Number.isFinite(hysteresisMeters) || hysteresisMeters < 0) {
        throw makeHttpError(
          400,
          'INVALID_HYSTERESIS',
          'hysteresisMeters must be a non-negative number',
        );
      }

      const created = adapter.repo.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: {
          ...(input.payload || {}),
          h3Cells,
          hysteresisMeters,
          resolution: Number(
            input.resolution ?? input.payload?.resolution ?? 9,
          ),
          contract: F48_CONTRACT,
        },
      });
      const response = {
        ...created.record,
        auditChecksum:
          created.audit?.eventHash || created.record?.checksum || null,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'geofence.created',
          id: created.record.id,
        }),
      };
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'geofence.create',
        units: 1,
        latencyMs: 0,
        fallbackUsed: false,
      });
      if (idempotencyKey) {
        adapter.repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    update(tenantId, actorId, id, input = {}, { expectedVersion } = {}) {
      const existing = adapter.repo.getById({ tenantId, id });
      if (!existing) return null;
      const nextPayload = {
        ...(existing.payload || {}),
        ...(input.payload || {}),
      };
      if (Array.isArray(input.h3Cells)) {
        nextPayload.h3Cells = input.h3Cells
          .map((c) => String(c).trim())
          .filter(Boolean);
      }
      if (input.hysteresisMeters !== undefined) {
        nextPayload.hysteresisMeters = Number(input.hysteresisMeters);
      }
      const updated = adapter.repo.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title:
          input.title !== undefined ? String(input.title).trim() : undefined,
        status: input.status,
        payload: nextPayload,
      });
      return {
        ...updated.record,
        auditChecksum:
          updated.audit?.eventHash || updated.record?.checksum || null,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'geofence.updated',
          id: updated.record.id,
          version: updated.record.version,
        }),
      };
    },

    remove(tenantId, id, actorId) {
      const existing = adapter.repo.getById({ tenantId, id });
      if (!existing) return null;
      const deleted = adapter.repo.delete({ tenantId, id, actorId });
      if (deleted) {
        adapter.deleteBreachesForGeofence(tenantId, id);
      }
      return deleted;
    },

    evaluatePosition(tenantId, actorId, input = {}) {
      const t0 = performance.now();
      const geofenceId = String(input.geofenceId || '').trim();
      const entityId = String(input.entityId || '').trim();
      const h3Cell = String(input.h3Cell || '').trim();
      if (!geofenceId || !entityId || !h3Cell) {
        throw makeHttpError(
          400,
          'INVALID_INPUT',
          'geofenceId, entityId, and h3Cell are required',
        );
      }
      const geofence = adapter.repo.getById({ tenantId, id: geofenceId });
      if (!geofence) {
        throw makeHttpError(
          404,
          'NOT_FOUND',
          `Geofence not found: ${geofenceId}`,
        );
      }
      const pingCount = Number(input.pingCount ?? 1);
      if (!Number.isFinite(pingCount) || pingCount < 0) {
        throw makeHttpError(
          400,
          'INVALID_PING_COUNT',
          'pingCount must be a non-negative number',
        );
      }
      const hysteresisMeters = Number(
        input.hysteresisMeters ??
          geofence.payload?.hysteresisMeters ??
          DEFAULT_HYSTERESIS_METERS,
      );
      if (!Number.isFinite(hysteresisMeters) || hysteresisMeters < 0) {
        throw makeHttpError(
          400,
          'INVALID_HYSTERESIS',
          'hysteresisMeters must be a non-negative number',
        );
      }

      if (input.simulateUpstreamFailure || breaker.isOpen(tenantId)) {
        if (input.simulateUpstreamFailure) breaker.recordFailure(tenantId);
        const evalLatencyMs = Number((performance.now() - t0).toFixed(3));
        const fallback = adapter.insertBreach(tenantId, {
          geofenceId,
          entityId,
          h3Cell,
          pingCount,
          hysteresisMeters,
          breachConfirmed: false,
          evalLatencyMs,
        });
        adapter.recordUsageLedger({
          tenantId,
          actorId,
          action: 'geofence.evaluate.fallback',
          units: 1,
          latencyMs: evalLatencyMs,
          fallbackUsed: true,
        });
        return {
          degraded: true,
          fallbackMode: '[SES-2] local-h3-cell-cache',
          circuitState: breaker.state(tenantId),
          evalLatencyMs,
          withinSla: evalLatencyMs < TARGET_EVAL_LATENCY_MS,
          breach: fallback,
          cloudEvent: buildCloudEvent(tenantId, {
            action: 'geofence.evaluate.fallback',
            geofenceId,
            entityId,
            h3Cell,
          }),
        };
      }

      breaker.recordSuccess(tenantId);
      const cellSet = new Set(
        Array.isArray(geofence.payload?.h3Cells)
          ? geofence.payload.h3Cells.map((c) => String(c).trim())
          : [],
      );
      const inCellSet = cellSet.has(h3Cell);
      const distanceMeters =
        input.distanceMeters !== undefined
          ? Number(input.distanceMeters)
          : undefined;
      const withinHysteresisBuffer =
        distanceMeters !== undefined
          ? distanceMeters <= hysteresisMeters
          : inCellSet;
      const inGeofence = inCellSet && withinHysteresisBuffer;
      const breachConfirmed = inGeofence && pingCount >= MIN_CONFIRM_PINGS;
      const jitterSuppressed = inGeofence && pingCount < MIN_CONFIRM_PINGS;

      const evalLatencyMs = Number((performance.now() - t0).toFixed(3));
      const breach = adapter.insertBreach(tenantId, {
        geofenceId,
        entityId,
        h3Cell,
        pingCount,
        hysteresisMeters,
        breachConfirmed,
        evalLatencyMs,
      });

      const signablePayload = {
        breachId: breach.id,
        tenantId,
        geofenceId,
        entityId,
        h3Cell,
        pingCount,
        hysteresisMeters,
        breachConfirmed,
        checksum: breach.checksum,
      };
      const alertChecksum = sha256Checksum(signablePayload);
      const alertSignature = signAlertHmac(signingKey, signablePayload);
      const signatureVerified = verifyAlertHmac(
        signingKey,
        signablePayload,
        alertSignature,
      );

      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: breachConfirmed
          ? 'geofence.breach.confirmed'
          : 'geofence.evaluate',
        units: 1,
        latencyMs: evalLatencyMs,
        fallbackUsed: false,
      });

      return {
        degraded: false,
        circuitState: breaker.state(tenantId),
        evalLatencyMs,
        withinSla: evalLatencyMs < TARGET_EVAL_LATENCY_MS,
        inGeofence,
        breachConfirmed,
        jitterSuppressed,
        alertChecksum,
        alertSignature,
        signatureVerified,
        breach,
        cloudEvent: buildCloudEvent(tenantId, {
          action: breachConfirmed
            ? 'geofence.breach.confirmed'
            : 'geofence.position.evaluated',
          geofenceId,
          entityId,
          h3Cell,
          pingCount,
          breachConfirmed,
          evalLatencyMs,
        }),
      };
    },

    listBreaches(tenantId, geofenceId, limit = 50) {
      return adapter.listBreaches(tenantId, geofenceId, limit);
    },

    getTelemetry(tenantId) {
      const listed = adapter.repo.list({ tenantId, limit: 1000 });
      const totalGeofences = Array.isArray(listed)
        ? listed.length
        : Number(listed?.total ?? listed?.items?.length ?? 0);
      return {
        featureId: 'R32-F48',
        contract: F48_CONTRACT,
        circuitState: breaker.state(tenantId),
        targetLatencyMs: TARGET_EVAL_LATENCY_MS,
        totalGeofences,
        totalBreaches: adapter.countBreaches(tenantId),
        usage: adapter.repo.getUsageSummary({ tenantId }),
      };
    },
  };
}
