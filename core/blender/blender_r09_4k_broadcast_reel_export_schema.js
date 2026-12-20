/**
 * Feature R32-F07: Blender & R09 4K Broadcast Reel Export — Validation Schema & Constants.
 * @module core/blender/blender_r09_4k_broadcast_reel_export_schema
 */

export const FEATURE_ID = 'R32-F07';
export const ROUTE_SLUG =
  '/api/v2/gods_eye/blender-r09-4k-broadcast-reel-export';
export const EVENT_TYPE =
  'com.aether.r32.blender_r09_4k_broadcast_reel_export.v1';
export const TABLE_NAME = 'gods_eye_core_f07_state_f07';
export const WEBHOOK_DELIVERIES_TABLE = 'gods_eye_f07_webhook_deliveries';

export const ALLOWED_RESOLUTIONS = Object.freeze([
  '3840x2160',
  '1920x1080',
  '7680x4320',
]);

export const ALLOWED_FPS = Object.freeze([24, 30, 60]);

export const ALLOWED_CODECS = Object.freeze([
  'prores_422_hq',
  'h265_10bit',
  'h264_broadcast',
  'dnxhd_hqx',
]);

export const ALLOWED_STATUSES = Object.freeze([
  'queued',
  'rendering',
  'completed',
  'degraded',
  'failed',
  'cancelled',
  'active',
]);

export const ALLOWED_DELIVERY_STATUSES = Object.freeze([
  'pending',
  'delivered',
  'retrying',
  'failed',
  'circuit_open',
  'degraded',
]);

const DEFAULT_KEYFRAMES = Object.freeze([
  Object.freeze({
    timeSec: 0,
    lat: 0,
    lon: 0,
    altitudeM: 12000,
    headingDeg: 0,
    pitchDeg: -45,
  }),
  Object.freeze({
    timeSec: 15,
    lat: 0,
    lon: 0.05,
    altitudeM: 8000,
    headingDeg: 35,
    pitchDeg: -35,
  }),
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteVec3(value) {
  return (
    Array.isArray(value) &&
    value.length === 3 &&
    value.every((n) => typeof n === 'number' && Number.isFinite(n))
  );
}

function validateWebhookUrl(rawUrl, errors, { required = false } = {}) {
  if (rawUrl === undefined || rawUrl === null || rawUrl === '') {
    if (required) {
      errors.push('targetUrl is required and must be a valid http(s) URL');
    }
    return null;
  }
  if (typeof rawUrl !== 'string') {
    errors.push(
      required ? 'targetUrl must be a string' : 'webhookUrl must be a string',
    );
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    if (required) {
      errors.push('targetUrl is required and must be a valid http(s) URL');
    }
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      errors.push(
        required
          ? 'targetUrl must use http or https protocol'
          : 'webhookUrl must use http or https protocol',
      );
      return null;
    }
    return parsed.toString();
  } catch {
    errors.push(
      required
        ? 'targetUrl must be a valid URL'
        : 'webhookUrl must be a valid URL',
    );
    return null;
  }
}

function validateKeyframes(keyframes, errors) {
  if (!Array.isArray(keyframes) || keyframes.length === 0) {
    errors.push('keyframes must be a non-empty array');
    return [];
  }
  if (keyframes.length > 500) {
    errors.push('keyframes cannot exceed 500 entries');
    return [];
  }

  const normalized = [];
  let prevTimeSec = -Infinity;
  let orderErrorReported = false;

  for (let i = 0; i < keyframes.length; i += 1) {
    const kf = keyframes[i];
    if (!isPlainObject(kf)) {
      errors.push(`keyframes[${i}] must be an object`);
      continue;
    }
    const timeSec = kf.timeSec;
    if (
      typeof timeSec !== 'number' ||
      !Number.isFinite(timeSec) ||
      timeSec < 0
    ) {
      errors.push(`keyframes[${i}].timeSec must be a finite number >= 0`);
      continue;
    }
    if (timeSec <= prevTimeSec && !orderErrorReported) {
      errors.push('keyframes must be sorted ascending by timeSec');
      orderErrorReported = true;
    }
    prevTimeSec = timeSec;

    const entry = { timeSec };

    if (kf.lat !== undefined) {
      if (
        typeof kf.lat !== 'number' ||
        !Number.isFinite(kf.lat) ||
        kf.lat < -90 ||
        kf.lat > 90
      ) {
        errors.push(`keyframes[${i}].lat must be a finite number in [-90, 90]`);
      } else {
        entry.lat = kf.lat;
      }
    }

    if (kf.lon !== undefined) {
      if (
        typeof kf.lon !== 'number' ||
        !Number.isFinite(kf.lon) ||
        kf.lon < -180 ||
        kf.lon > 180
      ) {
        errors.push(
          `keyframes[${i}].lon must be a finite number in [-180, 180]`,
        );
      } else {
        entry.lon = kf.lon;
      }
    }

    if (kf.altitudeM !== undefined) {
      if (
        typeof kf.altitudeM !== 'number' ||
        !Number.isFinite(kf.altitudeM) ||
        kf.altitudeM < 0
      ) {
        errors.push(`keyframes[${i}].altitudeM must be a finite number >= 0`);
      } else {
        entry.altitudeM = kf.altitudeM;
      }
    }

    if (kf.headingDeg !== undefined) {
      if (
        typeof kf.headingDeg !== 'number' ||
        !Number.isFinite(kf.headingDeg)
      ) {
        errors.push(`keyframes[${i}].headingDeg must be a finite number`);
      } else {
        entry.headingDeg = kf.headingDeg;
      }
    }

    if (kf.pitchDeg !== undefined) {
      if (typeof kf.pitchDeg !== 'number' || !Number.isFinite(kf.pitchDeg)) {
        errors.push(`keyframes[${i}].pitchDeg must be a finite number`);
      } else {
        entry.pitchDeg = kf.pitchDeg;
      }
    }

    if (kf.fovDeg !== undefined) {
      if (
        typeof kf.fovDeg !== 'number' ||
        !Number.isFinite(kf.fovDeg) ||
        kf.fovDeg <= 0 ||
        kf.fovDeg >= 180
      ) {
        errors.push(`keyframes[${i}].fovDeg must be in (0, 180)`);
      } else {
        entry.fovDeg = kf.fovDeg;
      }
    }

    if (kf.fov !== undefined) {
      if (
        typeof kf.fov !== 'number' ||
        !Number.isFinite(kf.fov) ||
        kf.fov <= 0 ||
        kf.fov >= 180
      ) {
        errors.push(`keyframes[${i}].fov must be in (0, 180)`);
      } else {
        entry.fov = kf.fov;
      }
    }

    if (kf.lens !== undefined) {
      if (
        typeof kf.lens !== 'number' ||
        !Number.isFinite(kf.lens) ||
        kf.lens <= 0
      ) {
        errors.push(`keyframes[${i}].lens must be a finite number > 0`);
      } else {
        entry.lens = kf.lens;
      }
    }

    if (kf.frame !== undefined) {
      if (
        typeof kf.frame !== 'number' ||
        !Number.isInteger(kf.frame) ||
        kf.frame < 0
      ) {
        errors.push(`keyframes[${i}].frame must be an integer >= 0`);
      } else {
        entry.frame = kf.frame;
      }
    }

    if (kf.location !== undefined) {
      if (!isFiniteVec3(kf.location)) {
        errors.push(`keyframes[${i}].location must be a 3-number tuple`);
      } else {
        entry.location = [...kf.location];
      }
    }

    const rawRotation = kf.rotation_euler ?? kf.rotationEuler;
    if (rawRotation !== undefined) {
      if (!isFiniteVec3(rawRotation)) {
        errors.push(`keyframes[${i}].rotation_euler must be a 3-number tuple`);
      } else {
        entry.rotation_euler = [...rawRotation];
      }
    }

    if (kf.label !== undefined) {
      if (typeof kf.label !== 'string' || kf.label.length > 120) {
        errors.push(`keyframes[${i}].label must be a string <= 120 chars`);
      } else {
        entry.label = kf.label.trim();
      }
    }

    normalized.push(entry);
  }

  return normalized;
}

function validateRetryPolicy(input, errors, { allowUndefined = false } = {}) {
  const rawPolicy = input.retryPolicy;
  const hasTopLevelBase = input.baseDelayMs !== undefined;
  const hasTopLevelMax = input.maxRetries !== undefined;

  if (rawPolicy === undefined && !hasTopLevelBase && !hasTopLevelMax) {
    if (allowUndefined) return undefined;
    return { baseDelayMs: 250, maxRetries: 4 };
  }

  if (rawPolicy !== undefined && !isPlainObject(rawPolicy)) {
    errors.push('retryPolicy must be an object');
    return undefined;
  }

  const rawBase =
    rawPolicy?.baseDelayMs !== undefined
      ? rawPolicy.baseDelayMs
      : input.baseDelayMs;
  const rawMax =
    rawPolicy?.maxRetries !== undefined
      ? rawPolicy.maxRetries
      : input.maxRetries;

  let baseDelayMs = 250;
  if (rawBase !== undefined) {
    if (
      typeof rawBase !== 'number' ||
      !Number.isInteger(rawBase) ||
      rawBase < 50 ||
      rawBase > 60_000
    ) {
      errors.push('baseDelayMs must be an integer between 50 and 60000');
    } else {
      baseDelayMs = rawBase;
    }
  }

  let maxRetries = 4;
  if (rawMax !== undefined) {
    if (
      typeof rawMax !== 'number' ||
      !Number.isInteger(rawMax) ||
      rawMax < 0 ||
      rawMax > 10
    ) {
      errors.push('maxRetries must be an integer between 0 and 10');
    } else {
      maxRetries = rawMax;
    }
  }

  return { baseDelayMs, maxRetries };
}

/**
 * Validate creation input for a 4K broadcast reel export job (Feature R32-F07).
 * @param {unknown} input
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
export function validateCreateF07Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];

  let title = '';
  if (typeof input.title !== 'string' || !input.title.trim()) {
    errors.push('title is required and must be a non-empty string');
  } else if (input.title.trim().length > 200) {
    errors.push('title must be at most 200 characters');
  } else {
    title = input.title.trim();
  }

  const resolution =
    input.resolution === undefined ? '3840x2160' : input.resolution;
  if (!ALLOWED_RESOLUTIONS.includes(resolution)) {
    errors.push(`resolution must be one of: ${ALLOWED_RESOLUTIONS.join(', ')}`);
  }

  const fps = input.fps === undefined ? 60 : input.fps;
  if (!ALLOWED_FPS.includes(fps)) {
    errors.push(`fps must be one of: ${ALLOWED_FPS.join(', ')}`);
  }

  const codec = input.codec === undefined ? 'prores_422_hq' : input.codec;
  if (!ALLOWED_CODECS.includes(codec)) {
    errors.push(`codec must be one of: ${ALLOWED_CODECS.join(', ')}`);
  }

  const status = input.status === undefined ? 'queued' : input.status;
  if (!ALLOWED_STATUSES.includes(status)) {
    errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
  }

  const keyframes =
    input.keyframes === undefined
      ? DEFAULT_KEYFRAMES.map((kf) => ({ ...kf }))
      : validateKeyframes(input.keyframes, errors);

  const lastKfTime =
    keyframes.length > 0 ? keyframes[keyframes.length - 1].timeSec : 0;

  let durationSec;
  if (input.durationSec === undefined) {
    durationSec = Math.max(lastKfTime, 15);
  } else if (
    typeof input.durationSec !== 'number' ||
    !Number.isFinite(input.durationSec) ||
    input.durationSec <= 0 ||
    input.durationSec > 3600
  ) {
    errors.push('durationSec must be a finite number in (0, 3600]');
  } else if (input.durationSec < lastKfTime) {
    errors.push('durationSec must be >= last keyframe timeSec');
  } else {
    durationSec = input.durationSec;
  }

  const webhookUrl = validateWebhookUrl(input.webhookUrl, errors);
  const retryPolicy = validateRetryPolicy(input, errors, {
    allowUndefined: false,
  });

  let metadata = {};
  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      metadata = { ...input.metadata };
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title,
      resolution,
      fps,
      codec,
      status,
      durationSec,
      keyframes,
      webhookUrl,
      retryPolicy,
      metadata,
    },
  };
}

/**
 * Validate partial update input for a 4K broadcast reel export job (Feature R32-F07).
 * @param {unknown} input
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
export function validateUpdateF07Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  const value = {};

  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || !input.title.trim()) {
      errors.push('title must be a non-empty string');
    } else if (input.title.trim().length > 200) {
      errors.push('title must be at most 200 characters');
    } else {
      value.title = input.title.trim();
    }
  }

  if (input.status !== undefined) {
    if (!ALLOWED_STATUSES.includes(input.status)) {
      errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
    } else {
      value.status = input.status;
    }
  }

  if (input.resolution !== undefined) {
    if (!ALLOWED_RESOLUTIONS.includes(input.resolution)) {
      errors.push(
        `resolution must be one of: ${ALLOWED_RESOLUTIONS.join(', ')}`,
      );
    } else {
      value.resolution = input.resolution;
    }
  }

  if (input.fps !== undefined) {
    if (!ALLOWED_FPS.includes(input.fps)) {
      errors.push(`fps must be one of: ${ALLOWED_FPS.join(', ')}`);
    } else {
      value.fps = input.fps;
    }
  }

  if (input.codec !== undefined) {
    if (!ALLOWED_CODECS.includes(input.codec)) {
      errors.push(`codec must be one of: ${ALLOWED_CODECS.join(', ')}`);
    } else {
      value.codec = input.codec;
    }
  }

  if (input.keyframes !== undefined) {
    value.keyframes = validateKeyframes(input.keyframes, errors);
  }

  if (input.durationSec !== undefined) {
    if (
      typeof input.durationSec !== 'number' ||
      !Number.isFinite(input.durationSec) ||
      input.durationSec <= 0 ||
      input.durationSec > 3600
    ) {
      errors.push('durationSec must be a finite number in (0, 3600]');
    } else {
      value.durationSec = input.durationSec;
    }
  }

  if (
    value.durationSec !== undefined &&
    Array.isArray(value.keyframes) &&
    value.keyframes.length > 0
  ) {
    const lastKfTime = value.keyframes[value.keyframes.length - 1].timeSec;
    if (value.durationSec < lastKfTime) {
      errors.push('durationSec must be >= last keyframe timeSec');
    }
  }

  if (input.webhookUrl !== undefined) {
    value.webhookUrl = validateWebhookUrl(input.webhookUrl, errors);
  }

  const retryPolicy = validateRetryPolicy(input, errors, {
    allowUndefined: true,
  });
  if (retryPolicy !== undefined) {
    value.retryPolicy = retryPolicy;
  }

  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      value.metadata = { ...input.metadata };
    }
  }

  if (Object.keys(value).length === 0 && errors.length === 0) {
    errors.push('at least one updatable field is required');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value };
}

/**
 * Validate webhook dispatch parameters for Feature R32-F07.
 * @param {unknown} input
 * @returns {{ ok: true, value: { targetUrl: string, idempotencyKey: string | null, simulateTargetFailure: boolean } } | { ok: false, errors: string[] }}
 */
export function validateDispatchWebhookInput(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  const targetUrl = validateWebhookUrl(input.targetUrl, errors, {
    required: true,
  });

  let idempotencyKey = null;
  if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
    if (
      typeof input.idempotencyKey !== 'string' ||
      !input.idempotencyKey.trim()
    ) {
      errors.push('idempotencyKey must be a non-empty string');
    } else if (input.idempotencyKey.trim().length > 255) {
      errors.push('idempotencyKey must be at most 255 characters');
    } else {
      idempotencyKey = input.idempotencyKey.trim();
    }
  }

  const simulateTargetFailure = Boolean(input.simulateTargetFailure);

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      targetUrl,
      idempotencyKey,
      simulateTargetFailure,
    },
  };
}
