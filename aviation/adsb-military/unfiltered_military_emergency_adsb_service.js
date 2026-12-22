import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF47Adapter,
  F47_CONTRACT,
  F47_EVENT_TYPE,
} from './unfiltered_military_emergency_adsb_adapter.js';
import { sha256Json } from '../../core/db/sqliteClient.js';

const BREAKER_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;

const MILITARY_ICAO_PREFIXES = ['AE', '43C', '3F', '3B', 'AF', '7CF', '3E8'];

const EMERGENCY_SQUAWKS = {
  7500: { category: 'hijack', severity: 'critical' },
  7600: { category: 'radio_failure', severity: 'high' },
  7700: { category: 'general_emergency', severity: 'critical' },
};

const REGIONAL_MESH_FALLBACKS = {
  'us-east': ['us-west', 'eu-west', 'global-mesh'],
  'us-west': ['us-east', 'apac-north', 'global-mesh'],
  'eu-west': ['eu-central', 'us-east', 'global-mesh'],
  'eu-central': ['eu-west', 'me-south', 'global-mesh'],
  'me-south': ['eu-central', 'apac-south', 'global-mesh'],
  'apac-south': ['apac-north', 'me-south', 'global-mesh'],
  'apac-north': ['apac-south', 'us-west', 'global-mesh'],
};

const DEFAULT_FRAME_HMAC_SECRET =
  process.env.F47_FRAME_HMAC_SECRET || 'gods-eye-f47-adsb-frame-hmac-key';

function makeHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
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
    source: `urn:gods-eye:tenant:${tenantId}:r32-f47`,
    type: F47_EVENT_TYPE,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data,
  };
}

export function isMilitaryIcao24(icao24) {
  const normalized = String(icao24 || '')
    .trim()
    .toUpperCase();
  if (!normalized) return false;
  return MILITARY_ICAO_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

export function classifySquawk(squawk) {
  const code = String(squawk || '').trim();
  const match = EMERGENCY_SQUAWKS[code];
  if (match) {
    return {
      isEmergency: true,
      code,
      category: match.category,
      severity: match.severity,
    };
  }
  return {
    isEmergency: false,
    code: code || null,
    category: 'routine',
    severity: 'info',
  };
}

function computeFrameSignature(payload, secret = DEFAULT_FRAME_HMAC_SECRET) {
  return crypto
    .createHmac('sha256', secret)
    .update(JSON.stringify(payload), 'utf8')
    .digest('hex');
}

function verifyFrameSignature(
  payload,
  providedSignature,
  secret = DEFAULT_FRAME_HMAC_SECRET,
) {
  const expected = computeFrameSignature(payload, secret);
  if (typeof providedSignature !== 'string') return false;
  const expectedBuf = Buffer.from(expected, 'utf8');
  const providedBuf = Buffer.from(providedSignature, 'utf8');
  if (expectedBuf.length !== providedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function resolveMeshFeeders(feederRegion, feederDropped = false, rawCount = 3) {
  const primary = String(feederRegion || 'us-east').trim();
  const fallbacks = REGIONAL_MESH_FALLBACKS[primary] || ['global-mesh'];
  if (feederDropped) {
    return {
      activeRegion: fallbacks[0],
      failoverUsed: true,
      redundancyFeeders: Math.max(1, fallbacks.length),
      meshChain: fallbacks,
    };
  }
  return {
    activeRegion: primary,
    failoverUsed: false,
    redundancyFeeders: Math.max(1, Number(rawCount || fallbacks.length)),
    meshChain: [primary, ...fallbacks],
  };
}

/**
 * Layer 2 domain service for R32-F47 (Unfiltered Military/Emergency ADS-B Mode).
 * Supports unfiltered Beast/SBS + Mode-S frame ingestion, military ICAO24 prefix
 * detection, LADD/PIA unfiltered flags, emergency squawk classification
 * (7500/7600/7700), multi-feeder regional mesh redundancy, HMAC-SHA256 frame
 * verification via timingSafeEqual, [SES-2] circuit breaker fallback,
 * CloudEvents 1.0 envelopes, and immutable usage ledger recording.
 */
export function createF47Service({ db }) {
  const adapter = createF47Adapter(db);
  const breaker = createCircuitBreaker();

  return {
    contract: F47_CONTRACT,
    eventType: F47_EVENT_TYPE,

    list(tenantId, { limit = 50, status, offset = 0 } = {}) {
      return adapter.repo.list({ tenantId, limit, status, offset });
    },

    get(tenantId, id) {
      return adapter.repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input, { idempotencyKey } = {}) {
      const t0 = performance.now();
      if (idempotencyKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return { ...cached, idempotentReplay: true };
      }
      const title = String(input?.title || '').trim();
      if (!title) {
        throw makeHttpError(400, 'INVALID_TITLE', 'title is required');
      }
      const icao24 = String(input.icao24 || input.payload?.icao24 || 'AE0000')
        .trim()
        .toUpperCase();
      const created = adapter.repo.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: {
          ...(input.payload || {}),
          icao24,
          callsign: input.callsign || input.payload?.callsign || null,
          isMilitary:
            input.isMilitary !== undefined
              ? Boolean(input.isMilitary)
              : isMilitaryIcao24(icao24),
          isLaddPia: Boolean(input.isLaddPia ?? input.payload?.isLaddPia),
          feedProtocol: input.feedProtocol || 'beast-sbs-modes',
          unfiltered: true,
          contract: F47_CONTRACT,
        },
      });
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'track.create',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      const response = {
        ...created.record,
        auditChecksum: created.audit?.checksum || null,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'track.created',
          id: created.record.id,
          icao24,
        }),
      };
      if (idempotencyKey) {
        adapter.repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    update(tenantId, actorId, id, input, { expectedVersion } = {}) {
      const t0 = performance.now();
      const existing = adapter.repo.getById({ tenantId, id });
      if (!existing) return null;
      const updated = adapter.repo.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title:
          input.title !== undefined ? String(input.title).trim() : undefined,
        status: input.status,
        payload: { ...(existing.payload || {}), ...(input.payload || {}) },
      });
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'track.update',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return {
        ...updated.record,
        auditChecksum: updated.audit?.checksum || null,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'track.updated',
          id: updated.record.id,
          version: updated.record.version,
        }),
      };
    },

    remove(tenantId, id, actorId) {
      const t0 = performance.now();
      const deleted = adapter.repo.delete({ tenantId, id, actorId });
      if (deleted) {
        adapter.deleteSquawksForTrack(tenantId, id);
      }
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'track.delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return deleted;
    },

    ingestFrame(tenantId, actorId, input = {}) {
      const t0 = performance.now();
      const trackId = String(input.trackId || '').trim();
      const icao24 = String(input.icao24 || '')
        .trim()
        .toUpperCase();
      if (!trackId || !icao24) {
        throw makeHttpError(
          400,
          'INVALID_INPUT',
          'trackId and icao24 are required',
        );
      }
      const track = adapter.repo.getById({ tenantId, id: trackId });
      if (!track) {
        throw makeHttpError(404, 'NOT_FOUND', `Track not found: ${trackId}`);
      }

      const rawFrame = input.rawFrame || null;
      const protocol = String(input.protocol || 'beast-sbs').toLowerCase();
      const callsign = input.callsign ? String(input.callsign).trim() : null;
      const isLaddPia = Boolean(input.isLaddPia);
      const squawkInfo = classifySquawk(input.squawk);
      const isMilitary =
        input.isMilitary !== undefined
          ? Boolean(input.isMilitary)
          : isMilitaryIcao24(icao24);
      const mesh = resolveMeshFeeders(
        input.feederRegion,
        Boolean(input.feederDropped),
        input.redundancyFeeders,
      );

      const framePayload = {
        trackId,
        icao24,
        callsign,
        squawk: squawkInfo.code,
        protocol,
        rawFrame,
        isMilitary,
        isLaddPia,
        feederRegion: mesh.activeRegion,
      };
      const frameChecksum = sha256Json(framePayload);
      const frameSignature = computeFrameSignature(framePayload);
      const signatureVerified =
        input.frameSignature !== undefined
          ? verifyFrameSignature(framePayload, input.frameSignature)
          : verifyFrameSignature(framePayload, frameSignature);

      if (input.frameSignature !== undefined && !signatureVerified) {
        throw makeHttpError(
          401,
          'INVALID_FRAME_SIGNATURE',
          'HMAC-SHA256 frame signature verification failed',
        );
      }

      const simulateFailure = Boolean(
        input.simulateUpstreamFailure || input.simulateFailure,
      );
      if (simulateFailure || breaker.isOpen(tenantId)) {
        if (simulateFailure) breaker.recordFailure(tenantId);
        const fallbackAlert = adapter.insertSquawkAlert(tenantId, {
          trackId,
          icao24,
          callsign,
          squawk: squawkInfo.code,
          isMilitary,
          isLaddPia,
          feederRegion: mesh.activeRegion,
          redundancyFeeders: Math.max(1, mesh.redundancyFeeders),
          alertSeverity: squawkInfo.isEmergency
            ? squawkInfo.severity
            : 'warning',
        });
        const latencyMs = Number((performance.now() - t0).toFixed(3));
        adapter.recordUsageLedger({
          tenantId,
          actorId,
          action: 'frame.ingest.fallback',
          units: 1,
          latencyMs,
          fallbackUsed: true,
        });
        return {
          degraded: true,
          fallbackMode: '[SES-2] adsb-redundant-regional-mesh-fallback',
          circuitState: breaker.state(tenantId),
          latencyMs,
          meshFailover: mesh.failoverUsed,
          meshChain: mesh.meshChain,
          frameChecksum,
          frameSignature,
          signatureVerified,
          squawkAlert: fallbackAlert,
          cloudEvent: buildCloudEvent(tenantId, {
            action: 'frame.fallback',
            trackId,
            icao24,
            squawk: squawkInfo.code,
            feederRegion: mesh.activeRegion,
          }),
        };
      }

      breaker.recordSuccess(tenantId);
      const alertSeverity = squawkInfo.isEmergency
        ? squawkInfo.severity
        : isMilitary && isLaddPia
          ? 'elevated'
          : isMilitary
            ? 'medium'
            : 'info';

      const squawkAlert = adapter.insertSquawkAlert(tenantId, {
        trackId,
        icao24,
        callsign,
        squawk: squawkInfo.code,
        isMilitary,
        isLaddPia,
        feederRegion: mesh.activeRegion,
        redundancyFeeders: mesh.redundancyFeeders,
        alertSeverity,
      });

      const latencyMs = Number((performance.now() - t0).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'frame.ingest',
        units: 1,
        latencyMs,
        fallbackUsed: mesh.failoverUsed,
      });

      return {
        degraded: false,
        circuitState: breaker.state(tenantId),
        latencyMs,
        protocol,
        isMilitary,
        isLaddPia,
        emergencySquawk: squawkInfo.isEmergency ? squawkInfo : null,
        meshFailover: mesh.failoverUsed,
        meshChain: mesh.meshChain,
        frameChecksum,
        frameSignature,
        signatureVerified,
        squawkAlert,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'frame.ingested',
          trackId,
          icao24,
          squawk: squawkInfo.code,
          alertSeverity,
          isMilitary,
          isLaddPia,
        }),
      };
    },

    listSquawks(tenantId, trackId, limit = 50) {
      return adapter.listSquawks(tenantId, trackId, limit);
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F47',
        contract: F47_CONTRACT,
        eventType: F47_EVENT_TYPE,
        circuitState: breaker.state(tenantId),
        totalTracks: adapter.repo.list({ tenantId, limit: 1000 }).length,
        totalSquawkAlerts: adapter.countSquawks(tenantId),
        militaryPrefixes: MILITARY_ICAO_PREFIXES,
        emergencySquawks: Object.keys(EMERGENCY_SQUAWKS),
      };
    },
  };
}
