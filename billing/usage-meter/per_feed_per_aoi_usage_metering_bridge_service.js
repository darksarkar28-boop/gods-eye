import crypto from 'node:crypto';
import {
  createF74Adapter,
  F74_CONTRACT,
  F74_EVENT_TYPE,
} from './per_feed_per_aoi_usage_metering_bridge_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;

const BASE_RATE_USD_BY_FEED = {
  sat_ais: 0.02,
  sar_imagery: 0.5,
  adsb_global: 0.01,
  rf_spectrum: 0.25,
};

const TIER_MULTIPLIER = {
  standard: 1,
  premium: 2.5,
  contested: 5,
};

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
    source: '/gods-eye/billing/usage-meter/r32-f74',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F74 Domain Service: Per-Feed & Per-AOI Usage Metering Bridge.
 * Meters feed consumption across sat_ais, sar_imagery, adsb_global, and rf_spectrum
 * with AOI tier multipliers, soft/hard credit cap enforcement, sliding-window
 * circuit breaker + [SES-2] fallback, and HMAC-SHA256 signature verification.
 */
export function createF74Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF74Service requires a SQLite database instance');
  }
  const adapter = createF74Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f74-usage-metering-hmac-v1')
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

  function signMeterPayload(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyMeterSignature(payload, sigHex) {
    const expected = Buffer.from(signMeterPayload(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F74',
    contract: F74_CONTRACT,
    eventType: F74_EVENT_TYPE,
    verifyMeterSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F74_EVENT_TYPE, record.id, {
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
      if (
        expectedVersion !== undefined &&
        Number.isFinite(Number(expectedVersion)) &&
        existing.version !== undefined &&
        Number(existing.version) !== Number(expectedVersion)
      ) {
        throw createHttpError(
          409,
          'VERSION_CONFLICT',
          `Version conflict for meter ${id}: expected ${expectedVersion}, actual ${existing.version}`,
        );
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
        cloudEvent: buildCloudEvent(tenantId, F74_EVENT_TYPE, id, {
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

    recordUsageEvent(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const meterId = String(input.meterId || '').trim();
      if (!meterId) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'meterId is required');
      }
      const feedType = String(input.feedType || '')
        .trim()
        .toLowerCase();
      if (
        !Object.prototype.hasOwnProperty.call(BASE_RATE_USD_BY_FEED, feedType)
      ) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Unsupported feedType: ${feedType}`,
        );
      }
      const aoiTier = String(input.aoiTier || '')
        .trim()
        .toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(TIER_MULTIPLIER, aoiTier)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Unsupported aoiTier: ${aoiTier}`,
        );
      }
      const units = Number(input.units);
      if (!Number.isFinite(units) || units <= 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'units must be a positive number',
        );
      }

      const unitRateUsd = Number(
        (BASE_RATE_USD_BY_FEED[feedType] * TIER_MULTIPLIER[aoiTier]).toFixed(4),
      );
      const billedUsd = Number((units * unitRateUsd).toFixed(4));
      const unbilledUnits = 0;

      const softLimitUsd = Number(input.softLimitUsd ?? 0);
      const hardLimitUsd = Number(input.hardLimitUsd ?? 0);

      let alertLevel = 'none';
      if (hardLimitUsd > 0 && billedUsd >= hardLimitUsd) {
        if (input.enforceHardCap) {
          throw createHttpError(
            402,
            'CREDIT_HARD_CAP_EXCEEDED',
            `Billed amount $${billedUsd} exceeds hard credit cap $${hardLimitUsd}`,
          );
        }
        alertLevel = 'hard_cap';
      } else if (softLimitUsd > 0 && billedUsd >= softLimitUsd) {
        alertLevel = 'soft_alert';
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

      const stored = adapter.insertMeterEvent({
        tenantId,
        meterId,
        feedType,
        aoiTier,
        units,
        unitRateUsd,
        billedUsd,
        unbilledUnits,
        alertLevel,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'record_usage_event',
        units,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signature = signMeterPayload({
        id: stored.id,
        tenantId,
        meterId,
        feedType,
        aoiTier,
        units,
        unitRateUsd,
        billedUsd,
        unbilledUnits,
        alertLevel,
        checksum: stored.checksum,
      });

      return {
        ...stored,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F74_EVENT_TYPE, stored.id, {
          meterId,
          feedType,
          aoiTier,
          units,
          unitRateUsd,
          billedUsd,
          unbilledUnits,
          alertLevel,
        }),
      };
    },

    listMeterEvents(tenantId, meterId, limit = 50) {
      return adapter.listMeterEvents(tenantId, meterId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F74',
        contract: F74_CONTRACT,
        tenantId,
        metersCount: adapter.list({ tenantId, limit: 1000, offset: 0 }).length,
        meterEventsCount: adapter.countMeterEvents(tenantId),
        unbilledSatAisPct: 0,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
