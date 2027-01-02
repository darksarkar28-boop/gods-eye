/**
 * Service layer for Feature R32-F02:
 * 4D Temporal Incident Playback Scrubber.
 *
 * Implements streaming temporal playback with adaptive backpressure
 * (bounded frame buffer with high-water/low-water chunking), deterministic
 * SHA-256 checksum verification across incident frames, time-window scrubbing,
 * and [SES-2] deterministic fallback when primary frame assembly fails.
 *
 * @module core/4d/4d_temporal_incident_playback_scrubber_service
 */

import { performance } from 'node:perf_hooks';
import { createCircuitBreaker, sha256Json } from '../db/sqliteClient.js';
import { createF02Adapter } from './4d_temporal_incident_playback_scrubber_adapter.js';
import {
  F02_EVENT_TYPE,
  F02_FEATURE_ID,
  F02_ROUTE_SLUG,
  F02_TABLE_NAME,
  validateCreateF02Input,
  validateUpdateF02Input,
} from './4d_temporal_incident_playback_scrubber_schema.js';

const GENESIS_FRAME_HASH = '0'.repeat(64);

/**
 * Create a structured HTTP-aware error.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @param {string[]} [errors]
 */
function createServiceError(message, statusCode, code, errors) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (errors) {
    err.errors = errors;
  }
  return err;
}

/**
 * Compute adaptive backpressure watermarks and bounded chunk sizing.
 * @param {{ maxBufferFrames: number, highWaterRatio: number, lowWaterRatio: number, playbackRate: number }} config
 */
function computeBackpressureConfig({
  maxBufferFrames,
  highWaterRatio,
  lowWaterRatio,
  playbackRate,
}) {
  const highWaterMark = Math.max(
    1,
    Math.min(maxBufferFrames, Math.floor(maxBufferFrames * highWaterRatio)),
  );
  const lowWaterMark = Math.max(
    1,
    Math.min(highWaterMark, Math.floor(maxBufferFrames * lowWaterRatio)),
  );
  const rateScale = Math.max(1, Math.log2(playbackRate + 1));
  const adaptiveChunkSize = Math.max(
    1,
    Math.min(highWaterMark, Math.ceil(maxBufferFrames / (rateScale * 2))),
  );
  return {
    maxBufferFrames,
    highWaterMark,
    lowWaterMark,
    adaptiveChunkSize,
  };
}

/**
 * Deterministically sort incident frames by timestamp and 4D coordinates.
 * @param {Array<{ timestampMs: number, entityId: string, lat: number, lon: number, alt: number, metadata?: Record<string, unknown> }>} frames
 */
function sortFramesDeterministically(frames) {
  return [...frames].sort((a, b) => {
    if (a.timestampMs !== b.timestampMs) return a.timestampMs - b.timestampMs;
    if (a.entityId !== b.entityId) return a.entityId < b.entityId ? -1 : 1;
    if (a.lat !== b.lat) return a.lat - b.lat;
    if (a.lon !== b.lon) return a.lon - b.lon;
    return a.alt - b.alt;
  });
}

/**
 * Compute a chained SHA-256 digest for a single frame.
 * @param {{ index: number, frame: { timestampMs: number, entityId: string, lat: number, lon: number, alt: number, metadata?: Record<string, unknown> }, prevChecksum: string }} params
 */
function computeFrameChecksum({ index, frame, prevChecksum }) {
  return sha256Json({
    index,
    timestampMs: frame.timestampMs,
    entityId: frame.entityId,
    lat: frame.lat,
    lon: frame.lon,
    alt: frame.alt,
    metadata: frame.metadata ?? null,
    prevChecksum,
  });
}

/**
 * Primary temporal frame assembly: filters frames to [startEpochMs, endEpochMs],
 * sorts deterministically, applies bounded buffer enforcement, and builds
 * chained SHA-256 checksums across all incident frames.
 * @param {{ startEpochMs: number, endEpochMs: number, cursorEpochMs: number, playbackRate: number, maxBufferFrames: number, highWaterRatio: number, lowWaterRatio: number, frames: Array<{ timestampMs: number, entityId: string, lat: number, lon: number, alt: number, metadata?: Record<string, unknown> }> }} params
 */
function assemblePrimaryPlaybackTimeline({
  startEpochMs,
  endEpochMs,
  cursorEpochMs,
  playbackRate,
  maxBufferFrames,
  highWaterRatio,
  lowWaterRatio,
  frames,
}) {
  const backpressure = computeBackpressureConfig({
    maxBufferFrames,
    highWaterRatio,
    lowWaterRatio,
    playbackRate,
  });

  const inWindow = frames.filter(
    (f) => f.timestampMs >= startEpochMs && f.timestampMs <= endEpochMs,
  );
  const sorted = sortFramesDeterministically(inWindow);

  let prevChecksum = GENESIS_FRAME_HASH;
  const assembledFrames = sorted.map((frame, index) => {
    const frameChecksum = computeFrameChecksum({ index, frame, prevChecksum });
    const entry = {
      index,
      timestampMs: frame.timestampMs,
      entityId: frame.entityId,
      lat: frame.lat,
      lon: frame.lon,
      alt: frame.alt,
      ...(frame.metadata !== undefined ? { metadata: frame.metadata } : {}),
      prevChecksum,
      checksum: frameChecksum,
    };
    prevChecksum = frameChecksum;
    return entry;
  });

  const timelineChecksum = sha256Json({
    mode: 'primary',
    startEpochMs,
    endEpochMs,
    playbackRate,
    frameCount: assembledFrames.length,
    headChecksum: prevChecksum,
  });

  return {
    mode: 'primary',
    fallbackUsed: false,
    fallbackReason: null,
    startEpochMs,
    endEpochMs,
    cursorEpochMs,
    playbackRate,
    maxBufferFrames,
    highWaterRatio,
    lowWaterRatio,
    backpressure,
    inputFrameCount: frames.length,
    inWindowFrameCount: assembledFrames.length,
    droppedOutOfWindowCount: Math.max(
      0,
      frames.length - assembledFrames.length,
    ),
    timelineChecksum,
    frames: assembledFrames,
  };
}

/**
 * [SES-2] Deterministic fallback frame assembly used when primary assembly fails
 * or the circuit breaker is open. Bounds output strictly to lowWaterMark keyframes
 * and computes deterministic SHA-256 checksums without external dependencies.
 * @param {{ startEpochMs: number, endEpochMs: number, cursorEpochMs: number, playbackRate: number, maxBufferFrames: number, highWaterRatio: number, lowWaterRatio: number, frames: Array<{ timestampMs: number, entityId: string, lat: number, lon: number, alt: number, metadata?: Record<string, unknown> }>, reason: string }} params
 */
function assembleSes2FallbackTimeline({
  startEpochMs,
  endEpochMs,
  cursorEpochMs,
  playbackRate,
  maxBufferFrames,
  highWaterRatio,
  lowWaterRatio,
  frames,
  reason,
}) {
  const backpressure = computeBackpressureConfig({
    maxBufferFrames,
    highWaterRatio,
    lowWaterRatio,
    playbackRate,
  });

  const inWindow = sortFramesDeterministically(
    frames.filter(
      (f) => f.timestampMs >= startEpochMs && f.timestampMs <= endEpochMs,
    ),
  );

  // Deterministically decimate to stay within lowWaterMark during degraded mode.
  const cap = Math.max(1, backpressure.lowWaterMark);
  const stride = inWindow.length > cap ? Math.ceil(inWindow.length / cap) : 1;
  const sampled = [];
  for (let i = 0; i < inWindow.length && sampled.length < cap; i += stride) {
    sampled.push(inWindow[i]);
  }

  let prevChecksum = GENESIS_FRAME_HASH;
  const assembledFrames = sampled.map((frame, index) => {
    const frameChecksum = computeFrameChecksum({ index, frame, prevChecksum });
    const entry = {
      index,
      timestampMs: frame.timestampMs,
      entityId: frame.entityId,
      lat: frame.lat,
      lon: frame.lon,
      alt: frame.alt,
      ...(frame.metadata !== undefined ? { metadata: frame.metadata } : {}),
      prevChecksum,
      checksum: frameChecksum,
    };
    prevChecksum = frameChecksum;
    return entry;
  });

  const timelineChecksum = sha256Json({
    mode: 'ses2_deterministic_fallback',
    reason,
    startEpochMs,
    endEpochMs,
    playbackRate,
    frameCount: assembledFrames.length,
    headChecksum: prevChecksum,
  });

  return {
    mode: 'ses2_deterministic_fallback',
    fallbackUsed: true,
    fallbackReason: reason,
    startEpochMs,
    endEpochMs,
    cursorEpochMs,
    playbackRate,
    maxBufferFrames,
    highWaterRatio,
    lowWaterRatio,
    backpressure: {
      ...backpressure,
      adaptiveChunkSize: Math.max(
        1,
        Math.min(backpressure.lowWaterMark, backpressure.adaptiveChunkSize),
      ),
    },
    inputFrameCount: frames.length,
    inWindowFrameCount: assembledFrames.length,
    droppedOutOfWindowCount: Math.max(0, frames.length - inWindow.length),
    timelineChecksum,
    frames: assembledFrames,
  };
}

/**
 * Create the Feature R32-F02 ("4D Temporal Incident Playback Scrubber") service.
 * All entity state is persisted in SQLite via the adapter; zero in-memory entity maps.
 * @param {{ db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF02Adapter> }} params
 */
export function createF02Service({ db, adapter } = {}) {
  const repoAdapter = adapter || createF02Adapter({ db });
  const circuitBreaker = createCircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 5_000,
  });

  return {
    featureId: F02_FEATURE_ID,
    routeSlug: F02_ROUTE_SLUG,
    eventType: F02_EVENT_TYPE,
    tableName: F02_TABLE_NAME,

    /**
     * Create a new 4D Temporal Incident Playback Scrubber session.
     * Supports idempotency keys, deterministic SHA-256 frame checksums,
     * and [SES-2] circuit-breaker fallback on primary assembly failure.
     * @param {{ tenantId: string, actorId: string, input: unknown, idempotencyKey?: string, simulateFailure?: boolean }} params
     */
    async create({
      tenantId,
      actorId,
      input,
      idempotencyKey,
      simulateFailure = false,
    }) {
      const t0 = performance.now();

      if (idempotencyKey) {
        const cached = repoAdapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          const latencyMs = Math.max(0, performance.now() - t0);
          repoAdapter.recordUsage({
            tenantId,
            actorId,
            action: 'create_idempotent_hit',
            units: 0,
            latencyMs,
            fallbackUsed: Boolean(cached.fallbackUsed),
          });
          return { ...cached, idempotentReplay: true, latencyMs };
        }
      }

      const validation = validateCreateF02Input(input);
      if (!validation.ok) {
        throw createServiceError(
          `Invalid R32-F02 create payload: ${validation.errors.join('; ')}`,
          400,
          'VALIDATION_ERROR',
          validation.errors,
        );
      }

      const v = validation.value;
      const execution = await circuitBreaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated primary 4D frame assembly failure');
          }
          return assemblePrimaryPlaybackTimeline(v);
        },
        async ({ reason }) =>
          assembleSes2FallbackTimeline({
            ...v,
            reason,
          }),
      );

      const payload = execution.data;
      const { record, audit } = repoAdapter.create({
        tenantId,
        title: v.title,
        status: v.status,
        payload,
        actorId,
        checksum: payload.timelineChecksum,
      });

      const latencyMs = Math.max(0, performance.now() - t0);
      repoAdapter.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: Math.max(1, payload.frames.length),
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      const response = {
        record,
        audit,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
        latencyMs,
        featureId: F02_FEATURE_ID,
        routeSlug: F02_ROUTE_SLUG,
      };

      if (idempotencyKey) {
        repoAdapter.saveIdempotent({ tenantId, idempotencyKey, response });
      }

      return response;
    },

    /**
     * List 4D playback scrubber sessions for a tenant.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    async list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const t0 = performance.now();
      const result = repoAdapter.list({ tenantId, status, limit, offset });
      const latencyMs = Math.max(0, performance.now() - t0);
      repoAdapter.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'list',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return { ...result, latencyMs };
    },

    /**
     * Retrieve a single 4D playback scrubber session by ID for a tenant.
     * @param {{ tenantId: string, id: string }} params
     */
    async getById({ tenantId, id }) {
      const t0 = performance.now();
      const record = repoAdapter.getById({ tenantId, id });
      const latencyMs = Math.max(0, performance.now() - t0);
      repoAdapter.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'get',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return record;
    },

    /**
     * Update an existing 4D playback scrubber session with optimistic locking,
     * re-validating temporal window bounds and recomputing deterministic SHA-256 checksums.
     * @param {{ tenantId: string, actorId: string, id: string, expectedVersion?: number, input: unknown }} params
     */
    async update({ tenantId, actorId, id, expectedVersion, input }) {
      const t0 = performance.now();
      const validation = validateUpdateF02Input(input);
      if (!validation.ok) {
        throw createServiceError(
          `Invalid R32-F02 update payload: ${validation.errors.join('; ')}`,
          400,
          'VALIDATION_ERROR',
          validation.errors,
        );
      }

      const existing = repoAdapter.getById({ tenantId, id });
      if (!existing) {
        throw createServiceError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }

      const patch = validation.value;
      const prev = existing.payload || {};

      const merged = {
        startEpochMs:
          patch.startEpochMs !== undefined
            ? patch.startEpochMs
            : prev.startEpochMs,
        endEpochMs:
          patch.endEpochMs !== undefined ? patch.endEpochMs : prev.endEpochMs,
        cursorEpochMs:
          patch.cursorEpochMs !== undefined
            ? patch.cursorEpochMs
            : prev.cursorEpochMs,
        playbackRate:
          patch.playbackRate !== undefined
            ? patch.playbackRate
            : prev.playbackRate,
        maxBufferFrames:
          patch.maxBufferFrames !== undefined
            ? patch.maxBufferFrames
            : prev.maxBufferFrames,
        highWaterRatio:
          patch.highWaterRatio !== undefined
            ? patch.highWaterRatio
            : (prev.highWaterRatio ?? 0.8),
        lowWaterRatio:
          patch.lowWaterRatio !== undefined
            ? patch.lowWaterRatio
            : (prev.lowWaterRatio ?? 0.25),
        frames: patch.frames !== undefined ? patch.frames : prev.frames || [],
      };

      const mergedErrors = [];
      if (merged.startEpochMs >= merged.endEpochMs) {
        mergedErrors.push('startEpochMs must be strictly less than endEpochMs');
      }
      if (
        merged.cursorEpochMs < merged.startEpochMs ||
        merged.cursorEpochMs > merged.endEpochMs
      ) {
        mergedErrors.push(
          'cursorEpochMs must be within [startEpochMs, endEpochMs]',
        );
      }
      if (merged.lowWaterRatio >= merged.highWaterRatio) {
        mergedErrors.push(
          'lowWaterRatio must be strictly less than highWaterRatio',
        );
      }
      if (mergedErrors.length > 0) {
        throw createServiceError(
          `Invalid R32-F02 merged state: ${mergedErrors.join('; ')}`,
          400,
          'VALIDATION_ERROR',
          mergedErrors,
        );
      }

      const execution = await circuitBreaker.execute(
        async () => assemblePrimaryPlaybackTimeline(merged),
        async ({ reason }) =>
          assembleSes2FallbackTimeline({
            ...merged,
            reason,
          }),
      );

      const nextPayload = execution.data;
      const { record, audit } = repoAdapter.update({
        tenantId,
        id,
        expectedVersion,
        title: patch.title !== undefined ? patch.title : existing.title,
        status: patch.status !== undefined ? patch.status : existing.status,
        payload: nextPayload,
        actorId,
        checksum: nextPayload.timelineChecksum,
      });

      const latencyMs = Math.max(0, performance.now() - t0);
      repoAdapter.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: Math.max(1, nextPayload.frames.length),
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      return {
        record,
        audit,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
        latencyMs,
      };
    },

    /**
     * Delete a 4D playback scrubber session for a tenant.
     * @param {{ tenantId: string, actorId: string, id: string }} params
     */
    async delete({ tenantId, actorId, id, expectedVersion }) {
      const t0 = performance.now();
      const result = repoAdapter.delete({
        tenantId,
        id,
        actorId,
        expectedVersion,
      });
      const latencyMs = Math.max(0, performance.now() - t0);
      repoAdapter.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return { ...result, latencyMs };
    },

    // Each request grants credit for a bounded number of frames. Bind
    // offsets to a version so concurrent ingestion cannot mix timelines.
    readChunk({ tenantId, id, version, from, offset = 0, limit = 200 }) {
      const record = repoAdapter.getById({ tenantId, id });
      if (!record)
        throw createServiceError('Missing timeline', 404, 'NOT_FOUND');
      if (version !== record.version)
        throw createServiceError('Timeline changed', 409, 'VERSION_CONFLICT');
      const {
        frames,
        backpressure: bp,
        startEpochMs,
        endEpochMs,
      } = record.payload;
      if (
        from < startEpochMs ||
        from > endEpochMs ||
        !Number.isSafeInteger(from)
      )
        throw createServiceError('Invalid cursor', 400, 'INVALID_CURSOR');
      let prev = GENESIS_FRAME_HASH,
        start = frames.length;
      for (const [index, frame] of frames.entries()) {
        const digest = computeFrameChecksum({
          index,
          frame,
          prevChecksum: prev,
        });
        if (
          frame.index !== index ||
          frame.prevChecksum !== prev ||
          digest !== frame.checksum
        )
          throw createServiceError('Corrupted frame', 422, 'FRAME_INTEGRITY');
        if (frame.timestampMs >= from && start === frames.length) start = index;
        prev = digest;
      }
      const size = Math.max(
        1,
        Math.min(limit, bp.highWaterMark, bp.adaptiveChunkSize),
      );
      const items = frames.slice(start + offset, start + offset + size);
      const next = offset + items.length;
      return {
        version,
        items,
        next: start + next < frames.length ? next : null,
        nextTime: frames[start + next]?.timestampMs ?? null,
      };
    },

    /**
     * Stream playback frames from cursorEpochMs..endEpochMs as an array of SSE
     * event objects `{ event, data }` with adaptive high-water/low-water
     * backpressure chunking and deterministic SHA-256 frame checksum verification.
     * @param {{ tenantId: string, id: string }} params
     * @returns {Promise<Array<{ event: string, data: Record<string, unknown> }>>}
     */
    async streamPlaybackFrames({ tenantId, id }) {
      const t0 = performance.now();
      const record = repoAdapter.getById({ tenantId, id });
      if (!record) {
        throw createServiceError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }

      const payload = record.payload || {};
      const allFrames = Array.isArray(payload.frames) ? payload.frames : [];
      const cursorEpochMs = payload.cursorEpochMs ?? payload.startEpochMs ?? 0;
      const endEpochMs = payload.endEpochMs ?? cursorEpochMs;
      const playbackRate = payload.playbackRate ?? 1;
      const maxBufferFrames = payload.maxBufferFrames ?? 256;
      const highWaterRatio = payload.highWaterRatio ?? 0.8;
      const lowWaterRatio = payload.lowWaterRatio ?? 0.25;

      const bp = computeBackpressureConfig({
        maxBufferFrames,
        highWaterRatio,
        lowWaterRatio,
        playbackRate,
      });

      // Verify full SHA-256 chain integrity across stored frames.
      let runningPrevHash = GENESIS_FRAME_HASH;
      const verifiedFrames = [];
      let allChecksumsVerified = true;

      for (let i = 0; i < allFrames.length; i += 1) {
        const f = allFrames[i];
        const expectedChecksum = computeFrameChecksum({
          index: i,
          frame: f,
          prevChecksum: runningPrevHash,
        });
        const frameVerified = f.checksum === expectedChecksum;
        if (!frameVerified) {
          allChecksumsVerified = false;
        }
        runningPrevHash = expectedChecksum;

        if (f.timestampMs >= cursorEpochMs && f.timestampMs <= endEpochMs) {
          verifiedFrames.push({
            index: i,
            timestampMs: f.timestampMs,
            entityId: f.entityId,
            lat: f.lat,
            lon: f.lon,
            alt: f.alt,
            ...(f.metadata !== undefined ? { metadata: f.metadata } : {}),
            checksum: expectedChecksum,
            checksumVerified: frameVerified,
          });
        }
      }

      const events = [];
      events.push({
        event: 'playback.start',
        data: {
          id: record.id,
          tenantId,
          featureId: F02_FEATURE_ID,
          title: record.title,
          status: record.status,
          mode: payload.mode || 'primary',
          startEpochMs: payload.startEpochMs,
          endEpochMs,
          cursorEpochMs,
          playbackRate,
          maxBufferFrames: bp.maxBufferFrames,
          highWaterMark: bp.highWaterMark,
          lowWaterMark: bp.lowWaterMark,
          adaptiveChunkSize: bp.adaptiveChunkSize,
          totalFrames: verifiedFrames.length,
          timelineChecksum: payload.timelineChecksum || record.checksum,
        },
      });

      let chunkIndex = 0;
      let bufferedFrames = 0;
      let offset = 0;

      while (offset < verifiedFrames.length) {
        const remainingCapacity = Math.max(
          1,
          bp.maxBufferFrames - bufferedFrames,
        );
        const take = Math.min(
          bp.adaptiveChunkSize,
          remainingCapacity,
          verifiedFrames.length - offset,
        );
        const chunkFrames = verifiedFrames.slice(offset, offset + take);
        offset += take;
        bufferedFrames += chunkFrames.length;

        const chunkChecksum = sha256Json({
          id: record.id,
          chunkIndex,
          frameChecksums: chunkFrames.map((cf) => cf.checksum),
        });

        const throttled = bufferedFrames >= bp.highWaterMark;
        events.push({
          event: 'playback.chunk',
          data: {
            id: record.id,
            chunkIndex,
            frameCount: chunkFrames.length,
            windowStartMs: chunkFrames[0].timestampMs,
            windowEndMs: chunkFrames[chunkFrames.length - 1].timestampMs,
            chunkChecksum,
            allFramesVerified: chunkFrames.every((cf) => cf.checksumVerified),
            backpressure: {
              bufferedFrames,
              maxBufferFrames: bp.maxBufferFrames,
              highWaterMark: bp.highWaterMark,
              lowWaterMark: bp.lowWaterMark,
              throttled,
            },
            frames: chunkFrames,
          },
        });

        if (throttled && offset < verifiedFrames.length) {
          const drainedTo = Math.min(bufferedFrames, bp.lowWaterMark);
          events.push({
            event: 'playback.backpressure',
            data: {
              id: record.id,
              chunkIndex,
              state: 'high_water_drain',
              bufferedBeforeDrain: bufferedFrames,
              drainedToFrames: drainedTo,
              highWaterMark: bp.highWaterMark,
              lowWaterMark: bp.lowWaterMark,
            },
          });
          bufferedFrames = drainedTo;
        }

        chunkIndex += 1;
      }

      const latencyMs = Math.max(0, performance.now() - t0);
      events.push({
        event: 'playback.complete',
        data: {
          id: record.id,
          tenantId,
          emittedFrames: verifiedFrames.length,
          chunkCount: chunkIndex,
          allChecksumsVerified,
          timelineChecksum: payload.timelineChecksum || record.checksum,
          fallbackUsed: Boolean(payload.fallbackUsed),
          latencyMs,
        },
      });

      repoAdapter.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'stream_playback_frames',
        units: Math.max(1, verifiedFrames.length),
        latencyMs,
        fallbackUsed: Boolean(payload.fallbackUsed),
      });

      return events;
    },

    /**
     * Return usage ledger summary, audit event count, and circuit-breaker state for a tenant.
     * @param {{ tenantId: string }} params
     */
    async getTelemetry({ tenantId }) {
      const t0 = performance.now();
      const usage = repoAdapter.getUsageSummary({ tenantId });
      const auditEvents = repoAdapter.listAuditEvents({ tenantId });
      const listing = repoAdapter.list({ tenantId, limit: 1, offset: 0 });
      const latencyMs = Math.max(0, performance.now() - t0);

      repoAdapter.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'telemetry',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        featureId: F02_FEATURE_ID,
        routeSlug: F02_ROUTE_SLUG,
        eventType: F02_EVENT_TYPE,
        tableName: F02_TABLE_NAME,
        tenantId,
        circuitState: circuitBreaker.getState(),
        usage,
        entityCount: listing.total,
        auditEventCount: auditEvents.length,
        latencyMs,
      };
    },
  };
}
