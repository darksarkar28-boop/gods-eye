import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF36Adapter,
  F36_CONTRACT,
  F36_EVENT_TYPE,
} from './active_active_multi_region_geo_replication_adapter.js';

const SUPPORTED_REGIONS = new Set([
  'us-east-1',
  'us-west-2',
  'eu-central-1',
  'eu-west-1',
  'ap-south-1',
  'ap-southeast-1',
  'ap-northeast-1',
]);

const BREAKER_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;
const SLA_TTFB_BUDGET_MS = 80;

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

function buildCloudEvent(tenantId, type, data) {
  return {
    specversion: '1.0',
    id: `ce_${crypto.randomBytes(8).toString('hex')}`,
    source: `urn:gods-eye:tenant:${tenantId}:r32-f36`,
    type,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data,
  };
}

/**
 * Layer 2 domain service for R32-F36 (Active-Active Multi-Region Geo-Replication).
 * Implements Geo-DNS + tenant home-region routing, vector-clock conflict-free
 * replication events, sliding-window circuit breaker (5 fails / 30s), [SES-2] fallback,
 * idempotency deduplication, optimistic locking, and CloudEvents 1.0 envelopes.
 */
export function createF36Service({ db }) {
  const adapter = createF36Adapter(db);
  const breaker = createCircuitBreaker();

  function validateShardInput(input) {
    if (!input || typeof input !== 'object') {
      throw makeHttpError(
        400,
        'INVALID_INPUT',
        'Request body must be a JSON object',
      );
    }
    const title = String(input.title || '').trim();
    if (!title) {
      throw makeHttpError(400, 'INVALID_TITLE', 'title is required');
    }
    const homeRegion = String(
      input.homeRegion || input.payload?.homeRegion || 'us-east-1',
    ).trim();
    if (!SUPPORTED_REGIONS.has(homeRegion)) {
      throw makeHttpError(
        400,
        'INVALID_REGION',
        `Unsupported homeRegion: ${homeRegion}`,
      );
    }
    const rawTargets = input.replicaRegions ||
      input.payload?.replicaRegions || ['eu-central-1'];
    if (!Array.isArray(rawTargets)) {
      throw makeHttpError(
        400,
        'INVALID_REPLICAS',
        'replicaRegions must be an array',
      );
    }
    for (const r of rawTargets) {
      if (!SUPPORTED_REGIONS.has(String(r))) {
        throw makeHttpError(
          400,
          'INVALID_REGION',
          `Unsupported replicaRegion: ${r}`,
        );
      }
    }
    return { title, homeRegion, replicaRegions: rawTargets.map(String) };
  }

  return {
    contract: F36_CONTRACT,
    eventType: F36_EVENT_TYPE,

    list(tenantId, { limit = 50, status } = {}) {
      return adapter.repo.list({ tenantId, limit, status });
    },

    get(tenantId, id) {
      return adapter.repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input, { idempotencyKey } = {}) {
      if (idempotencyKey) {
        const cached = adapter.repo.getIdempotent({
          tenantId,
          idempotencyKey,
        });
        if (cached) return { ...cached, idempotentReplay: true };
      }

      const { title, homeRegion, replicaRegions } = validateShardInput(input);
      const dnsRecord = `${tenantId}.${homeRegion}.geo.gods-eye.internal`;
      const payload = {
        ...(input.payload || {}),
        homeRegion,
        replicaRegions,
        dnsRecord,
        routingPolicy: input.routingPolicy || 'latency-based-active-active',
        slaBudgetTtfbMs: SLA_TTFB_BUDGET_MS,
        contract: F36_CONTRACT,
      };
      const created = adapter.repo.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload,
      });
      const response = {
        ...created.record,
        auditChecksum: created.audit?.checksum || null,
        cloudEvent: buildCloudEvent(tenantId, F36_EVENT_TYPE, {
          action: 'shard.created',
          id: created.record.id,
          homeRegion,
          dnsRecord,
        }),
      };
      if (idempotencyKey) {
        adapter.repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    update(tenantId, actorId, id, input, { expectedVersion } = {}) {
      const existing = adapter.repo.getById({ tenantId, id });
      if (!existing) return null;
      const mergedPayload = {
        ...(existing.payload || {}),
        ...(input.payload || {}),
      };
      if (input.homeRegion !== undefined) {
        if (!SUPPORTED_REGIONS.has(String(input.homeRegion))) {
          throw makeHttpError(
            400,
            'INVALID_REGION',
            `Unsupported homeRegion: ${input.homeRegion}`,
          );
        }
        mergedPayload.homeRegion = String(input.homeRegion);
        mergedPayload.dnsRecord = `${tenantId}.${mergedPayload.homeRegion}.geo.gods-eye.internal`;
      }
      const updated = adapter.repo.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title:
          input.title !== undefined ? String(input.title).trim() : undefined,
        status: input.status,
        payload: mergedPayload,
      });
      return {
        ...updated.record,
        auditChecksum: updated.audit?.checksum || null,
        cloudEvent: buildCloudEvent(tenantId, F36_EVENT_TYPE, {
          action: 'shard.updated',
          id: updated.record.id,
          version: updated.record.version,
        }),
      };
    },

    remove(tenantId, id, actorId) {
      const deleted = adapter.repo.delete({ tenantId, id, actorId });
      if (deleted) {
        adapter.deleteReplicationEventsForShard(tenantId, id);
      }
      return deleted;
    },

    replicateShard(tenantId, actorId, input = {}) {
      const t0 = performance.now();
      const shardId = String(input.shardId || '').trim();
      if (!shardId) {
        throw makeHttpError(400, 'INVALID_SHARD_ID', 'shardId is required');
      }
      const shard = adapter.repo.getById({ tenantId, id: shardId });
      if (!shard) {
        throw makeHttpError(404, 'NOT_FOUND', `Shard not found: ${shardId}`);
      }
      const sourceRegion = String(
        input.sourceRegion || shard.payload?.homeRegion || 'us-east-1',
      );
      const targetRegion = String(input.targetRegion || 'eu-central-1');
      if (
        !SUPPORTED_REGIONS.has(sourceRegion) ||
        !SUPPORTED_REGIONS.has(targetRegion)
      ) {
        throw makeHttpError(
          400,
          'INVALID_REGION',
          'sourceRegion and targetRegion must be supported regions',
        );
      }

      if (input.simulateFailure || breaker.isOpen(tenantId)) {
        if (input.simulateFailure) {
          breaker.recordFailure(tenantId);
        }
        const elapsedMs = Number((performance.now() - t0).toFixed(3));
        const fallbackEvent = adapter.insertReplicationEvent(tenantId, {
          shardId,
          sourceRegion,
          targetRegion,
          homeRegion: shard.payload?.homeRegion || sourceRegion,
          lagMs: elapsedMs,
          ttfbMs: elapsedMs,
          vectorClock: { [sourceRegion]: shard.version },
          dnsRecord:
            shard.payload?.dnsRecord ||
            `${tenantId}.${sourceRegion}.geo.gods-eye.internal`,
          status: 'fallback-queued',
        });
        return {
          degraded: true,
          fallbackMode: 'ses-2-home-region-write-queue',
          circuitState: breaker.state(tenantId),
          replication: fallbackEvent,
          cloudEvent: buildCloudEvent(tenantId, F36_EVENT_TYPE, {
            action: 'replication.fallback',
            shardId,
            targetRegion,
          }),
        };
      }

      breaker.recordSuccess(tenantId);
      const prevClock = shard.payload?.vectorClock || {};
      const nextClock = {
        ...prevClock,
        [sourceRegion]: Number(prevClock[sourceRegion] || 0) + 1,
        [targetRegion]: Number(prevClock[targetRegion] || 0) + 1,
      };
      const elapsedMs = Number((performance.now() - t0).toFixed(3));
      const dnsRecord =
        shard.payload?.dnsRecord ||
        `${tenantId}.${shard.payload?.homeRegion || sourceRegion}.geo.gods-eye.internal`;
      const replication = adapter.insertReplicationEvent(tenantId, {
        shardId,
        sourceRegion,
        targetRegion,
        homeRegion: shard.payload?.homeRegion || sourceRegion,
        lagMs: elapsedMs,
        ttfbMs: elapsedMs,
        vectorClock: nextClock,
        dnsRecord,
        status: 'replicated',
      });
      adapter.repo.update({
        tenantId,
        id: shardId,
        actorId,
        payload: {
          ...(shard.payload || {}),
          vectorClock: nextClock,
          lastReplicatedAt: replication.replicatedAt,
        },
      });
      return {
        degraded: false,
        circuitState: breaker.state(tenantId),
        slaMet: elapsedMs < SLA_TTFB_BUDGET_MS,
        slaBudgetTtfbMs: SLA_TTFB_BUDGET_MS,
        replication,
        cloudEvent: buildCloudEvent(tenantId, F36_EVENT_TYPE, {
          action: 'replication.completed',
          shardId,
          sourceRegion,
          targetRegion,
          ttfbMs: elapsedMs,
        }),
      };
    },

    listReplicationEvents(tenantId, shardId, limit = 50) {
      return adapter.listReplicationEvents(tenantId, shardId, limit);
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F36',
        contract: F36_CONTRACT,
        circuitState: breaker.state(tenantId),
        supportedRegions: Array.from(SUPPORTED_REGIONS),
        slaBudgetTtfbMs: SLA_TTFB_BUDGET_MS,
        totalShards: adapter.repo.list({ tenantId, limit: 1000 }).length,
        totalReplicationEvents: adapter.countReplicationEvents(tenantId),
      };
    },
  };
}
