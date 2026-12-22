import crypto from 'node:crypto';
import { encryptAes256Gcm, sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF52Adapter,
  F52_CONTRACT,
  F52_EVENT_TYPE,
} from './wildfires_seismic_cyclone_asset_impact_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const EARTH_RADIUS_KM = 6371;
const DEFAULT_BUFFER_KM = 25;
const CONE_SHIFT_RECOMPUTE_MIN = 15;
const STANDARD_RECOMPUTE_MIN = 60;

const HAZARD_FEED_MAP = Object.freeze({
  wildfire: 'nasa_firms',
  seismic: 'usgs',
  cyclone: 'noaa',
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
    source: '/gods-eye/hazards/asset-impact/r32-f52',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((EARTH_RADIUS_KM * c).toFixed(3));
}

/**
 * R32-F52 Domain Service: Wildfires, Seismic & Cyclone Asset-Impact.
 * Evaluates NASA FIRMS (wildfire), USGS (seismic), and NOAA (cyclone) hazard
 * coordinates against tenant assets via Haversine distance, supports AES-256-GCM
 * E2EE protection for sensitive asset coordinates, 15-minute recompute on cone
 * shift, sliding-window circuit breaker + [SES-2] fallback, HMAC-SHA256
 * attestation, and immutable usage ledger logging.
 */
export function createF52Service({ db, hmacKey, encryptionKey } = {}) {
  if (!db) {
    throw new Error('createF52Service requires a SQLite database instance');
  }
  const adapter = createF52Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f52-hazard-impact-hmac-v1')
      .digest('hex');
  const e2eeKeyMaterial =
    encryptionKey ||
    process.env.GODS_EYE_E2EE_KEY ||
    crypto
      .createHash('sha256')
      .update('r32-f52-hazard-impact-e2ee-v1')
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

  function signAssessment(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyAssessmentSignature(payload, sigHex) {
    const expected = Buffer.from(signAssessment(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F52',
    contract: F52_CONTRACT,
    eventType: F52_EVENT_TYPE,
    verifyAssessmentSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F52_EVENT_TYPE, record.id, {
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

    assessImpact(tenantId, actorId, input = {}) {
      const started = performance.now();
      const hazardId = String(input.hazardId || '').trim();
      const assetId = String(input.assetId || '').trim();
      if (!hazardId || !assetId) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'hazardId and assetId are required',
        );
      }
      const parent = adapter.get({ tenantId, id: hazardId });
      if (!parent) {
        throw createHttpError(
          404,
          'NOT_FOUND',
          `R32-F52 hazard record not found: ${hazardId}`,
        );
      }

      const hazardType = String(input.hazardType || 'wildfire')
        .trim()
        .toLowerCase();
      const sourceFeed = String(
        input.sourceFeed || HAZARD_FEED_MAP[hazardType] || 'nasa_firms',
      )
        .trim()
        .toLowerCase();

      const hazardLat = Number(input.hazardLat);
      const hazardLon = Number(input.hazardLon);
      const assetLat = Number(input.assetLat);
      const assetLon = Number(input.assetLon);
      if (
        !Number.isFinite(hazardLat) ||
        !Number.isFinite(hazardLon) ||
        !Number.isFinite(assetLat) ||
        !Number.isFinite(assetLon)
      ) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'hazardLat, hazardLon, assetLat, and assetLon must be finite numbers',
        );
      }

      const bufferKm = Number(
        Math.max(0.1, Number(input.bufferKm ?? DEFAULT_BUFFER_KM)).toFixed(3),
      );
      const e2eeProtected = Boolean(input.e2eeProtected);
      const encryptedAssetCoords = e2eeProtected
        ? encryptAes256Gcm(
            JSON.stringify({ assetId, assetLat, assetLon }),
            e2eeKeyMaterial,
          )
        : null;

      const now = Date.now();
      let degradedFallback = false;
      let fallbackReason = null;

      if (input.simulateUpstreamFailure || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackReason =
          '[SES-2] cached hazard perimeter & deterministic Haversine fallback';
      }

      const distanceKm = haversineDistanceKm(
        hazardLat,
        hazardLon,
        assetLat,
        assetLon,
      );
      const impactSeverity =
        distanceKm <= bufferKm * 0.4
          ? 'critical'
          : distanceKm <= bufferKm
            ? 'high'
            : 'low';

      const coneShift = Boolean(input.coneShift);
      const recomputeIntervalMin = coneShift
        ? CONE_SHIFT_RECOMPUTE_MIN
        : STANDARD_RECOMPUTE_MIN;

      const assessment = adapter.insertAssessment({
        tenantId,
        hazardId,
        sourceFeed,
        hazardType,
        assetId,
        distanceKm,
        bufferKm,
        impactSeverity,
        e2eeProtected,
        recomputeIntervalMin,
      });

      const signature = signAssessment({
        id: assessment.id,
        hazardId,
        sourceFeed,
        hazardType,
        assetId,
        distanceKm,
        bufferKm,
        impactSeverity,
        e2eeProtected,
        recomputeIntervalMin,
      });
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'assess',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      return {
        ...assessment,
        encryptedAssetCoords,
        coneShift,
        degradedFallback,
        fallbackReason,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F52_EVENT_TYPE, assessment.id, {
          hazardId,
          sourceFeed,
          hazardType,
          assetId,
          distanceKm,
          bufferKm,
          impactSeverity,
          e2eeProtected,
          recomputeIntervalMin,
        }),
      };
    },

    listAssessments(tenantId, hazardId, limit = 50) {
      return adapter.listAssessments(tenantId, hazardId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      const totalAssessments = adapter.countAssessments(tenantId);
      return {
        featureId: 'R32-F52',
        contract: F52_CONTRACT,
        tenantId,
        totalAssessments,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        defaultBufferKm: DEFAULT_BUFFER_KM,
        coneShiftRecomputeIntervalMin: CONE_SHIFT_RECOMPUTE_MIN,
        checksum: sha256Json({
          featureId: 'R32-F52',
          tenantId,
          totalAssessments,
        }),
      };
    },
  };
}
