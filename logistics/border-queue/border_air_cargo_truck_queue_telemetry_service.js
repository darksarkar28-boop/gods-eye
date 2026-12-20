import crypto from 'node:crypto';
import {
  createF67Adapter,
  F67_CONTRACT,
  F67_EVENT_TYPE,
} from './border_air_cargo_truck_queue_telemetry_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;

const VALID_SOURCE_FUSIONS = new Set([
  'dot_api',
  'sar_truck_park',
  'air_cargo_manifest',
  'crowd_fusion',
]);

const FORBIDDEN_PII_FIELDS = [
  'licensePlates',
  'license_plates',
  'licensePlate',
  'driverIds',
  'driver_ids',
  'driverId',
  'driverNames',
  'driver_names',
  'vinList',
  'vins',
];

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
    source: '/gods-eye/logistics/border-queue/r32-f67',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

function computeCongestionLevel(waitMinutes) {
  if (waitMinutes >= 120) return 'critical';
  if (waitMinutes >= 60) return 'high';
  if (waitMinutes >= 30) return 'moderate';
  return 'normal';
}

function assertAggregateOnly(input) {
  for (const field of FORBIDDEN_PII_FIELDS) {
    if (
      Object.prototype.hasOwnProperty.call(input, field) &&
      input[field] !== undefined &&
      input[field] !== null &&
      !(Array.isArray(input[field]) && input[field].length === 0)
    ) {
      throw createHttpError(
        400,
        'AGGREGATE_ONLY_VIOLATION',
        `Non-aggregate PII field '${field}' is prohibited; only aggregate telemetry is allowed`,
      );
    }
  }
  if (input.aggregateOnly === false) {
    throw createHttpError(
      400,
      'AGGREGATE_ONLY_VIOLATION',
      'aggregateOnly must be true; non-aggregate telemetry is prohibited',
    );
  }
}

/**
 * R32-F67 Domain Service: Border, Air-Cargo & Truck-Queue Telemetry.
 * Validates aggregate-only corridor observations, computes congestion levels,
 * enforces tenant isolation, sliding-window circuit breaker + [SES-2] fallback,
 * and HMAC-SHA256 signing.
 */
export function createF67Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF67Service requires a SQLite database instance');
  }
  const adapter = createF67Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f67-border-queue-hmac-v1')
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

  function signSnapshot(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifySnapshotSignature(payload, sigHex) {
    const expected = Buffer.from(signSnapshot(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F67',
    contract: F67_CONTRACT,
    eventType: F67_EVENT_TYPE,
    verifySnapshotSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F67_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F67_EVENT_TYPE, id, {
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

    recordSnapshot(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();

      assertAggregateOnly(input);

      const corridorId = String(input.corridorId || '').trim();
      const crossingCode = String(input.crossingCode || '').trim();
      const sourceFusion = String(input.sourceFusion || '').trim();

      if (!corridorId || !crossingCode) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'corridorId and crossingCode are required',
        );
      }

      if (!VALID_SOURCE_FUSIONS.has(sourceFusion)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `sourceFusion must be one of: ${[...VALID_SOURCE_FUSIONS].join(', ')}`,
        );
      }

      const truckCount = Number(input.truckCount);
      if (!Number.isFinite(truckCount) || truckCount < 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'truckCount must be a number >= 0',
        );
      }

      const waitMinutes = Number(input.waitMinutes);
      if (!Number.isFinite(waitMinutes) || waitMinutes < 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'waitMinutes must be a number >= 0',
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

      const congestionLevel = computeCongestionLevel(waitMinutes);

      const stored = adapter.insertSnapshot({
        tenantId,
        corridorId,
        crossingCode,
        sourceFusion,
        truckCount,
        waitMinutes,
        aggregateOnly: true,
        congestionLevel,
        observedAt: input.observedAt,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'record_snapshot',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signature = signSnapshot({
        id: stored.id,
        tenantId: stored.tenantId,
        corridorId: stored.corridorId,
        crossingCode: stored.crossingCode,
        sourceFusion: stored.sourceFusion,
        truckCount: stored.truckCount,
        waitMinutes: stored.waitMinutes,
        aggregateOnly: stored.aggregateOnly,
        congestionLevel: stored.congestionLevel,
        checksum: stored.checksum,
      });

      return {
        ...stored,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F67_EVENT_TYPE, stored.id, {
          corridorId: stored.corridorId,
          crossingCode: stored.crossingCode,
          sourceFusion: stored.sourceFusion,
          truckCount: stored.truckCount,
          waitMinutes: stored.waitMinutes,
          aggregateOnly: stored.aggregateOnly,
          congestionLevel: stored.congestionLevel,
        }),
      };
    },

    listSnapshots(tenantId, corridorId, limit = 50) {
      return adapter.listSnapshots(tenantId, corridorId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F67',
        contract: F67_CONTRACT,
        tenantId,
        corridorsCount: adapter.list({ tenantId, limit: 1000, offset: 0 })
          .length,
        snapshotsCount: adapter.countSnapshots(tenantId),
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        aggregateOnlyEnforced: true,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
