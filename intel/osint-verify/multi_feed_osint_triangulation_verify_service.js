import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { canonicalJson, sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF50Adapter,
  F50_CONTRACT,
  F50_EVENT_TYPE,
} from './multi_feed_osint_triangulation_verify_adapter.js';

const BREAKER_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;
const MIN_INDEPENDENT_SOURCES = 3;
const HIGH_CREDIBILITY_THRESHOLD = 0.7;
const PHYSICAL_GEO_SENSOR_TYPES = new Set([
  'sar',
  'cctv',
  'eo',
  'optical',
  'radar',
  'satellite',
  'ais',
  'ads-b',
  'adsb',
  'rf',
  'geo',
  'geospatial',
  'sensor',
]);
const DEFAULT_ATTESTATION_SECRET =
  process.env.F50_ATTESTATION_SECRET || 'gods-eye-f50-attestation-key';

function makeHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function clampUnit(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, n));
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
    source: `urn:gods-eye:tenant:${tenantId}:r32-f50`,
    type: F50_EVENT_TYPE,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data,
  };
}

export function signAttestation(payload, secret = DEFAULT_ATTESTATION_SECRET) {
  return crypto
    .createHmac('sha256', String(secret))
    .update(canonicalJson(payload), 'utf8')
    .digest('hex');
}

export function verifyAttestation(
  payload,
  signatureHex,
  secret = DEFAULT_ATTESTATION_SECRET,
) {
  if (typeof signatureHex !== 'string' || !/^[0-9a-f]+$/i.test(signatureHex)) {
    return false;
  }
  const expectedHex = signAttestation(payload, secret);
  const actualBuf = Buffer.from(signatureHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function isPhysicalGeoSource(source) {
  if (Boolean(source.geoCorroborated)) return true;
  const normalizedType = String(source.sourceType || '')
    .trim()
    .toLowerCase();
  return PHYSICAL_GEO_SENSOR_TYPES.has(normalizedType);
}

/**
 * Layer 2 domain service for R32-F50 (Multi-Feed OSINT Triangulation & Verify).
 * Enforces anti-bot-swarm multi-source quorum, physical/geo corroboration,
 * HMAC-SHA256 attestation with constant-time verification, CloudEvents 1.0,
 * sliding-window circuit breaker with [SES-2] fallback, and usage ledger writes.
 */
export function createF50Service({ db }) {
  const adapter = createF50Adapter(db);
  const breaker = createCircuitBreaker();

  function recordUsageLedger({
    tenantId,
    actorId,
    action,
    units = 1,
    latencyMs = 0,
    fallbackUsed = false,
  }) {
    adapter.recordUsageLedger({
      tenantId,
      actorId,
      action,
      units,
      latencyMs,
      fallbackUsed,
    });
  }

  return {
    contract: F50_CONTRACT,
    eventType: F50_EVENT_TYPE,

    list(tenantId, { limit = 50, status, offset = 0 } = {}) {
      return adapter.repo.list({ tenantId, limit, status, offset });
    },

    get(tenantId, id) {
      return adapter.repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, { idempotencyKey } = {}) {
      const t0 = performance.now();
      if (idempotencyKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return { ...cached, idempotentReplay: true };
      }
      const title = String(input?.title || '').trim();
      if (!title) {
        throw makeHttpError(400, 'INVALID_TITLE', 'title is required');
      }
      const created = adapter.repo.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: {
          ...(input.payload || {}),
          claimRef: String(input.claimRef || input.payload?.claimRef || ''),
          region: String(input.region || input.payload?.region || 'global'),
          contract: F50_CONTRACT,
        },
      });
      const attestationPayload = {
        id: created.record.id,
        tenantId,
        checksum: created.record.checksum,
        contract: F50_CONTRACT,
      };
      const attestation = signAttestation(attestationPayload);
      const response = {
        ...created.record,
        auditChecksum: created.audit?.eventHash || null,
        attestation,
        attestationVerified: verifyAttestation(attestationPayload, attestation),
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'verification.created',
          id: created.record.id,
        }),
      };
      if (idempotencyKey) {
        adapter.repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      recordUsageLedger({
        tenantId,
        actorId,
        action: 'verification.create',
        units: 1,
        latencyMs: performance.now() - t0,
        fallbackUsed: false,
      });
      return response;
    },

    update(tenantId, actorId, id, input = {}, { expectedVersion } = {}) {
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
      recordUsageLedger({
        tenantId,
        actorId,
        action: 'verification.update',
        units: 1,
        latencyMs: performance.now() - t0,
        fallbackUsed: false,
      });
      return {
        ...updated.record,
        auditChecksum: updated.audit?.eventHash || null,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'verification.updated',
          id: updated.record.id,
          version: updated.record.version,
        }),
      };
    },

    remove(tenantId, id, actorId) {
      const t0 = performance.now();
      const existing = adapter.repo.getById({ tenantId, id });
      if (!existing) return null;
      const deleted = adapter.repo.delete({ tenantId, id, actorId });
      if (deleted) {
        adapter.deleteCorroborationsForVerification(tenantId, id);
        recordUsageLedger({
          tenantId,
          actorId,
          action: 'verification.delete',
          units: 1,
          latencyMs: performance.now() - t0,
          fallbackUsed: false,
        });
      }
      return deleted;
    },

    triangulateSources(tenantId, actorId, input = {}) {
      const t0 = performance.now();
      const verificationId = String(input.verificationId || '').trim();
      if (!verificationId) {
        throw makeHttpError(400, 'INVALID_INPUT', 'verificationId is required');
      }
      const verification = adapter.repo.getById({
        tenantId,
        id: verificationId,
      });
      if (!verification) {
        throw makeHttpError(
          404,
          'NOT_FOUND',
          `Verification not found: ${verificationId}`,
        );
      }
      const rawSources = Array.isArray(input.sources) ? input.sources : [];
      if (rawSources.length === 0) {
        throw makeHttpError(
          400,
          'INVALID_SOURCES',
          'sources must be a non-empty array',
        );
      }

      if (input.simulateUpstreamFailure || breaker.isOpen(tenantId)) {
        if (input.simulateUpstreamFailure) breaker.recordFailure(tenantId);
        const fallbackCorroborations = rawSources.map((src) => {
          const sourceId = String(src?.sourceId || 'unknown-source').trim();
          const sourceType = String(src?.sourceType || 'unverified')
            .trim()
            .toLowerCase();
          return adapter.insertCorroboration(tenantId, {
            verificationId,
            sourceId,
            sourceType,
            credibilityScore: 0.5,
            geoCorroborated: false,
            quorumMet: false,
            falseAlertRisk: 0.5,
          });
        });
        const latencyMs = Number((performance.now() - t0).toFixed(3));
        const checksum = sha256Json({
          verificationId,
          degraded: true,
          count: fallbackCorroborations.length,
        });
        const attestationPayload = {
          verificationId,
          tenantId,
          quorumMet: false,
          falseAlertRisk: 0.5,
          checksum,
        };
        const attestation = signAttestation(attestationPayload);
        recordUsageLedger({
          tenantId,
          actorId,
          action: 'osint.triangulate.fallback',
          units: fallbackCorroborations.length,
          latencyMs,
          fallbackUsed: true,
        });
        return {
          degraded: true,
          fallbackMode: '[SES-2] osint-offline-quorum-hold',
          circuitState: breaker.state(tenantId),
          latencyMs,
          verificationId,
          distinctIndependentSources: 0,
          avgCredibility: 0.5,
          hasPhysicalGeoCorroboration: false,
          quorumMet: false,
          falseAlertRisk: 0.5,
          checksum,
          attestation,
          attestationVerified: verifyAttestation(
            attestationPayload,
            attestation,
          ),
          corroborations: fallbackCorroborations,
          cloudEvent: buildCloudEvent(tenantId, {
            action: 'osint.triangulation.fallback',
            verificationId,
            quorumMet: false,
          }),
        };
      }

      breaker.recordSuccess(tenantId);

      const normalizedSources = rawSources.map((src) => {
        const sourceId = String(src?.sourceId || '').trim();
        if (!sourceId) {
          throw makeHttpError(
            400,
            'INVALID_SOURCE_ID',
            'Each source requires a non-empty sourceId',
          );
        }
        const sourceType = String(src?.sourceType || 'osint')
          .trim()
          .toLowerCase();
        const credibilityScore = Number(
          clampUnit(src?.credibilityScore, 0.5).toFixed(3),
        );
        const geoCorroborated = isPhysicalGeoSource(src || {});
        return {
          sourceId,
          normalizedId: sourceId.toLowerCase(),
          sourceType,
          credibilityScore,
          geoCorroborated,
        };
      });

      // Deduplicate by normalized sourceId to resist bot-swarm duplication.
      const distinctById = new Map();
      for (const src of normalizedSources) {
        const existing = distinctById.get(src.normalizedId);
        if (!existing || src.credibilityScore > existing.credibilityScore) {
          distinctById.set(src.normalizedId, src);
        }
      }
      const distinctSources = Array.from(distinctById.values());
      const distinctIndependentSources = distinctSources.length;
      const hasPhysicalGeoCorroboration = distinctSources.some(
        (s) => s.geoCorroborated,
      );
      const avgCredibility = Number(
        (
          distinctSources.reduce((acc, s) => acc + s.credibilityScore, 0) /
          Math.max(1, distinctIndependentSources)
        ).toFixed(3),
      );

      const quorumMet =
        distinctIndependentSources >= MIN_INDEPENDENT_SOURCES &&
        (hasPhysicalGeoCorroboration ||
          avgCredibility >= HIGH_CREDIBILITY_THRESHOLD);

      let falseAlertRisk;
      if (quorumMet) {
        const geoBonus = hasPhysicalGeoCorroboration ? 0.01 : 0;
        const sourceFactor =
          Math.max(0, distinctIndependentSources - 3) * 0.005;
        const rawRisk =
          0.045 * (1 - avgCredibility) + 0.015 - geoBonus - sourceFactor;
        falseAlertRisk = Number(
          Math.max(0.001, Math.min(0.049, rawRisk)).toFixed(4),
        );
      } else {
        const missingSourcesPenalty = Math.max(
          0,
          (MIN_INDEPENDENT_SOURCES - distinctIndependentSources) * 0.2,
        );
        const rawRisk =
          0.25 + missingSourcesPenalty + (1 - avgCredibility) * 0.35;
        falseAlertRisk = Number(
          Math.min(0.95, Math.max(0.25, rawRisk)).toFixed(4),
        );
      }

      const corroborations = normalizedSources.map((src) =>
        adapter.insertCorroboration(tenantId, {
          verificationId,
          sourceId: src.sourceId,
          sourceType: src.sourceType,
          credibilityScore: src.credibilityScore,
          geoCorroborated: src.geoCorroborated,
          quorumMet,
          falseAlertRisk,
        }),
      );

      const checksum = sha256Json({
        verificationId,
        distinctIndependentSources,
        avgCredibility,
        hasPhysicalGeoCorroboration,
        quorumMet,
        falseAlertRisk,
        sourceIds: distinctSources.map((s) => s.normalizedId).sort(),
      });
      const attestationPayload = {
        verificationId,
        tenantId,
        distinctIndependentSources,
        avgCredibility,
        quorumMet,
        falseAlertRisk,
        checksum,
      };
      const attestation = signAttestation(attestationPayload);
      const attestationVerified = verifyAttestation(
        attestationPayload,
        attestation,
      );
      const latencyMs = Number((performance.now() - t0).toFixed(3));

      recordUsageLedger({
        tenantId,
        actorId,
        action: 'osint.triangulate',
        units: distinctIndependentSources,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        degraded: false,
        circuitState: breaker.state(tenantId),
        latencyMs,
        verificationId,
        distinctIndependentSources,
        avgCredibility,
        hasPhysicalGeoCorroboration,
        quorumMet,
        falseAlertRisk,
        checksum,
        attestation,
        attestationVerified,
        corroborations,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'osint.triangulated',
          verificationId,
          distinctIndependentSources,
          quorumMet,
          falseAlertRisk,
          checksum,
        }),
      };
    },

    listCorroborations(tenantId, verificationId, limit = 50) {
      return adapter.listCorroborations(tenantId, verificationId, limit);
    },

    recordUsageLedger,

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F50',
        contract: F50_CONTRACT,
        circuitState: breaker.state(tenantId),
        totalVerifications: adapter.repo.list({ tenantId, limit: 1 }).total,
        totalCorroborations: adapter.countCorroborations(tenantId),
        usage: adapter.repo.getUsageSummary({ tenantId }),
      };
    },
  };
}
