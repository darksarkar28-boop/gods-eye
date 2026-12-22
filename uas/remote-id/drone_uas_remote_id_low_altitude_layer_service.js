import crypto from 'node:crypto';
import {
  createF68Adapter,
  F68_CONTRACT,
  F68_EVENT_TYPE,
} from './drone_uas_remote_id_low_altitude_layer_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const ALLOWED_STANDARDS = new Set([
  'faa_remote_id',
  'easa_remote_id',
  'rf_local',
]);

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
    source: '/gods-eye/uas/remote-id/r32-f68',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F68 Domain Service: Drone/UAS Remote-ID & Low-Altitude Layer.
 * Validates Remote-ID telemetry standards, evaluates low-altitude intrusion
 * alert states, enforces tenant isolation, sliding-window circuit breaker +
 * [SES-2] fallback, and HMAC-SHA256 signing.
 */
export function createF68Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF68Service requires a SQLite database instance');
  }
  const adapter = createF68Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f68-uas-remote-id-hmac-v1')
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

  function signTrack(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyTrackSignature(payload, sigHex) {
    const expected = Buffer.from(signTrack(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F68',
    contract: F68_CONTRACT,
    eventType: F68_EVENT_TYPE,
    verifyTrackSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F68_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F68_EVENT_TYPE, id, {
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

    ingestRemoteId(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const airspaceId = String(input.airspaceId || '').trim();
      const uasId = String(input.uasId || '').trim();
      const standard = String(input.standard || '').trim();

      if (!airspaceId || !uasId) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'airspaceId and uasId are required',
        );
      }

      if (!ALLOWED_STANDARDS.has(standard)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `standard must be one of: ${[...ALLOWED_STANDARDS].join(', ')}`,
        );
      }

      const altitudeAglM = Number(input.altitudeAglM);
      if (!Number.isFinite(altitudeAglM) || altitudeAglM < 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'altitudeAglM must be a number >= 0',
        );
      }

      const sensorCount = Number(input.sensorCount);
      if (!Number.isFinite(sensorCount) || sensorCount < 1) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'sensorCount must be a number >= 1',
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

      const authorizedFlight = Boolean(input.authorizedFlight);
      const restrictedAirspace = Boolean(input.restrictedAirspace);

      let alertState = 'monitoring';
      if ((!authorizedFlight && restrictedAirspace) || altitudeAglM > 120) {
        alertState = 'intrusion_alert';
      } else if (authorizedFlight) {
        alertState = 'cleared';
      }

      const plotLatencyMs = Number((performance.now() - started).toFixed(3));

      const stored = adapter.insertTrack({
        tenantId,
        airspaceId,
        uasId,
        standard,
        altitudeAglM,
        sensorCount,
        authorizedFlight,
        alertState,
        plotLatencyMs,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'ingest_remote_id',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signature = signTrack({
        id: stored.id,
        tenantId,
        airspaceId,
        uasId,
        standard,
        altitudeAglM: stored.altitudeAglM,
        sensorCount: stored.sensorCount,
        authorizedFlight: stored.authorizedFlight,
        alertState: stored.alertState,
        checksum: stored.checksum,
      });

      return {
        ...stored,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F68_EVENT_TYPE, stored.id, {
          airspaceId,
          uasId,
          standard,
          altitudeAglM: stored.altitudeAglM,
          sensorCount: stored.sensorCount,
          authorizedFlight: stored.authorizedFlight,
          alertState: stored.alertState,
          plotLatencyMs: stored.plotLatencyMs,
        }),
      };
    },

    listTracks(tenantId, airspaceId, limit = 50) {
      return adapter.listTracks(tenantId, airspaceId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F68',
        contract: F68_CONTRACT,
        tenantId,
        airspacesCount: adapter.list({ tenantId, limit: 1000, offset: 0 })
          .length,
        tracksCount: adapter.countTracks(tenantId),
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        allowedStandards: [...ALLOWED_STANDARDS],
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
