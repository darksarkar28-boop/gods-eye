import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  F42_CONTRACT,
  F42_EVENT_TYPE,
  createF42Adapter,
} from './gps_gnss_spoofing_jamming_heatmap_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;

function makeHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function buildCloudEventEnvelope({ tenantId, subject, data }) {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    type: F42_EVENT_TYPE,
    source: '/gods-eye/r32-f42',
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * Compute GNSS interference severity from NIC, NACp, and AIS jump metrics.
 * High/critical thresholds trigger when nicScore <= 4 || nacpScore <= 4 || aisJumpKm >= 50.
 */
function computeSeverity({ nicScore, nacpScore, aisJumpKm }) {
  if (nicScore <= 2 || nacpScore <= 2 || aisJumpKm >= 100) {
    return 'critical';
  }
  if (nicScore <= 4 || nacpScore <= 4 || aisJumpKm >= 50) {
    return 'high';
  }
  if (nicScore <= 6 || nacpScore <= 6 || aisJumpKm >= 15) {
    return 'medium';
  }
  return 'low';
}

/**
 * Sliding-window circuit breaker (5 failures / 30s).
 */
function createSlidingWindowCircuitBreaker({
  failureThreshold = CIRCUIT_FAILURE_THRESHOLD,
  windowMs = CIRCUIT_WINDOW_MS,
} = {}) {
  const failureTimestamps = [];
  let openedAt = null;

  const prune = (now) => {
    while (
      failureTimestamps.length > 0 &&
      now - failureTimestamps[0] > windowMs
    ) {
      failureTimestamps.shift();
    }
  };

  return {
    isOpen(now = Date.now()) {
      if (openedAt !== null) {
        if (now - openedAt >= windowMs) {
          openedAt = null;
          prune(now);
          return false;
        }
        return true;
      }
      prune(now);
      return false;
    },
    recordFailure(now = Date.now()) {
      prune(now);
      failureTimestamps.push(now);
      if (failureTimestamps.length >= failureThreshold) {
        openedAt = now;
      }
    },
    recordSuccess() {
      failureTimestamps.length = 0;
      openedAt = null;
    },
    snapshot(now = Date.now()) {
      const open = this.isOpen(now);
      return {
        state: open ? 'open' : 'closed',
        recentFailures: failureTimestamps.length,
        failureThreshold,
        windowMs,
      };
    },
  };
}

/**
 * Create domain service for R32-F42 (GPS/GNSS Spoofing & Jamming Heatmap).
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF42Service({ db }) {
  const adapter = createF42Adapter(db);
  const breaker = createSlidingWindowCircuitBreaker();

  const metrics = {
    created: 0,
    updated: 0,
    deleted: 0,
    samplesIngested: 0,
    idempotentReplays: 0,
    fallbacksTriggered: 0,
  };

  const toFlatResponse = ({ record, audit, idempotentReplay = false }) => {
    const auditChecksum = audit?.eventHash || record?.checksum || null;
    const cloudEvent =
      audit?.envelope ||
      buildCloudEventEnvelope({
        tenantId: record.tenantId,
        subject: `${record.id}:state`,
        data: {
          contract: F42_CONTRACT,
          id: record.id,
          status: record.status,
          version: record.version,
          checksum: record.checksum,
        },
      });
    const flat = {
      ...record,
      auditChecksum,
      cloudEvent,
    };
    if (idempotentReplay) {
      flat.idempotentReplay = true;
    }
    return flat;
  };

  const validateScore = (value, fieldName) => {
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0 || num > 11) {
      throw makeHttpError(
        400,
        'VALIDATION_ERROR',
        `${fieldName} must be a number between 0 and 11`,
      );
    }
    return Math.round(num);
  };

  return {
    contract: F42_CONTRACT,
    eventType: F42_EVENT_TYPE,

    async create(tenantId, actorId, input = {}, idempotencyKey) {
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          metrics.idempotentReplays += 1;
          return {
            ...cached,
            idempotentReplay: true,
          };
        }
      }

      const title =
        typeof input.title === 'string' && input.title.trim()
          ? input.title.trim()
          : 'GNSS Spoofing Cell';
      const status =
        typeof input.status === 'string' && input.status.trim()
          ? input.status.trim()
          : 'active';
      const payload =
        input.payload && typeof input.payload === 'object' ? input.payload : {};

      const { record, audit } = adapter.create({
        tenantId,
        actorId,
        title,
        status,
        payload,
      });

      const response = toFlatResponse({ record, audit });
      if (idempotencyKey) {
        adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      metrics.created += 1;
      return response;
    },

    async get(tenantId, id) {
      const record = adapter.getById({ tenantId, id });
      if (!record) return null;
      return toFlatResponse({ record });
    },

    async list(tenantId, { status, limit = 50, offset = 0 } = {}) {
      const items = adapter.list({
        tenantId,
        status,
        limit: Number(limit) || 50,
        offset: Number(offset) || 0,
      });
      return {
        items: items.map((record) => toFlatResponse({ record })),
        total: items.length,
        limit: Number(limit) || 50,
        offset: Number(offset) || 0,
      };
    },

    async update(tenantId, actorId, id, input = {}, { expectedVersion } = {}) {
      const result = adapter.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title: input.title,
        status: input.status,
        payload: input.payload,
      });
      if (!result) return null;
      metrics.updated += 1;
      return toFlatResponse({ record: result.record, audit: result.audit });
    },

    async remove(tenantId, id, actorId) {
      const deleted = adapter.delete({ tenantId, id, actorId });
      if (!deleted) return false;
      adapter.deleteSamplesByCell({ tenantId, cellId: id });
      metrics.deleted += 1;
      return true;
    },

    async ingestSample(tenantId, actorId, input = {}) {
      const cellId =
        typeof input.cellId === 'string' ? input.cellId.trim() : '';
      const h3Index =
        typeof input.h3Index === 'string' ? input.h3Index.trim() : '';

      if (!cellId) {
        throw makeHttpError(400, 'VALIDATION_ERROR', 'cellId is required');
      }
      if (!h3Index) {
        throw makeHttpError(400, 'VALIDATION_ERROR', 'h3Index is required');
      }

      const nicScore = validateScore(input.nicScore, 'nicScore');
      const nacpScore = validateScore(input.nacpScore, 'nacpScore');
      const aisJumpKm = Number(input.aisJumpKm);
      if (!Number.isFinite(aisJumpKm) || aisJumpKm < 0) {
        throw makeHttpError(
          400,
          'VALIDATION_ERROR',
          'aisJumpKm must be a non-negative finite number',
        );
      }

      const sampleCount =
        input.sampleCount !== undefined
          ? Math.max(1, Math.round(Number(input.sampleCount) || 1))
          : 1;
      const severity = computeSeverity({ nicScore, nacpScore, aisJumpKm });
      const sampledAt =
        typeof input.sampledAt === 'string' && input.sampledAt.trim()
          ? input.sampledAt.trim()
          : new Date().toISOString();

      if (breaker.isOpen()) {
        metrics.fallbacksTriggered += 1;
        const fallbackChecksum = sha256Json({
          tenantId,
          cellId,
          h3Index,
          nicScore,
          nacpScore,
          aisJumpKm,
          severity,
          fallback: '[SES-2]',
          sampledAt,
        });
        const cloudEvent = buildCloudEventEnvelope({
          tenantId,
          subject: `${cellId}:sample_fallback`,
          data: {
            contract: F42_CONTRACT,
            cellId,
            h3Index,
            nicScore,
            nacpScore,
            aisJumpKm,
            severity,
            sampleCount,
            fallbackMode: '[SES-2]',
            actorId,
            checksum: fallbackChecksum,
          },
        });
        return {
          cellId,
          h3Index,
          nicScore,
          nacpScore,
          aisJumpKm,
          severity,
          sampleCount,
          sampledAt,
          checksum: fallbackChecksum,
          fallbackMode: '[SES-2]',
          ses2Fallback: true,
          degraded: true,
          cloudEvent,
        };
      }

      try {
        if (input.simulateFailure === true) {
          throw new Error('Simulated GNSS sample ingestion failure');
        }
        const sample = adapter.insertSample({
          tenantId,
          cellId,
          h3Index,
          nicScore,
          nacpScore,
          aisJumpKm,
          severity,
          sampleCount,
          sampledAt,
        });
        breaker.recordSuccess();
        metrics.samplesIngested += 1;

        const cloudEvent = buildCloudEventEnvelope({
          tenantId,
          subject: `${cellId}:sample`,
          data: {
            contract: F42_CONTRACT,
            sampleId: sample.id,
            cellId: sample.cellId,
            h3Index: sample.h3Index,
            nicScore: sample.nicScore,
            nacpScore: sample.nacpScore,
            aisJumpKm: sample.aisJumpKm,
            severity: sample.severity,
            sampleCount: sample.sampleCount,
            actorId,
            checksum: sample.checksum,
          },
        });

        return {
          ...sample,
          auditChecksum: sample.checksum,
          ses2Fallback: false,
          cloudEvent,
        };
      } catch (err) {
        breaker.recordFailure();
        metrics.fallbacksTriggered += 1;
        const fallbackChecksum = sha256Json({
          tenantId,
          cellId,
          h3Index,
          severity,
          error: err.message,
          fallback: '[SES-2]',
          sampledAt,
        });
        const cloudEvent = buildCloudEventEnvelope({
          tenantId,
          subject: `${cellId}:sample_fallback`,
          data: {
            contract: F42_CONTRACT,
            cellId,
            h3Index,
            nicScore,
            nacpScore,
            aisJumpKm,
            severity,
            sampleCount,
            fallbackMode: '[SES-2]',
            error: err.message,
            actorId,
            checksum: fallbackChecksum,
          },
        });
        return {
          cellId,
          h3Index,
          nicScore,
          nacpScore,
          aisJumpKm,
          severity,
          sampleCount,
          sampledAt,
          checksum: fallbackChecksum,
          fallbackMode: '[SES-2]',
          ses2Fallback: true,
          degraded: true,
          error: err.message,
          cloudEvent,
        };
      }
    },

    async listSamples(tenantId, cellId, limit = 50) {
      return adapter.listSamples({ tenantId, cellId, limit });
    },

    async getTelemetry(tenantId) {
      const totalSamples = adapter.countSamples({ tenantId });
      return {
        featureId: 'R32-F42',
        contract: F42_CONTRACT,
        eventType: F42_EVENT_TYPE,
        tenantId,
        totalSamples,
        metrics: { ...metrics },
        circuitBreaker: breaker.snapshot(),
        timestamp: new Date().toISOString(),
      };
    },
  };
}
