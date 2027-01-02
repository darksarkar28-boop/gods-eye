/**
 * Schema and input validators for Feature R32-F02:
 * 4D Temporal Incident Playback Scrubber.
 * @module core/4d/4d_temporal_incident_playback_scrubber_schema
 */

/** @type {string} */
export const F02_FEATURE_ID = 'R32-F02';

/** @type {string} */
export const F02_ROUTE_SLUG =
  '/api/v2/gods_eye/4d-temporal-incident-playback-scrubber';

/** @type {string} */
export const F02_EVENT_TYPE =
  'com.aether.r32.4d_temporal_incident_playback_scrubber.v1';

/** @type {string} */
export const F02_TABLE_NAME = 'gods_eye_core_f02_state_f02';

/** @type {readonly string[]} */
export const F02_ALLOWED_STATUSES = Object.freeze([
  'active',
  'paused',
  'scrubbing',
  'completed',
  'archived',
]);

const MIN_PLAYBACK_RATE = 0.25;
const MAX_PLAYBACK_RATE = 64;
const MIN_BUFFER_FRAMES = 1;
const MAX_BUFFER_FRAMES = 10000;
const DEFAULT_PLAYBACK_RATE = 1;
const DEFAULT_MAX_BUFFER_FRAMES = 256;
const DEFAULT_HIGH_WATER_RATIO = 0.8;
const DEFAULT_LOW_WATER_RATIO = 0.25;

/**
 * Check whether a value is a finite number.
 * @param {unknown} value
 * @returns {boolean}
 */
function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Validate a single 4D incident frame object.
 * @param {unknown} frame
 * @param {number} index
 * @param {string[]} errors
 * @returns {{ timestampMs: number, entityId: string, lat: number, lon: number, alt: number, metadata?: Record<string, unknown> } | null}
 */
function validateFrame(frame, index, errors) {
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    errors.push(`frames[${index}] must be an object`);
    return null;
  }

  let valid = true;

  if (!isFiniteNumber(frame.timestampMs) || frame.timestampMs < 0) {
    errors.push(
      `frames[${index}].timestampMs must be a non-negative finite number`,
    );
    valid = false;
  }

  if (
    typeof frame.entityId !== 'string' ||
    frame.entityId.trim().length === 0
  ) {
    errors.push(`frames[${index}].entityId must be a non-empty string`);
    valid = false;
  }

  if (!isFiniteNumber(frame.lat) || frame.lat < -90 || frame.lat > 90) {
    errors.push(
      `frames[${index}].lat must be a finite number between -90 and 90`,
    );
    valid = false;
  }

  if (!isFiniteNumber(frame.lon) || frame.lon < -180 || frame.lon > 180) {
    errors.push(
      `frames[${index}].lon must be a finite number between -180 and 180`,
    );
    valid = false;
  }

  if (!isFiniteNumber(frame.alt)) {
    errors.push(`frames[${index}].alt must be a finite number`);
    valid = false;
  }

  if (
    frame.metadata !== undefined &&
    (typeof frame.metadata !== 'object' ||
      frame.metadata === null ||
      Array.isArray(frame.metadata))
  ) {
    errors.push(
      `frames[${index}].metadata must be a plain object when provided`,
    );
    valid = false;
  }

  if (!valid) return null;

  const normalized = {
    timestampMs: frame.timestampMs,
    entityId: frame.entityId.trim(),
    lat: frame.lat,
    lon: frame.lon,
    alt: frame.alt,
  };

  if (frame.metadata !== undefined) {
    normalized.metadata = frame.metadata;
  }

  return normalized;
}

/**
 * Validate input for creating a 4D Temporal Incident Playback Scrubber session (R32-F02).
 * @param {unknown} input
 * @returns {{ ok: true, value: { title: string, status: string, startEpochMs: number, endEpochMs: number, cursorEpochMs: number, playbackRate: number, maxBufferFrames: number, highWaterRatio: number, lowWaterRatio: number, frames: Array<{ timestampMs: number, entityId: string, lat: number, lon: number, alt: number, metadata?: Record<string, unknown> }> } } | { ok: false, errors: string[] }}
 */
export function validateCreateF02Input(input) {
  const errors = [];

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  let title = '';
  if (typeof input.title !== 'string' || input.title.trim().length === 0) {
    errors.push('title must be a non-empty string');
  } else if (input.title.trim().length > 200) {
    errors.push('title must be at most 200 characters');
  } else {
    title = input.title.trim();
  }

  const status = input.status === undefined ? 'active' : input.status;
  if (typeof status !== 'string' || !F02_ALLOWED_STATUSES.includes(status)) {
    errors.push(`status must be one of: ${F02_ALLOWED_STATUSES.join(', ')}`);
  }

  if (!isFiniteNumber(input.startEpochMs) || input.startEpochMs < 0) {
    errors.push('startEpochMs must be a non-negative finite number');
  }

  if (!isFiniteNumber(input.endEpochMs) || input.endEpochMs < 0) {
    errors.push('endEpochMs must be a non-negative finite number');
  }

  if (
    isFiniteNumber(input.startEpochMs) &&
    isFiniteNumber(input.endEpochMs) &&
    input.startEpochMs >= input.endEpochMs
  ) {
    errors.push('startEpochMs must be strictly less than endEpochMs');
  }

  const cursorEpochMs =
    input.cursorEpochMs === undefined
      ? input.startEpochMs
      : input.cursorEpochMs;
  if (!isFiniteNumber(cursorEpochMs) || cursorEpochMs < 0) {
    errors.push('cursorEpochMs must be a non-negative finite number');
  } else if (
    isFiniteNumber(input.startEpochMs) &&
    isFiniteNumber(input.endEpochMs) &&
    (cursorEpochMs < input.startEpochMs || cursorEpochMs > input.endEpochMs)
  ) {
    errors.push('cursorEpochMs must be within [startEpochMs, endEpochMs]');
  }

  const playbackRate =
    input.playbackRate === undefined
      ? DEFAULT_PLAYBACK_RATE
      : input.playbackRate;
  if (
    !isFiniteNumber(playbackRate) ||
    playbackRate < MIN_PLAYBACK_RATE ||
    playbackRate > MAX_PLAYBACK_RATE
  ) {
    errors.push(
      `playbackRate must be a finite number between ${MIN_PLAYBACK_RATE} and ${MAX_PLAYBACK_RATE}`,
    );
  }

  const maxBufferFrames =
    input.maxBufferFrames === undefined
      ? DEFAULT_MAX_BUFFER_FRAMES
      : input.maxBufferFrames;
  if (
    !Number.isInteger(maxBufferFrames) ||
    maxBufferFrames < MIN_BUFFER_FRAMES ||
    maxBufferFrames > MAX_BUFFER_FRAMES
  ) {
    errors.push(
      `maxBufferFrames must be an integer between ${MIN_BUFFER_FRAMES} and ${MAX_BUFFER_FRAMES}`,
    );
  }

  const highWaterRatio =
    input.highWaterRatio === undefined
      ? DEFAULT_HIGH_WATER_RATIO
      : input.highWaterRatio;
  if (
    !isFiniteNumber(highWaterRatio) ||
    highWaterRatio <= 0 ||
    highWaterRatio > 1
  ) {
    errors.push('highWaterRatio must be a finite number in (0, 1]');
  }

  const lowWaterRatio =
    input.lowWaterRatio === undefined
      ? DEFAULT_LOW_WATER_RATIO
      : input.lowWaterRatio;
  if (
    !isFiniteNumber(lowWaterRatio) ||
    lowWaterRatio < 0 ||
    lowWaterRatio >= 1
  ) {
    errors.push('lowWaterRatio must be a finite number in [0, 1)');
  } else if (
    isFiniteNumber(highWaterRatio) &&
    lowWaterRatio >= highWaterRatio
  ) {
    errors.push('lowWaterRatio must be strictly less than highWaterRatio');
  }

  const normalizedFrames = [];
  if (input.frames !== undefined) {
    if (!Array.isArray(input.frames)) {
      errors.push('frames must be an array');
    } else {
      for (let i = 0; i < input.frames.length; i += 1) {
        const parsed = validateFrame(input.frames[i], i, errors);
        if (parsed) {
          normalizedFrames.push(parsed);
        }
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title,
      status,
      startEpochMs: input.startEpochMs,
      endEpochMs: input.endEpochMs,
      cursorEpochMs,
      playbackRate,
      maxBufferFrames,
      highWaterRatio,
      lowWaterRatio,
      frames: normalizedFrames,
    },
  };
}

/**
 * Validate input for updating an existing 4D Temporal Incident Playback Scrubber session (R32-F02).
 * @param {unknown} input
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, errors: string[] }}
 */
export function validateUpdateF02Input(input) {
  const errors = [];

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const value = {};

  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || input.title.trim().length === 0) {
      errors.push('title must be a non-empty string');
    } else if (input.title.trim().length > 200) {
      errors.push('title must be at most 200 characters');
    } else {
      value.title = input.title.trim();
    }
  }

  if (input.status !== undefined) {
    if (
      typeof input.status !== 'string' ||
      !F02_ALLOWED_STATUSES.includes(input.status)
    ) {
      errors.push(`status must be one of: ${F02_ALLOWED_STATUSES.join(', ')}`);
    } else {
      value.status = input.status;
    }
  }

  if (input.startEpochMs !== undefined) {
    if (!isFiniteNumber(input.startEpochMs) || input.startEpochMs < 0) {
      errors.push('startEpochMs must be a non-negative finite number');
    } else {
      value.startEpochMs = input.startEpochMs;
    }
  }

  if (input.endEpochMs !== undefined) {
    if (!isFiniteNumber(input.endEpochMs) || input.endEpochMs < 0) {
      errors.push('endEpochMs must be a non-negative finite number');
    } else {
      value.endEpochMs = input.endEpochMs;
    }
  }

  if (
    value.startEpochMs !== undefined &&
    value.endEpochMs !== undefined &&
    value.startEpochMs >= value.endEpochMs
  ) {
    errors.push('startEpochMs must be strictly less than endEpochMs');
  }

  if (input.cursorEpochMs !== undefined) {
    if (!isFiniteNumber(input.cursorEpochMs) || input.cursorEpochMs < 0) {
      errors.push('cursorEpochMs must be a non-negative finite number');
    } else {
      value.cursorEpochMs = input.cursorEpochMs;
    }
  }

  if (
    value.cursorEpochMs !== undefined &&
    value.startEpochMs !== undefined &&
    value.cursorEpochMs < value.startEpochMs
  ) {
    errors.push('cursorEpochMs must be >= startEpochMs');
  }

  if (
    value.cursorEpochMs !== undefined &&
    value.endEpochMs !== undefined &&
    value.cursorEpochMs > value.endEpochMs
  ) {
    errors.push('cursorEpochMs must be <= endEpochMs');
  }

  if (input.playbackRate !== undefined) {
    if (
      !isFiniteNumber(input.playbackRate) ||
      input.playbackRate < MIN_PLAYBACK_RATE ||
      input.playbackRate > MAX_PLAYBACK_RATE
    ) {
      errors.push(
        `playbackRate must be a finite number between ${MIN_PLAYBACK_RATE} and ${MAX_PLAYBACK_RATE}`,
      );
    } else {
      value.playbackRate = input.playbackRate;
    }
  }

  if (input.maxBufferFrames !== undefined) {
    if (
      !Number.isInteger(input.maxBufferFrames) ||
      input.maxBufferFrames < MIN_BUFFER_FRAMES ||
      input.maxBufferFrames > MAX_BUFFER_FRAMES
    ) {
      errors.push(
        `maxBufferFrames must be an integer between ${MIN_BUFFER_FRAMES} and ${MAX_BUFFER_FRAMES}`,
      );
    } else {
      value.maxBufferFrames = input.maxBufferFrames;
    }
  }

  if (input.highWaterRatio !== undefined) {
    if (
      !isFiniteNumber(input.highWaterRatio) ||
      input.highWaterRatio <= 0 ||
      input.highWaterRatio > 1
    ) {
      errors.push('highWaterRatio must be a finite number in (0, 1]');
    } else {
      value.highWaterRatio = input.highWaterRatio;
    }
  }

  if (input.lowWaterRatio !== undefined) {
    if (
      !isFiniteNumber(input.lowWaterRatio) ||
      input.lowWaterRatio < 0 ||
      input.lowWaterRatio >= 1
    ) {
      errors.push('lowWaterRatio must be a finite number in [0, 1)');
    } else {
      value.lowWaterRatio = input.lowWaterRatio;
    }
  }

  if (
    value.highWaterRatio !== undefined &&
    value.lowWaterRatio !== undefined &&
    value.lowWaterRatio >= value.highWaterRatio
  ) {
    errors.push('lowWaterRatio must be strictly less than highWaterRatio');
  }

  if (input.frames !== undefined) {
    if (!Array.isArray(input.frames)) {
      errors.push('frames must be an array');
    } else {
      const normalizedFrames = [];
      for (let i = 0; i < input.frames.length; i += 1) {
        const parsed = validateFrame(input.frames[i], i, errors);
        if (parsed) {
          normalizedFrames.push(parsed);
        }
      }
      value.frames = normalizedFrames;
    }
  }

  if (Object.keys(value).length === 0 && errors.length === 0) {
    errors.push('at least one updatable field must be provided');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value };
}
