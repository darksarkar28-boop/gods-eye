import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF56Adapter,
  F56_CONTRACT,
  F56_EVENT_TYPE,
} from './commodity_cargo_flow_bill_of_lading_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const ALLOWED_COMMODITIES = new Set([
  'crude_oil',
  'lng',
  'iron_ore',
  'grain',
  'container',
]);

// Metric tons per centimeter immersion (TPC) baseline by cargo hull class
const COMMODITY_TPC_FACTOR = Object.freeze({
  crude_oil: 112.5,
  lng: 78.0,
  iron_ore: 128.0,
  grain: 64.0,
  container: 92.0,
});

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
    source: '/gods-eye/trade/cargo-flow/r32-f56',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F56 Domain Service: Commodity & Cargo-Flow Bill-of-Lading.
 * Fuses commercial Bill-of-Lading manifests with AIS draft-change telemetry,
 * applies Beaufort sea-state wave-heave correction to remove draft noise,
 * computes live crude/LNG/bulk tonnage estimates, enforces sliding-window
 * circuit breaker + [SES-2] fallback, and signs payloads with HMAC-SHA256.
 */
export function createF56Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF56Service requires a SQLite database instance');
  }
  const adapter = createF56Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f56-cargo-flow-hmac-v1')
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

  function signEstimate(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyEstimateSignature(payload, sigHex) {
    const expected = Buffer.from(signEstimate(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F56',
    contract: F56_CONTRACT,
    eventType: F56_EVENT_TYPE,
    verifyEstimateSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F56_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F56_EVENT_TYPE, id, {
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

    fuseCargoManifest(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const manifestId = String(input.manifestId || '').trim();
      const vesselMmsi = String(input.vesselMmsi || '').trim();
      if (!manifestId || !vesselMmsi) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'manifestId and vesselMmsi are required',
        );
      }
      const commodityType = String(input.commodityType || 'crude_oil')
        .trim()
        .toLowerCase();
      if (!ALLOWED_COMMODITIES.has(commodityType)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Unsupported commodityType: ${commodityType}`,
        );
      }
      const draftBeforeM = Number(input.draftBeforeM);
      const draftAfterM = Number(input.draftAfterM);
      const seaStateBeaufort = Math.max(
        0,
        Math.min(12, Math.round(Number(input.seaStateBeaufort ?? 2))),
      );
      if (
        !Number.isFinite(draftBeforeM) ||
        !Number.isFinite(draftAfterM) ||
        draftBeforeM < 0 ||
        draftAfterM < 0
      ) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'draftBeforeM and draftAfterM must be non-negative numbers',
        );
      }
      const billOfLadingRef = String(
        input.billOfLadingRef || `BOL-${manifestId.slice(0, 8).toUpperCase()}`,
      ).trim();

      let degradedFallback = false;
      let fallbackCode = null;

      if (input.simulateUpstreamFailure === true || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure === true) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackCode = 'SES-2';
      }

      // Sea-state wave-heave correction: attenuates draft oscillation noise by Beaufort scale
      const rawDeltaM = Math.abs(draftAfterM - draftBeforeM);
      const heaveNoiseM = Number((seaStateBeaufort * 0.045).toFixed(3));
      const correctedDraftDeltaM = Number(
        Math.max(0, rawDeltaM - heaveNoiseM).toFixed(3),
      );
      const tpc = COMMODITY_TPC_FACTOR[commodityType];
      // 1 meter = 100 cm; degraded fallback applies conservative 0.9x confidence dampener
      const rawTonnageMt = correctedDraftDeltaM * 100 * tpc;
      const estimatedTonnageMt = Number(
        (degradedFallback ? rawTonnageMt * 0.9 : rawTonnageMt).toFixed(2),
      );
      const flowDirection =
        draftAfterM >= draftBeforeM ? 'loading' : 'discharging';

      const stored = adapter.insertTonnageEstimate({
        tenantId,
        manifestId,
        vesselMmsi,
        commodityType,
        draftBeforeM,
        draftAfterM,
        seaStateBeaufort,
        correctedDraftDeltaM,
        estimatedTonnageMt,
        billOfLadingRef,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'fuse_cargo_manifest',
        units: 1,
        latencyMs,
      });

      const signedPayload = {
        id: stored.id,
        tenantId,
        manifestId,
        vesselMmsi,
        commodityType,
        correctedDraftDeltaM,
        estimatedTonnageMt,
        billOfLadingRef,
        checksum: stored.checksum,
      };
      const signature = signEstimate(signedPayload);

      return {
        estimate: stored,
        flowDirection,
        heaveNoiseCorrectionM: heaveNoiseM,
        degradedFallback,
        fallbackCode,
        signature,
        signedPayload,
        auditHash: sha256Json({
          ...signedPayload,
          signature,
          actorId,
        }),
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F56_EVENT_TYPE, stored.id, {
          manifestId,
          vesselMmsi,
          commodityType,
          estimatedTonnageMt,
          flowDirection,
          degradedFallback,
        }),
      };
    },

    listEstimates(tenantId, manifestId, limit = 50) {
      return adapter.listTonnageEstimates(tenantId, manifestId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F56',
        contract: F56_CONTRACT,
        tenantId,
        manifestsCount: adapter.list({ tenantId, limit: 1000, offset: 0 })
          .length,
        tonnageEstimatesCount: adapter.countTonnageEstimates(tenantId),
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
