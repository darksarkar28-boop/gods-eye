import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF65Adapter,
  F65_CONTRACT,
  F65_EVENT_TYPE,
} from './crowd_sourced_community_adsb_ais_feeders_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const ALLOWED_PROTOCOLS = new Set(['adsb', 'ais', 'dual']);
const PRO_TIER_MESSAGE_THRESHOLD = 100;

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
    source: '/gods-eye/feeders/community/r32-f65',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F65 Domain Service: Crowd-Sourced Community ADS-B/AIS Feeders.
 * Anonymizes feeder IP addresses with HMAC-SHA256, cross-validates peer agreement
 * for trust scoring and spoof detection, awards Pro-tier credit for qualifying
 * contributors, enforces sliding-window circuit breaker + [SES-2] fallback,
 * and signs telemetry ingests with HMAC-SHA256.
 */
export function createF65Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF65Service requires a SQLite database instance');
  }
  const adapter = createF65Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f65-community-feeders-hmac-v1')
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

  function hashFeederIp(rawIp) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(String(rawIp || '0.0.0.0').trim())
      .digest('hex');
  }

  function signIngest(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyIngestSignature(payload, sigHex) {
    const expected = Buffer.from(signIngest(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F65',
    contract: F65_CONTRACT,
    eventType: F65_EVENT_TYPE,
    verifyIngestSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F65_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F65_EVENT_TYPE, id, {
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

    ingestFeederTelemetry(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const feederId = String(input.feederId || '').trim();
      if (!feederId) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'feederId is required');
      }

      const feedProtocol = String(input.feedProtocol || '')
        .trim()
        .toLowerCase();
      if (!ALLOWED_PROTOCOLS.has(feedProtocol)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Unsupported feedProtocol: ${feedProtocol || '(empty)'}. Must be one of adsb, ais, dual`,
        );
      }

      const messagesCount = Number(input.messagesCount);
      if (!Number.isFinite(messagesCount) || messagesCount < 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'messagesCount must be a non-negative number',
        );
      }

      const rawAgreement =
        input.peerAgreementRatio !== undefined
          ? Number(input.peerAgreementRatio)
          : 0.9;
      const peerAgreementRatio = Number.isFinite(rawAgreement)
        ? Math.max(0, Math.min(1, rawAgreement))
        : 0.9;

      // Privacy-preserving IP anonymization: never persist raw IP addresses
      const ipHash = hashFeederIp(
        input.feederIp || input.ipAddress || input.ip || '0.0.0.0',
      );

      let degradedFallback = false;
      let fallbackCode = null;

      if (input.simulateUpstreamFailure === true || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure === true) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackCode = 'SES-2';
      }

      let spoofFlagged;
      let crossValidated;
      let trustScore;
      let proTierCredit;

      if (peerAgreementRatio < 0.5) {
        spoofFlagged = true;
        crossValidated = false;
        trustScore = Number(
          Math.min(0.25, peerAgreementRatio * 0.5).toFixed(4),
        );
        proTierCredit = false;
      } else {
        spoofFlagged = false;
        crossValidated = true;
        trustScore = Number((0.5 + peerAgreementRatio * 0.5).toFixed(4));
        proTierCredit = messagesCount >= PRO_TIER_MESSAGE_THRESHOLD;
      }

      const stored = adapter.insertIngest({
        tenantId,
        feederId,
        feedProtocol,
        ipHash,
        messagesCount,
        crossValidated,
        trustScore,
        spoofFlagged,
        proTierCredit,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'ingest_feeder_telemetry',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signedPayload = {
        id: stored.id,
        tenantId,
        feederId,
        feedProtocol,
        ipHash: stored.ipHash,
        messagesCount: stored.messagesCount,
        crossValidated: stored.crossValidated,
        trustScore: stored.trustScore,
        spoofFlagged: stored.spoofFlagged,
        proTierCredit: stored.proTierCredit,
        checksum: stored.checksum,
      };
      const signature = signIngest(signedPayload);

      return {
        ...stored,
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
        cloudEvent: buildCloudEvent(tenantId, F65_EVENT_TYPE, stored.id, {
          feederId,
          feedProtocol,
          messagesCount: stored.messagesCount,
          crossValidated: stored.crossValidated,
          trustScore: stored.trustScore,
          spoofFlagged: stored.spoofFlagged,
          proTierCredit: stored.proTierCredit,
          degradedFallback,
        }),
      };
    },

    listIngests(tenantId, feederId, limit = 50) {
      return adapter.listIngests(tenantId, feederId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F65',
        contract: F65_CONTRACT,
        tenantId,
        feedersCount: adapter.list({ tenantId, limit: 1000, offset: 0 }).length,
        ingestsCount: adapter.countIngests(tenantId),
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
