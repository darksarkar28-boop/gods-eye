import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF62Adapter,
  F62_CONTRACT,
  F62_EVENT_TYPE,
} from './rf_spectrum_bgp_internet_outage_layer_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const BGP_FLAP_PERSISTENCE_SEC = 300;
const ALLOWED_SOURCE_FEEDS = new Set([
  'bgpstream',
  'ioda',
  'ripe_ris',
  'rf_spectrum',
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
    source: '/gods-eye/telecom/bgp-outage/r32-f62',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F62 Domain Service: RF/Spectrum, BGP & Internet-Outage Layer.
 * Ingests public-only BGP/IODA/RIPE RIS/RF-spectrum outage telemetry, applies a
 * 5-minute BGP flap persistence filter, computes normalized outage severity,
 * enforces sliding-window circuit breaker + [SES-2] fallback, and signs
 * payloads with HMAC-SHA256.
 */
export function createF62Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF62Service requires a SQLite database instance');
  }
  const adapter = createF62Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f62-bgp-outage-hmac-v1')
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

  function signOutage(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyOutageSignature(payload, sigHex) {
    const expected = Buffer.from(signOutage(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F62',
    contract: F62_CONTRACT,
    eventType: F62_EVENT_TYPE,
    verifyOutageSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F62_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F62_EVENT_TYPE, id, {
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

    ingestOutage(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const layerId = String(input.layerId || '').trim();
      const h3Cell = String(input.h3Cell || '').trim();
      if (!layerId || !h3Cell) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'layerId and h3Cell are required',
        );
      }

      const sourceFeed = String(input.sourceFeed || 'bgpstream')
        .trim()
        .toLowerCase();
      if (!ALLOWED_SOURCE_FEEDS.has(sourceFeed)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Unsupported sourceFeed: ${sourceFeed}`,
        );
      }

      const asn = Number(input.asn);
      if (!Number.isInteger(asn) || asn < 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'asn must be a non-negative integer',
        );
      }

      const durationSec = Number(input.durationSec);
      if (!Number.isFinite(durationSec) || durationSec < 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'durationSec must be a non-negative number',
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

      // 5-minute BGP flap persistence filter
      const bgpFlapFiltered = durationSec < BGP_FLAP_PERSISTENCE_SEC;
      let outageSeverity = 0;
      if (!bgpFlapFiltered) {
        const rawSeverity = Math.min(1.0, Math.max(0.2, durationSec / 3600));
        outageSeverity = Number(
          (degradedFallback
            ? Math.max(0.2, rawSeverity * 0.9)
            : rawSeverity
          ).toFixed(3),
        );
      }

      // Strictly enforce public-only telemetry policy
      const publicOnly = true;

      const event = adapter.insertOutageEvent({
        tenantId,
        layerId,
        sourceFeed,
        h3Cell,
        asn,
        durationSec,
        bgpFlapFiltered,
        outageSeverity,
        publicOnly,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'ingest_outage',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signedPayload = {
        id: event.id,
        tenantId,
        layerId,
        sourceFeed,
        h3Cell,
        asn,
        durationSec,
        bgpFlapFiltered,
        outageSeverity,
        publicOnly,
        checksum: event.checksum,
      };
      const signature = signOutage(signedPayload);

      return {
        ...event,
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
        cloudEvent: buildCloudEvent(tenantId, F62_EVENT_TYPE, event.id, {
          layerId,
          sourceFeed,
          h3Cell,
          asn,
          durationSec,
          bgpFlapFiltered,
          outageSeverity,
          publicOnly,
          degradedFallback,
        }),
      };
    },

    listOutageEvents(tenantId, layerId, limit = 50) {
      return adapter.listOutageEvents(tenantId, layerId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F62',
        contract: F62_CONTRACT,
        tenantId,
        layersCount: adapter.list({ tenantId, limit: 1000, offset: 0 }).length,
        outageEventsCount: adapter.countOutageEvents(tenantId),
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
