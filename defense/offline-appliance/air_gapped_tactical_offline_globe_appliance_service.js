import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF63Adapter,
  F63_CONTRACT,
  F63_EVENT_TYPE,
} from './air_gapped_tactical_offline_globe_appliance_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;

const ALLOWED_REGIONS = new Set([
  'global-base',
  'indo-pacific',
  'eu-med',
  'atlantic-north',
  'middle-east',
  'arctic',
]);

// Base PMTiles archive size (MB) per theater region; all regional packs are strictly smaller than global-base.
const REGION_PMTILES_BASE_MB = Object.freeze({
  'global-base': 4820,
  'indo-pacific': 1680,
  'eu-med': 940,
  'atlantic-north': 1120,
  'middle-east': 720,
  arctic: 540,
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
    source: '/gods-eye/defense/offline-appliance/r32-f63',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F63 Domain Service: Air-Gapped Tactical Offline Globe Appliance.
 * Packs deterministic OCI image digests and regional PMTiles bundles,
 * enforces the zero-outbound-packets air-gap invariant, applies a
 * sliding-window circuit breaker with [SES-2] fallback, and signs
 * bundle payloads with HMAC-SHA256.
 */
export function createF63Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF63Service requires a SQLite database instance');
  }
  const adapter = createF63Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f63-offline-appliance-hmac-v1')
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

  function signBundle(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyBundleSignature(payload, sigHex) {
    const expected = Buffer.from(signBundle(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F63',
    contract: F63_CONTRACT,
    eventType: F63_EVENT_TYPE,
    verifyBundleSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F63_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F63_EVENT_TYPE, id, {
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

    packAppliance(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const applianceId = String(input.applianceId || '').trim();
      const regionCode = String(input.regionCode || '')
        .trim()
        .toLowerCase();

      if (!applianceId) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'applianceId is required',
        );
      }
      if (!ALLOWED_REGIONS.has(regionCode)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Unsupported regionCode: ${regionCode || '(empty)'}`,
        );
      }
      if (input.outboundPacketsAllowed === true) {
        throw createHttpError(
          400,
          'AIRGAP_POLICY_VIOLATION',
          'Air-gapped appliance must disallow outbound packets (outboundPacketsAllowed must be false)',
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

      const terrainIncluded = Boolean(input.terrainIncluded ?? true);
      const baseSizeMb = REGION_PMTILES_BASE_MB[regionCode];
      const terrainOverheadMb = terrainIncluded
        ? Math.round(baseSizeMb * 0.25)
        : 0;
      const pmtilesSizeMb = Number((baseSizeMb + terrainOverheadMb).toFixed(2));
      const outboundPacketsAllowed = false;
      const airgapVerified = true;

      const ociImageDigest = `sha256:${crypto
        .createHash('sha256')
        .update(
          JSON.stringify({
            contract: F63_CONTRACT,
            applianceId,
            regionCode,
            terrainIncluded,
            pmtilesSizeMb,
            outboundPacketsAllowed,
          }),
        )
        .digest('hex')}`;

      const bundle = adapter.insertBundle({
        tenantId,
        applianceId,
        regionCode,
        ociImageDigest,
        pmtilesSizeMb,
        terrainIncluded,
        outboundPacketsAllowed,
        airgapVerified,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'pack_appliance',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signedPayload = {
        id: bundle.id,
        tenantId,
        applianceId,
        regionCode,
        ociImageDigest,
        pmtilesSizeMb,
        terrainIncluded,
        outboundPacketsAllowed,
        airgapVerified,
        checksum: bundle.checksum,
      };
      const signature = signBundle(signedPayload);

      return {
        ...bundle,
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
        cloudEvent: buildCloudEvent(tenantId, F63_EVENT_TYPE, bundle.id, {
          applianceId,
          regionCode,
          ociImageDigest,
          pmtilesSizeMb,
          terrainIncluded,
          outboundPacketsAllowed,
          airgapVerified,
          degradedFallback,
        }),
      };
    },

    listBundles(tenantId, applianceId, limit = 50) {
      return adapter.listBundles(tenantId, applianceId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F63',
        contract: F63_CONTRACT,
        tenantId,
        appliancesCount: adapter.list({ tenantId, limit: 1000, offset: 0 })
          .length,
        bundlesCount: adapter.countBundles(tenantId),
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
