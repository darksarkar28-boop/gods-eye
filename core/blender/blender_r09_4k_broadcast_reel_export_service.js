/**
 * Feature R32-F07: Blender & R09 4K Broadcast Reel Export — Durable Planner,
 * Blender Python 4K Script Generator, Durable Webhook Dispatcher,
 * Per-Target Circuit-Breaker Isolation & SSE Progress Service.
 * @module core/blender/blender_r09_4k_broadcast_reel_export_service
 */

import crypto from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  buildCloudEvent,
  canonicalJson,
  createCircuitBreaker,
  sha256Json,
} from '../db/sqliteClient.js';
import { createF07Adapter } from './blender_r09_4k_broadcast_reel_export_adapter.js';
import {
  EVENT_TYPE,
  FEATURE_ID,
  ROUTE_SLUG,
  TABLE_NAME,
  WEBHOOK_DELIVERIES_TABLE,
  validateCreateF07Input,
  validateDispatchWebhookInput,
  validateUpdateF07Input,
} from './blender_r09_4k_broadcast_reel_export_schema.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 30_000;

const BITRATE_MBPS_BY_RESOLUTION = Object.freeze({
  '1920x1080': 65,
  '3840x2160': 180,
  '7680x4320': 420,
});

const BLENDER_CODEC_PROFILES = Object.freeze({
  prores_422_hq: Object.freeze({
    format: 'QUICKTIME',
    codec: 'PRORES',
    extension: '.mov',
    colorDepth: '10',
    crf: 'HIGH',
  }),
  h265_10bit: Object.freeze({
    format: 'MPEG4',
    codec: 'H265',
    extension: '.mp4',
    colorDepth: '10',
    crf: 'HIGH',
  }),
  h264_broadcast: Object.freeze({
    format: 'MPEG4',
    codec: 'H264',
    extension: '.mp4',
    colorDepth: '8',
    crf: 'HIGH',
  }),
  dnxhd_hqx: Object.freeze({
    format: 'QUICKTIME',
    codec: 'DNXHD',
    extension: '.mov',
    colorDepth: '10',
    crf: 'HIGH',
  }),
});

function createValidationError(errors) {
  const err = new Error(`Validation failed: ${errors.join('; ')}`);
  err.statusCode = 400;
  err.code = 'VALIDATION_ERROR';
  err.details = errors;
  return err;
}

function createNotFoundError(id) {
  const err = new Error(`Export job not found: ${id}`);
  err.statusCode = 404;
  err.code = 'NOT_FOUND';
  return err;
}

function resolveSigningSecret(secret) {
  if (typeof secret === 'string' && secret.trim()) {
    return secret.trim();
  }
  if (
    typeof process.env.GODS_EYE_WEBHOOK_SECRET === 'string' &&
    process.env.GODS_EYE_WEBHOOK_SECRET.trim()
  ) {
    return process.env.GODS_EYE_WEBHOOK_SECRET.trim();
  }
  return null;
}

function resolveTargetKey(webhookUrl) {
  if (!webhookUrl) {
    return 'blender-r09-local-worker';
  }
  try {
    const parsed = new URL(webhookUrl);
    return parsed.origin;
  } catch {
    return 'blender-r09-local-worker';
  }
}

function sanitizeSlug(value, fallback = 'broadcast_reel') {
  const cleaned = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function formatPyFloat(num, decimals = 6) {
  const safe = Number.isFinite(num) ? num : 0;
  return Number(safe.toFixed(decimals)).toString();
}

function fovDegToLensMm(fovDeg, sensorWidthMm = 36.0) {
  const clampedFov = Math.min(Math.max(Number(fovDeg) || 50, 1), 179);
  const rad = (clampedFov * Math.PI) / 180;
  return sensorWidthMm / (2 * Math.tan(rad / 2));
}

function timingSafeHexEqual(expectedHex, providedHex) {
  if (
    typeof expectedHex !== 'string' ||
    typeof providedHex !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(expectedHex) ||
    !/^[0-9a-f]{64}$/i.test(providedHex)
  ) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const providedBuf = Buffer.from(providedHex.toLowerCase(), 'hex');
  if (expectedBuf.length !== providedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

/**
 * Compute a deterministic exponential-jitter retry backoff schedule.
 * Uses SHA-256 over the seed and attempt index so jitter is reproducible.
 * @param {{ baseDelayMs?: number, maxRetries?: number, seed?: string }} params
 * @returns {Array<{ attempt: number, baseDelayMs: number, exponentialDelayMs: number, jitterMs: number, delayMs: number, cumulativeDelayMs: number }>}
 */
export function computeRetryBackoffSchedule({
  baseDelayMs = 250,
  maxRetries = 4,
  seed = 'r32-f07',
} = {}) {
  const schedule = [];
  let cumulativeDelayMs = 0;

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    const exponentialDelayMs = baseDelayMs * 2 ** (attempt - 1);
    const halfWindow = Math.floor(exponentialDelayMs / 2);
    const digest = crypto
      .createHash('sha256')
      .update(`${seed}:attempt:${attempt}`, 'utf8')
      .digest();
    const ratio = digest.readUInt32BE(0) / 0xffffffff;
    const jitterMs = Math.round(halfWindow * ratio);
    const delayMs = halfWindow + jitterMs;
    cumulativeDelayMs += delayMs;
    schedule.push({
      attempt,
      baseDelayMs,
      exponentialDelayMs,
      jitterMs,
      delayMs,
      cumulativeDelayMs,
    });
  }

  return schedule;
}

/**
 * Compute a real Node crypto HMAC-SHA256 webhook signature.
 * Never falls back to a hardcoded secret.
 * @param {{ payload: unknown, secret?: string, timestamp?: number }} params
 */
export function computeWebhookSignature({
  payload,
  secret,
  timestamp = Math.floor(Date.now() / 1000),
}) {
  const resolvedSecret = resolveSigningSecret(secret);

  if (!resolvedSecret) {
    return {
      signed: false,
      algorithm: 'hmac-sha256',
      header: 'X-Gods-Eye-Signature-256',
      timestamp,
      signature: null,
      digest: null,
      reason: 'webhook_signing_secret_not_configured',
    };
  }

  const bodyHash = sha256Json(payload);
  const signingInput = `${timestamp}.${bodyHash}`;
  const digest = crypto
    .createHmac('sha256', resolvedSecret)
    .update(signingInput, 'utf8')
    .digest('hex');

  return {
    signed: true,
    algorithm: 'hmac-sha256',
    header: 'X-Gods-Eye-Signature-256',
    timestamp,
    bodyHash,
    digest,
    signature: `t=${timestamp},v1=${digest}`,
  };
}

/**
 * Verify an HMAC-SHA256 webhook signature using constant-time comparison (`timingSafeEqual`).
 * Supports `sha256=<hex>`, raw 64-char `<hex>`, and `t=<timestamp>,v1=<hex>` formats.
 * Never falls back to a hardcoded secret.
 * @param {{ payload: unknown, signatureHeader: string, secret?: string }} params
 * @returns {{ valid: boolean, algorithm: 'hmac-sha256', reason?: string, signatureHex?: string }}
 */
export function verifyWebhookSignature({
  payload,
  signatureHeader,
  secret,
} = {}) {
  const resolvedSecret = resolveSigningSecret(secret);
  if (!resolvedSecret) {
    return {
      valid: false,
      algorithm: 'hmac-sha256',
      reason: 'webhook_signing_secret_not_configured',
    };
  }

  if (typeof signatureHeader !== 'string' || !signatureHeader.trim()) {
    return {
      valid: false,
      algorithm: 'hmac-sha256',
      reason: 'missing_signature_header',
    };
  }

  const trimmed = signatureHeader.trim();

  // Support timestamped format: t=<timestamp>,v1=<hex>
  const timestampMatch = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(trimmed);
  if (timestampMatch) {
    const ts = timestampMatch[1];
    const providedHex = timestampMatch[2];
    const bodyHash = sha256Json(payload);
    const expectedHex = crypto
      .createHmac('sha256', resolvedSecret)
      .update(`${ts}.${bodyHash}`, 'utf8')
      .digest('hex');

    if (timingSafeHexEqual(expectedHex, providedHex)) {
      return {
        valid: true,
        algorithm: 'hmac-sha256',
        signatureHex: expectedHex,
      };
    }
    return {
      valid: false,
      algorithm: 'hmac-sha256',
      reason: 'signature_mismatch',
    };
  }

  // Support `sha256=<hex>` or raw `<hex>`
  const providedHex = trimmed.toLowerCase().startsWith('sha256=')
    ? trimmed.slice('sha256='.length).trim()
    : trimmed;

  if (!/^[0-9a-f]{64}$/i.test(providedHex)) {
    return {
      valid: false,
      algorithm: 'hmac-sha256',
      reason: 'malformed_signature_header',
    };
  }

  const candidates = [];
  if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
    candidates.push(payload);
  } else {
    candidates.push(canonicalJson(payload));
    const standardJson = JSON.stringify(payload);
    if (standardJson !== candidates[0]) {
      candidates.push(standardJson);
    }
  }

  for (const candidate of candidates) {
    const expectedHex = crypto
      .createHmac('sha256', resolvedSecret)
      .update(candidate, typeof candidate === 'string' ? 'utf8' : undefined)
      .digest('hex');
    if (timingSafeHexEqual(expectedHex, providedHex)) {
      return {
        valid: true,
        algorithm: 'hmac-sha256',
        signatureHex: expectedHex,
      };
    }
  }

  return {
    valid: false,
    algorithm: 'hmac-sha256',
    reason: 'signature_mismatch',
  };
}

/**
 * Generate a deterministic, valid Blender `bpy` Python 3 script for a 4K/8K/1080p
 * broadcast reel export job, configuring resolution, FPS, codec, camera keyframes
 * (`location`, `rotation_euler`, `fov`/`lens`, `frame`), and output path.
 * @param {object} record
 * @returns {string}
 */
export function generateBlenderPythonScript(record) {
  if (!record || typeof record !== 'object') {
    throw createValidationError(['record must be an export record object']);
  }

  const payload =
    record.payload && typeof record.payload === 'object'
      ? record.payload
      : record;

  const jobId = String(record.id || 'r32_f07_export');
  const title = String(
    record.title || payload.title || 'Broadcast Reel Export',
  );
  const resolution = String(payload.resolution || '3840x2160');
  const [widthStr, heightStr] = resolution.split('x');
  const width = Number(widthStr) || 3840;
  const height = Number(heightStr) || 2160;
  const fps = Number(payload.fps) || 60;
  const codecKey = String(payload.codec || 'prores_422_hq');
  const codecProfile =
    BLENDER_CODEC_PROFILES[codecKey] || BLENDER_CODEC_PROFILES.prores_422_hq;
  const durationSec = Number(payload.durationSec) || 15;
  const keyframes =
    Array.isArray(payload.keyframes) && payload.keyframes.length > 0
      ? payload.keyframes
      : [
          {
            timeSec: 0,
            lat: 0,
            lon: 0,
            altitudeM: 12000,
            headingDeg: 0,
            pitchDeg: -45,
            fovDeg: 50,
          },
        ];

  const originLat = Number.isFinite(keyframes[0].lat) ? keyframes[0].lat : 0;
  const originLon = Number.isFinite(keyframes[0].lon) ? keyframes[0].lon : 0;
  const cosOriginLat = Math.cos((originLat * Math.PI) / 180);

  const normalizedKeyframes = keyframes.map((kf, idx) => {
    const timeSec = Number.isFinite(kf.timeSec) ? kf.timeSec : idx;
    const frame =
      kf.frame !== undefined && Number.isInteger(kf.frame)
        ? kf.frame
        : Math.round(timeSec * fps);

    let location;
    if (Array.isArray(kf.location) && kf.location.length === 3) {
      location = kf.location.map((v) => Number(v) || 0);
    } else {
      const lat = Number.isFinite(kf.lat) ? kf.lat : originLat;
      const lon = Number.isFinite(kf.lon) ? kf.lon : originLon;
      const alt = Number.isFinite(kf.altitudeM) ? kf.altitudeM : 1000;
      const x = (lon - originLon) * 111320 * cosOriginLat;
      const y = (lat - originLat) * 110540;
      location = [x, y, alt];
    }

    let rotationEuler;
    const rawRot = kf.rotation_euler ?? kf.rotationEuler;
    if (Array.isArray(rawRot) && rawRot.length === 3) {
      rotationEuler = rawRot.map((v) => Number(v) || 0);
    } else {
      const pitchDeg = Number.isFinite(kf.pitchDeg) ? kf.pitchDeg : -45;
      const headingDeg = Number.isFinite(kf.headingDeg) ? kf.headingDeg : 0;
      const rx = ((90 + pitchDeg) * Math.PI) / 180;
      const ry = 0;
      const rz = (-headingDeg * Math.PI) / 180;
      rotationEuler = [rx, ry, rz];
    }

    const fovDeg = Number.isFinite(kf.fovDeg)
      ? kf.fovDeg
      : Number.isFinite(kf.fov)
        ? kf.fov
        : 50;
    const lensMm = Number.isFinite(kf.lens)
      ? kf.lens
      : fovDegToLensMm(fovDeg, 36.0);

    return {
      frame,
      location,
      rotationEuler,
      fovDeg,
      lensMm,
    };
  });

  const frameStart = Math.min(
    0,
    ...normalizedKeyframes.map((item) => item.frame),
  );
  const frameEnd = Math.max(
    Math.round(durationSec * fps),
    ...normalizedKeyframes.map((item) => item.frame),
    1,
  );

  const safeSlug = sanitizeSlug(title, 'broadcast_reel');
  const safeIdPrefix = sanitizeSlug(jobId.slice(0, 12), 'export');
  const outputPath = `//exports/${safeSlug}_${safeIdPrefix}_${width}x${height}_${fps}fps${codecProfile.extension}`;

  const keyframeLines = normalizedKeyframes.map((kf) => {
    const loc = `(${formatPyFloat(kf.location[0])}, ${formatPyFloat(kf.location[1])}, ${formatPyFloat(kf.location[2])})`;
    const rot = `(${formatPyFloat(kf.rotationEuler[0])}, ${formatPyFloat(kf.rotationEuler[1])}, ${formatPyFloat(kf.rotationEuler[2])})`;
    return [
      '    {',
      `        "frame": ${kf.frame},`,
      `        "location": ${loc},`,
      `        "rotation_euler": ${rot},`,
      `        "fov": ${formatPyFloat(kf.fovDeg, 4)},`,
      `        "lens": ${formatPyFloat(kf.lensMm, 4)},`,
      '    },',
    ].join('\n');
  });

  const lines = [
    '#!/usr/bin/env python3',
    '"""',
    `Feature ${FEATURE_ID}: Blender & R09 Broadcast Reel Export Script`,
    `Export ID: ${jobId}`,
    `Resolution: ${width}x${height} @ ${fps} fps | Codec: ${codecKey}`,
    '"""',
    '',
    'import math',
    'import sys',
    'import bpy',
    '',
    `EXPORT_ID = ${JSON.stringify(jobId)}`,
    `EXPORT_TITLE = ${JSON.stringify(title)}`,
    `RESOLUTION_X = ${width}`,
    `RESOLUTION_Y = ${height}`,
    `FPS = ${fps}`,
    `FRAME_START = ${frameStart}`,
    `FRAME_END = ${frameEnd}`,
    `CODEC_PROFILE = ${JSON.stringify(codecKey)}`,
    `FFMPEG_FORMAT = ${JSON.stringify(codecProfile.format)}`,
    `FFMPEG_CODEC = ${JSON.stringify(codecProfile.codec)}`,
    `FFMPEG_CRF = ${JSON.stringify(codecProfile.crf)}`,
    `COLOR_DEPTH = ${JSON.stringify(codecProfile.colorDepth)}`,
    `OUTPUT_PATH = ${JSON.stringify(outputPath)}`,
    '',
    'CAMERA_KEYFRAMES = [',
    ...keyframeLines,
    ']',
    '',
    '',
    'def configure_broadcast_reel():',
    '    scene = bpy.context.scene',
    '    scene.render.engine = "CYCLES"',
    '    scene.render.resolution_x = RESOLUTION_X',
    '    scene.render.resolution_y = RESOLUTION_Y',
    '    scene.render.resolution_percentage = 100',
    '    scene.render.fps = FPS',
    '    scene.render.fps_base = 1.0',
    '    scene.frame_start = FRAME_START',
    '    scene.frame_end = FRAME_END - 1',
    '',
    '    scene.render.image_settings.file_format = "PNG"',
    '    scene.render.image_settings.color_mode = "RGB"',
    '    scene.render.image_settings.color_depth = "16"',
    '    scene.render.filepath = OUTPUT_PATH.rsplit(".", 1)[0] + "/frame_"',
    '',
    '    cam_data = bpy.data.cameras.new(name=f"R09_Broadcast_Cam_{EXPORT_ID[:8]}")',
    '    cam_data.lens_unit = "MILLIMETERS"',
    '    cam_data.sensor_width = 36.0',
    '    cam_obj = bpy.data.objects.new(name=cam_data.name, object_data=cam_data)',
    '    scene.collection.objects.link(cam_obj)',
    '    scene.camera = cam_obj',
    '',
    '    for kf in CAMERA_KEYFRAMES:',
    '        frame = int(kf["frame"])',
    '        cam_obj.location = kf["location"]',
    '        cam_obj.rotation_euler = kf["rotation_euler"]',
    '        cam_data.lens = float(kf["lens"])',
    '        cam_data.angle = math.radians(float(kf["fov"]))',
    '        cam_obj.keyframe_insert(data_path="location", frame=frame)',
    '        cam_obj.keyframe_insert(data_path="rotation_euler", frame=frame)',
    '        cam_data.keyframe_insert(data_path="lens", frame=frame)',
    '',
    '    return scene',
    '',
    '',
    'if __name__ == "__main__":',
    '    configure_broadcast_reel()',
    '    if "--render" in sys.argv:',
    '        bpy.ops.render.render(animation=True)',
    '',
  ];

  return lines.join('\n');
}

function buildRenderPlan({ resolution, fps, codec, durationSec, keyframes }) {
  const [widthStr, heightStr] = resolution.split('x');
  const width = Number(widthStr);
  const height = Number(heightStr);
  const totalFrames = Math.max(1, Math.round(durationSec * fps));
  const baseBitrate = BITRATE_MBPS_BY_RESOLUTION[resolution] || 180;
  const targetBitrateMbps = Number(((baseBitrate * fps) / 30).toFixed(2));
  const estimatedSizeMb = Number(
    ((targetBitrateMbps * durationSec) / 8).toFixed(2),
  );

  const segments = [];
  for (let i = 0; i < keyframes.length; i += 1) {
    const startSec = keyframes[i].timeSec;
    const endSec =
      i + 1 < keyframes.length ? keyframes[i + 1].timeSec : durationSec;
    segments.push({
      index: i,
      startSec,
      endSec,
      frameStart: Math.round(startSec * fps),
      frameEnd: Math.round(endSec * fps),
    });
  }

  return {
    engine: 'blender-r09-cycles',
    resolution,
    width,
    height,
    fps,
    codec,
    durationSec,
    totalFrames,
    keyframeCount: keyframes.length,
    targetBitrateMbps,
    estimatedSizeMb,
    segments,
    stages: [
      'ingest_keyframes',
      'camera_spline_bake',
      'blender_r09_cycles_render',
      'broadcast_color_grade',
      'mux_and_verify',
      'webhook_dispatch',
    ],
  };
}

/**
 * Create the Feature R32-F07 Blender & R09 4K Broadcast Reel Export service.
 * All entity state and webhook deliveries are persisted in SQLite with zero
 * in-memory entity maps/arrays.
 * @param {{
 *   db?: import('node:sqlite').DatabaseSync,
 *   adapter?: object,
 *   webhookSigningSecret?: string,
 *   circuitFailureThreshold?: number,
 *   circuitCooldownMs?: number,
 * }} options
 */
export function createF07Service({
  db,
  adapter,
  webhookSigningSecret,
  approvedWebhookUrl = process.env.GODS_EYE_REEL_CALLBACK,
  transport = globalThis.fetch,
  circuitFailureThreshold = CIRCUIT_FAILURE_THRESHOLD,
  circuitCooldownMs = CIRCUIT_COOLDOWN_MS,
} = {}) {
  const repo = adapter || createF07Adapter({ db });

  // Per-downstream-target sliding-window circuit breakers (default 5 failures / 30000ms).
  // Ephemeral fault-isolation state only; zero entity state is stored in memory.
  const targetBreakers = new Map();

  function getCircuitBreakerForTarget(targetKey) {
    let breaker = targetBreakers.get(targetKey);
    if (!breaker) {
      breaker = createCircuitBreaker({
        failureThreshold: circuitFailureThreshold,
        cooldownMs: circuitCooldownMs,
      });
      targetBreakers.set(targetKey, breaker);
    }
    return breaker;
  }

  return {
    /**
     * Plan and persist a durable 4K broadcast reel export job with Idempotency-Key
     * deduplication, HMAC-SHA256 webhook signing, exponential-jitter retry scheduling,
     * per-target circuit-breaker isolation, and [SES-2] deterministic fallback.
     * @param {{ tenantId: string, actorId?: string, input: object, idempotencyKey?: string, simulateFailure?: boolean }} params
     */
    async create({
      tenantId,
      actorId = 'system',
      input,
      idempotencyKey,
      simulateFailure = false,
    }) {
      const startedAt = performance.now();

      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          repo.recordUsage({
            tenantId,
            actorId,
            action: 'create_idempotent_replay',
            units: 0,
            latencyMs: performance.now() - startedAt,
            fallbackUsed: Boolean(cached.fallbackUsed),
          });
          return { ...cached, idempotentReplay: true };
        }
      }

      const validation = validateCreateF07Input(input);
      if (!validation.ok) {
        throw createValidationError(validation.errors);
      }

      const spec = validation.value;
      const targetKey = resolveTargetKey(spec.webhookUrl);
      const breaker = getCircuitBreakerForTarget(targetKey);
      const planSeed = sha256Json({
        tenantId,
        title: spec.title,
        resolution: spec.resolution,
        fps: spec.fps,
        keyframes: spec.keyframes,
        webhookUrl: spec.webhookUrl,
      });

      const retrySchedule = computeRetryBackoffSchedule({
        baseDelayMs: spec.retryPolicy.baseDelayMs,
        maxRetries: spec.retryPolicy.maxRetries,
        seed: planSeed,
      });

      const renderPlan = buildRenderPlan(spec);

      const execution = await breaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error(
              `Downstream broadcast export target unavailable: ${targetKey}`,
            );
          }

          const webhookEnvelope = spec.webhookUrl
            ? {
                eventType: EVENT_TYPE,
                featureId: FEATURE_ID,
                tenantId,
                targetUrl: spec.webhookUrl,
                title: spec.title,
                resolution: spec.resolution,
                fps: spec.fps,
                totalFrames: renderPlan.totalFrames,
                planHash: planSeed,
              }
            : null;

          const webhookSignature = webhookEnvelope
            ? computeWebhookSignature({
                payload: webhookEnvelope,
                secret: webhookSigningSecret,
              })
            : null;

          return {
            status: spec.status === 'degraded' ? 'queued' : spec.status,
            payload: {
              featureId: FEATURE_ID,
              routeSlug: ROUTE_SLUG,
              resolution: spec.resolution,
              fps: spec.fps,
              codec: spec.codec,
              durationSec: spec.durationSec,
              keyframes: spec.keyframes,
              renderPlan,
              webhookUrl: spec.webhookUrl,
              targetKey,
              retryPolicy: spec.retryPolicy,
              retrySchedule,
              webhookDispatch: webhookEnvelope
                ? {
                    dispatched: false,
                    targetUrl: spec.webhookUrl,
                    envelope: webhookEnvelope,
                    signature: webhookSignature,
                  }
                : {
                    dispatched: false,
                    targetUrl: null,
                    signature: null,
                  },
              fallback: null,
              metadata: spec.metadata,
            },
          };
        },
        async ({ reason }) => {
          const fallbackPayload = {
            featureId: FEATURE_ID,
            routeSlug: ROUTE_SLUG,
            resolution: spec.resolution,
            fps: spec.fps,
            codec: spec.codec,
            durationSec: spec.durationSec,
            keyframes: spec.keyframes,
            renderPlan: {
              ...renderPlan,
              engine: 'blender-r09-proxy-fallback',
            },
            webhookUrl: spec.webhookUrl,
            targetKey,
            retryPolicy: spec.retryPolicy,
            retrySchedule,
            webhookDispatch: {
              dispatched: false,
              deferred: Boolean(spec.webhookUrl),
              targetUrl: spec.webhookUrl,
              reason,
              signature: spec.webhookUrl
                ? computeWebhookSignature({
                    payload: {
                      eventType: EVENT_TYPE,
                      tenantId,
                      planHash: planSeed,
                      mode: '[SES-2]',
                    },
                    secret: webhookSigningSecret,
                  })
                : null,
            },
            fallback: {
              tag: '[SES-2]',
              deterministic: true,
              reason,
              targetKey,
              nextRetryDelayMs: retrySchedule[0]?.delayMs ?? 0,
            },
            metadata: spec.metadata,
          };

          return {
            status: 'degraded',
            payload: fallbackPayload,
          };
        },
      );

      const { record, audit } = repo.create({
        tenantId,
        title: spec.title,
        status: execution.data.status,
        payload: {
          ...execution.data.payload,
          circuitState: execution.circuitState,
        },
        actorId,
      });

      const response = {
        record,
        audit,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
        targetKey,
        idempotentReplay: false,
      };

      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: execution.fallbackUsed,
      });

      return response;
    },

    /**
     * List persisted 4K broadcast reel export jobs scoped to a tenant.
     * @param {{ tenantId: string, status?: string, limit?: number, offset?: number }} params
     */
    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const startedAt = performance.now();
      const result = repo.list({ tenantId, status, limit, offset });
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'list',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });
      return result;
    },

    /**
     * Fetch a single persisted 4K broadcast reel export job by ID and tenant.
     * @param {{ tenantId: string, id: string }} params
     */
    getById({ tenantId, id }) {
      const startedAt = performance.now();
      const record = repo.getById({ tenantId, id });
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'get',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });
      return record;
    },

    /**
     * Update a persisted 4K broadcast reel export job with optimistic version locking.
     * @param {{ tenantId: string, actorId?: string, id: string, expectedVersion?: number, input: object }} params
     */
    update({ tenantId, actorId = 'system', id, expectedVersion, input }) {
      const startedAt = performance.now();
      const validation = validateUpdateF07Input(input);
      if (!validation.ok) {
        throw createValidationError(validation.errors);
      }

      const existing = repo.getById({ tenantId, id });
      if (!existing) {
        throw createNotFoundError(id);
      }

      const patch = validation.value;
      const prevPayload = existing.payload || {};

      const nextResolution =
        patch.resolution ?? prevPayload.resolution ?? '3840x2160';
      const nextFps = patch.fps ?? prevPayload.fps ?? 60;
      const nextCodec = patch.codec ?? prevPayload.codec ?? 'prores_422_hq';
      const nextKeyframes = patch.keyframes ?? prevPayload.keyframes ?? [];
      const lastKfTime =
        nextKeyframes.length > 0
          ? nextKeyframes[nextKeyframes.length - 1].timeSec
          : 0;
      const nextDurationSec =
        patch.durationSec ??
        Math.max(prevPayload.durationSec ?? 15, lastKfTime);

      if (nextDurationSec < lastKfTime) {
        throw createValidationError([
          'durationSec must be >= last keyframe timeSec',
        ]);
      }

      const nextWebhookUrl =
        patch.webhookUrl !== undefined
          ? patch.webhookUrl
          : (prevPayload.webhookUrl ?? null);
      const nextRetryPolicy = patch.retryPolicy ??
        prevPayload.retryPolicy ?? {
          baseDelayMs: 250,
          maxRetries: 4,
        };
      const nextTargetKey = resolveTargetKey(nextWebhookUrl);
      const nextTitle =
        patch.title !== undefined ? patch.title : existing.title;
      const nextStatus =
        patch.status !== undefined ? patch.status : existing.status;

      const planSeed = sha256Json({
        tenantId,
        id,
        title: nextTitle,
        resolution: nextResolution,
        fps: nextFps,
        keyframes: nextKeyframes,
        webhookUrl: nextWebhookUrl,
      });

      const nextRetrySchedule = computeRetryBackoffSchedule({
        baseDelayMs: nextRetryPolicy.baseDelayMs,
        maxRetries: nextRetryPolicy.maxRetries,
        seed: planSeed,
      });

      const nextRenderPlan = buildRenderPlan({
        resolution: nextResolution,
        fps: nextFps,
        codec: nextCodec,
        durationSec: nextDurationSec,
        keyframes: nextKeyframes,
      });

      const nextPayload = {
        ...prevPayload,
        resolution: nextResolution,
        fps: nextFps,
        codec: nextCodec,
        durationSec: nextDurationSec,
        keyframes: nextKeyframes,
        renderPlan: nextRenderPlan,
        webhookUrl: nextWebhookUrl,
        targetKey: nextTargetKey,
        retryPolicy: nextRetryPolicy,
        retrySchedule: nextRetrySchedule,
        metadata:
          patch.metadata !== undefined
            ? { ...(prevPayload.metadata || {}), ...patch.metadata }
            : prevPayload.metadata || {},
      };

      const { record, audit } = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: nextTitle,
        status: nextStatus,
        payload: nextPayload,
        actorId,
      });

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });

      return { record, audit };
    },

    /**
     * Delete a persisted 4K broadcast reel export job and its audit entries.
     * @param {{ tenantId: string, actorId?: string, id: string }} params
     */
    delete({ tenantId, actorId = 'system', id, expectedVersion }) {
      const startedAt = performance.now();
      const result = repo.delete({ tenantId, id, actorId, expectedVersion });
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });
      return result;
    },

    /**
     * Generate a deterministic Blender `bpy` Python script for a persisted export job.
     * @param {{ tenantId: string, id: string }} params
     * @returns {{ featureId: string, id: string, filename: string, contentType: 'text/x-python', script: string, sha256: string }}
     */
    generateScript({ tenantId, id }) {
      const startedAt = performance.now();
      const record = repo.getById({ tenantId, id });
      if (!record) {
        throw createNotFoundError(id);
      }

      const script = generateBlenderPythonScript(record);
      const sha256 = crypto
        .createHash('sha256')
        .update(script, 'utf8')
        .digest('hex');
      const safeSlug = sanitizeSlug(record.title, 'broadcast_reel');
      const safeId = sanitizeSlug(record.id.slice(0, 8), 'export');
      const filename = `r32_f07_${safeSlug}_${safeId}.py`;

      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'generate_script',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });

      return {
        featureId: FEATURE_ID,
        id: record.id,
        filename,
        contentType: 'text/x-python',
        script,
        sha256,
      };
    },

    /**
     * Durably dispatch a CloudEvents 1.0 HMAC-SHA256 signed webhook for an export job
     * with SQLite idempotency-key deduplication, per-target circuit breaker isolation,
     * and exponential-jitter retry scheduling.
     * @param {{
     *   tenantId: string,
     *   actorId?: string,
     *   id: string,
     *   idempotencyKey?: string,
     *   targetUrl?: string,
     *   simulateTargetFailure?: boolean,
     * }} params
     */
    async dispatchWebhook({
      tenantId,
      actorId = 'system',
      id,
      idempotencyKey,
      targetUrl,
      signal,
      simulateTargetFailure = false,
    }) {
      const startedAt = performance.now();
      const record = repo.getById({ tenantId, id });
      if (!record) {
        throw createNotFoundError(id);
      }

      const validation = validateDispatchWebhookInput({
        targetUrl: targetUrl ?? record.payload?.webhookUrl,
        idempotencyKey,
        simulateTargetFailure,
      });
      if (!validation.ok) {
        throw createValidationError(validation.errors);
      }

      const resolvedTargetUrl = validation.value.targetUrl;
      if (
        !approvedWebhookUrl ||
        resolvedTargetUrl !== approvedWebhookUrl ||
        new URL(resolvedTargetUrl).protocol !== 'https:' ||
        !resolveSigningSecret(webhookSigningSecret)
      )
        throw createValidationError([
          'Webhook target or signing key unavailable',
        ]);
      const resolvedIdempotencyKey =
        validation.value.idempotencyKey || crypto.randomUUID();
      const targetKey = resolveTargetKey(resolvedTargetUrl);
      const retryPolicy = record.payload?.retryPolicy || {
        baseDelayMs: 250,
        maxRetries: 4,
      };
      const retrySchedule = computeRetryBackoffSchedule({
        baseDelayMs: retryPolicy.baseDelayMs,
        maxRetries: retryPolicy.maxRetries,
        seed: sha256Json({
          tenantId,
          exportId: record.id,
          idempotencyKey: resolvedIdempotencyKey,
        }),
      });

      // Strictly enforce idempotency-key deduplication via SQLite deliveries table.
      const existingDelivery = repo.getDeliveryByIdempotencyKey({
        tenantId,
        idempotencyKey: resolvedIdempotencyKey,
      });
      if (existingDelivery) {
        if (
          existingDelivery.exportId !== record.id ||
          existingDelivery.targetUrl !== resolvedTargetUrl
        )
          throw createValidationError(['Delivery key is already in use']);
        const existingBreaker = getCircuitBreakerForTarget(
          resolveTargetKey(existingDelivery.targetUrl),
        );
        repo.recordUsage({
          tenantId,
          actorId,
          action: 'dispatch_webhook_idempotent_replay',
          units: 0,
          latencyMs: performance.now() - startedAt,
          fallbackUsed: existingDelivery.status !== 'delivered',
        });
        return {
          delivery: existingDelivery,
          envelope: existingDelivery.payload,
          signatureHeader: existingDelivery.signatureHex
            ? `sha256=${existingDelivery.signatureHex}`
            : null,
          signatureHex: existingDelivery.signatureHex,
          signed: Boolean(existingDelivery.signatureHex),
          targetKey: resolveTargetKey(existingDelivery.targetUrl),
          circuitState: existingBreaker.getState(),
          retrySchedule,
          idempotentReplay: true,
          fallbackUsed: existingDelivery.status !== 'delivered',
          fallback:
            existingDelivery.status !== 'delivered'
              ? {
                  tag: '[SES-2]',
                  deterministic: true,
                  reason: existingDelivery.lastError || existingDelivery.status,
                  targetKey: resolveTargetKey(existingDelivery.targetUrl),
                  nextRetryAt: existingDelivery.nextRetryAt,
                }
              : null,
        };
      }

      const envelope = buildCloudEvent({
        type: EVENT_TYPE,
        source: ROUTE_SLUG,
        subject: `${record.id}:webhook_dispatch`,
        tenantId,
        data: {
          featureId: FEATURE_ID,
          exportId: record.id,
          title: record.title,
          status: record.status,
          resolution: record.payload?.resolution ?? '3840x2160',
          fps: record.payload?.fps ?? 60,
          codec: record.payload?.codec ?? 'prores_422_hq',
          durationSec: record.payload?.durationSec ?? 15,
          totalFrames: record.payload?.renderPlan?.totalFrames ?? null,
          targetUrl: resolvedTargetUrl,
          idempotencyKey: resolvedIdempotencyKey,
          checksum: record.checksum,
          artifact: record.payload?.artifact ?? null,
        },
      });

      const resolvedSecret = resolveSigningSecret(webhookSigningSecret);
      const signatureHex = resolvedSecret
        ? crypto
            .createHmac('sha256', resolvedSecret)
            .update(canonicalJson(envelope), 'utf8')
            .digest('hex')
        : null;
      const signatureHeader = signatureHex ? `sha256=${signatureHex}` : null;

      const initialDelivery = repo.recordDelivery({
        tenantId,
        exportId: record.id,
        targetUrl: resolvedTargetUrl,
        idempotencyKey: resolvedIdempotencyKey,
        eventId: envelope.id,
        signatureHex,
        status: 'pending',
        attemptCount: 1,
        nextRetryAt: null,
        lastError: null,
        payload: envelope,
      });

      const breaker = getCircuitBreakerForTarget(targetKey);

      let attempts = 0;
      const execution = await breaker.execute(
        async () => {
          for (const wait of [
            0,
            ...retrySchedule.map((step) => Math.min(30000, step.delayMs)),
          ]) {
            signal?.throwIfAborted();
            if (wait) {
              repo.updateDeliveryStatus({
                tenantId,
                id: initialDelivery.id,
                status: 'retrying',
                attemptCount: attempts,
                nextRetryAt: new Date(Date.now() + wait).toISOString(),
                lastError: 'DELIVERY_FAILED',
              });
              await delay(wait, undefined, { signal });
            }
            attempts++;
            try {
              if (validation.value.simulateTargetFailure)
                throw Error('Target unavailable');
              const response = await transport(resolvedTargetUrl, {
                method: 'POST',
                body: canonicalJson(envelope),
                redirect: 'error',
                signal: AbortSignal.any([
                  AbortSignal.timeout(8000),
                  ...(signal ? [signal] : []),
                ]),
                headers: {
                  'Content-Type': 'application/cloudevents+json',
                  'Idempotency-Key': resolvedIdempotencyKey,
                  'X-Gods-Eye-Signature': signatureHeader,
                },
              });
              await response.body?.cancel();
              if (response.ok) {
                const delivery = repo.updateDeliveryStatus({
                  tenantId,
                  id: initialDelivery.id,
                  status: 'delivered',
                  attemptCount: attempts,
                  nextRetryAt: null,
                  lastError: null,
                });
                return {
                  delivery,
                  reason: null,
                  nextRetryAt: null,
                  nextDelayMs: 0,
                };
              }
              if (
                response.status < 500 &&
                ![408, 429].includes(response.status)
              )
                break;
            } catch {
              signal?.throwIfAborted();
            }
          }
          throw Error('Delivery failed');
        },
        async () => {
          signal?.throwIfAborted();
          const delivery = repo.updateDeliveryStatus({
            tenantId,
            id: initialDelivery.id,
            status: 'failed',
            attemptCount: attempts,
            nextRetryAt: null,
            lastError: 'DELIVERY_FAILED',
          });
          return {
            delivery,
            reason: 'DELIVERY_FAILED',
            nextRetryAt: null,
            nextDelayMs: 0,
          };
        },
      );

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'dispatch_webhook',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: execution.fallbackUsed,
      });

      return {
        delivery: execution.data.delivery,
        envelope,
        signatureHeader,
        signatureHex,
        signed: Boolean(signatureHex),
        targetKey,
        circuitState: execution.circuitState,
        retrySchedule,
        idempotentReplay: false,
        fallbackUsed: execution.fallbackUsed,
        fallback: execution.fallbackUsed
          ? {
              tag: '[SES-2]',
              deterministic: true,
              reason: execution.data.reason,
              targetKey,
              nextRetryAt: execution.data.nextRetryAt,
              nextRetryDelayMs: execution.data.nextDelayMs,
            }
          : null,
      };
    },

    /**
     * List durable webhook deliveries for a tenant (optionally scoped to an export job ID).
     * @param {{ tenantId: string, id?: string | null }} params
     */
    listDeliveries({ tenantId, id = null }) {
      const startedAt = performance.now();
      const items = repo.listDeliveries({ tenantId, exportId: id });
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'list_deliveries',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });
      return {
        featureId: FEATURE_ID,
        tableName: WEBHOOK_DELIVERIES_TABLE,
        exportId: id ?? null,
        items,
        total: items.length,
      };
    },

    /**
     * Verify an inbound webhook signature using constant-time HMAC-SHA256 comparison.
     * @param {{ payload: unknown, signatureHeader: string, secret?: string }} params
     */
    verifyWebhook({ payload, signatureHeader, secret }) {
      return verifyWebhookSignature({
        payload,
        signatureHeader,
        secret: secret ?? webhookSigningSecret,
      });
    },

    /**
     * Generate deterministic Server-Sent Events (SSE) progress frames for an export job.
     * @param {{ tenantId: string, id: string }} params
     * @returns {Array<{ event: string, data: object }>}
     */
    streamProgress({ tenantId, id }) {
      const startedAt = performance.now();
      const record = repo.getById({ tenantId, id });
      if (!record) {
        throw createNotFoundError(id);
      }

      const payload = record.payload || {};
      const plan = payload.renderPlan || {};
      const totalFrames = Number(plan.totalFrames || 1);
      const isDegraded = record.status === 'degraded';

      const frames = record.status === 'completed' ? totalFrames : 0;
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'stream_progress',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: isDegraded,
      });
      return [
        {
          event: 'status',
          data: {
            id,
            status: record.status,
            renderedFrames: frames,
            totalFrames,
          },
        },
      ];
    },

    /**
     * Return live tenant-scoped usage telemetry and per-target circuit-breaker states.
     * @param {{ tenantId: string }} params
     */
    getTelemetry({ tenantId }) {
      const usage = repo.getUsageSummary({ tenantId });
      const listing = repo.list({ tenantId, limit: 1, offset: 0 });
      const circuitBreakers = {};
      for (const [targetKey, breaker] of targetBreakers.entries()) {
        circuitBreakers[targetKey] = {
          state: breaker.getState(),
          failureThreshold: circuitFailureThreshold,
          cooldownMs: circuitCooldownMs,
        };
      }

      return {
        featureId: FEATURE_ID,
        routeSlug: ROUTE_SLUG,
        eventType: EVENT_TYPE,
        tableName: TABLE_NAME,
        webhookDeliveriesTable: WEBHOOK_DELIVERIES_TABLE,
        tenantId,
        totalJobs: listing.total,
        usage,
        circuitBreakers,
      };
    },
  };
}
