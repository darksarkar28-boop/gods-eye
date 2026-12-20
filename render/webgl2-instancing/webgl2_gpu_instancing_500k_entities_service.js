import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF59Adapter,
  F59_CONTRACT,
  F59_EVENT_TYPE,
} from './webgl2_gpu_instancing_500k_entities_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const ALLOWED_GPU_TIERS = new Set([
  'desktop_rtx',
  'apple_silicon',
  'mobile_gpu',
]);
const MOBILE_LOD_CAP = 50_000;
const DESKTOP_LOD_CAP = 500_000;
const MAX_INSTANCES_PER_DRAW = 65_536;
const INSTANCE_STRIDE_BYTES = 32;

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
    source: '/gods-eye/render/webgl2-instancing/r32-f59',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

function computeDeterministicFrameMetrics(
  gpuTier,
  renderedEntities,
  degradedFallback,
) {
  let frameTimeMs;
  if (gpuTier === 'desktop_rtx') {
    frameTimeMs = 1.8 + (renderedEntities / DESKTOP_LOD_CAP) * 10.2;
  } else if (gpuTier === 'apple_silicon') {
    frameTimeMs = 2.1 + (renderedEntities / DESKTOP_LOD_CAP) * 12.4;
  } else {
    frameTimeMs = 3.0 + (renderedEntities / MOBILE_LOD_CAP) * 11.5;
  }
  if (degradedFallback) {
    frameTimeMs += 0.8;
  }
  frameTimeMs = Number(frameTimeMs.toFixed(3));
  const achievedFps = Number(Math.min(120, 1000 / frameTimeMs).toFixed(2));
  return { frameTimeMs, achievedFps };
}

/**
 * R32-F59 Domain Service: WebGL2 GPU Instancing for 500k Entities.
 * Benchmarks GPU instanced rendering pools with mobile 50k cluster LOD capping,
 * sliding-window circuit breaker + [SES-2] fallback, and HMAC-SHA256 frame signing.
 */
export function createF59Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF59Service requires a SQLite database instance');
  }
  const adapter = createF59Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f59-webgl2-instancing-hmac-v1')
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

  function signFrame(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyFrameSignature(payload, sigHex) {
    const expected = Buffer.from(signFrame(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F59',
    contract: F59_CONTRACT,
    eventType: F59_EVENT_TYPE,
    verifyFrameSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F59_EVENT_TYPE, record.id, {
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
      const record = updated.record || updated;
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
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

    benchmarkFrame(tenantId, actorId, input = {}) {
      const started = performance.now();
      const poolId = String(input.poolId || '').trim();
      const gpuTier = String(input.gpuTier || '')
        .trim()
        .toLowerCase();
      const rawEntityCount = input.entityCount;
      const entityCount = Number(rawEntityCount);

      if (!poolId) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'poolId is required');
      }
      if (!ALLOWED_GPU_TIERS.has(gpuTier)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `gpuTier must be one of: ${Array.from(ALLOWED_GPU_TIERS).join(', ')}`,
        );
      }
      if (
        rawEntityCount === undefined ||
        rawEntityCount === null ||
        rawEntityCount === '' ||
        !Number.isFinite(entityCount) ||
        entityCount < 0
      ) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'entityCount must be a non-negative number',
        );
      }

      const parent = adapter.get({ tenantId, id: poolId });
      if (!parent) {
        throw createHttpError(
          404,
          'NOT_FOUND',
          `R32-F59 GPU instance pool not found: ${poolId}`,
        );
      }

      const safeEntityCount = Math.trunc(entityCount);
      const isMobile = gpuTier === 'mobile_gpu';
      const activeLodCap = isMobile ? MOBILE_LOD_CAP : DESKTOP_LOD_CAP;
      const clusterLodActive = isMobile
        ? safeEntityCount > MOBILE_LOD_CAP
        : safeEntityCount > DESKTOP_LOD_CAP;
      const renderedEntities = Math.min(safeEntityCount, activeLodCap);
      const instancedDrawCalls =
        Math.ceil(renderedEntities / MAX_INSTANCES_PER_DRAW) || 1;
      const strideBytes = INSTANCE_STRIDE_BYTES;
      const bufferBytes = renderedEntities * strideBytes;

      const now = Date.now();
      let degradedFallback = false;
      let fallbackReason = null;
      if (input.simulateUpstreamFailure || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackReason =
          '[SES-2] software cluster-LOD instancing fallback (WebGL2 context degraded)';
      }

      const { frameTimeMs, achievedFps } = computeDeterministicFrameMetrics(
        gpuTier,
        renderedEntities,
        degradedFallback,
      );

      const frame = adapter.insertFrameTelemetry({
        tenantId,
        poolId,
        gpuTier,
        entityCount: safeEntityCount,
        activeLodCap,
        clusterLodActive,
        instancedDrawCalls,
        frameTimeMs,
        achievedFps,
      });

      const signature = signFrame({
        id: frame.id,
        poolId,
        gpuTier,
        entityCount: safeEntityCount,
        activeLodCap,
        clusterLodActive,
        instancedDrawCalls,
        frameTimeMs,
        achievedFps,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'benchmark',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      return {
        ...frame,
        renderedEntities,
        strideBytes,
        bufferBytes,
        degradedFallback,
        fallbackReason,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F59_EVENT_TYPE, frame.id, {
          poolId,
          gpuTier,
          entityCount: safeEntityCount,
          renderedEntities,
          activeLodCap,
          clusterLodActive,
          instancedDrawCalls,
          strideBytes,
          bufferBytes,
          frameTimeMs,
          achievedFps,
        }),
      };
    },

    listFrameTelemetry(tenantId, poolId, limit = 50) {
      return adapter.listFrameTelemetry(tenantId, poolId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      const totalFrames = adapter.countFrameTelemetry(tenantId);
      return {
        featureId: 'R32-F59',
        contract: F59_CONTRACT,
        tenantId,
        totalFrames,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        desktopLodCap: DESKTOP_LOD_CAP,
        mobileLodCap: MOBILE_LOD_CAP,
        strideBytes: INSTANCE_STRIDE_BYTES,
        checksum: sha256Json({
          featureId: 'R32-F59',
          tenantId,
          totalFrames,
        }),
      };
    },
  };
}
