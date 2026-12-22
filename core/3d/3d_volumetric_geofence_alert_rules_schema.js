/**
 * Schema and input validation for Feature R32-F03
 * ("3D Volumetric Geofence & Alert Rules").
 */

/** @type {string} */
export const F03_FEATURE_ID = 'R32-F03';

/** @type {string} */
export const F03_ROUTE_SLUG =
  '/api/v2/gods_eye/3d-volumetric-geofence-alert-rules';

/** @type {string} */
export const F03_EVENT_TYPE =
  'com.aether.r32.3d_volumetric_geofence_alert_rules.v1';

/** @type {string} */
export const F03_TABLE_NAME = 'gods_eye_core_f03_state_f03';

/** @type {ReadonlySet<string>} */
export const VALID_SHAPES = Object.freeze(new Set(['cylinder', 'aabb']));

/** @type {ReadonlySet<string>} */
export const VALID_SEVERITIES = Object.freeze(
  new Set(['low', 'medium', 'high', 'critical']),
);

/** @type {ReadonlySet<string>} */
export const VALID_STATUSES = Object.freeze(
  new Set(['active', 'paused', 'archived']),
);

const MAX_RADIUS_METERS = 20_015_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateLatitude(value, fieldName, errors) {
  if (!isFiniteNumber(value) || value < -90 || value > 90) {
    errors.push(`${fieldName} must be a finite number between -90 and 90`);
    return false;
  }
  return true;
}

function validateLongitude(value, fieldName, errors) {
  if (!isFiniteNumber(value) || value < -180 || value > 180) {
    errors.push(`${fieldName} must be a finite number between -180 and 180`);
    return false;
  }
  return true;
}

function validateVectorClock(clock, errors) {
  if (!isPlainObject(clock)) {
    errors.push(
      'vectorClock must be a plain object mapping node IDs to non-negative integers',
    );
    return {};
  }
  const normalized = {};
  for (const key of Object.keys(clock).sort()) {
    if (typeof key !== 'string' || key.trim().length === 0) {
      errors.push('vectorClock keys must be non-empty strings');
      continue;
    }
    const val = clock[key];
    if (!Number.isInteger(val) || val < 0) {
      errors.push(`vectorClock.${key} must be a non-negative integer`);
      continue;
    }
    normalized[key] = val;
  }
  return normalized;
}

function validateProbePoints(probePoints, errors) {
  if (!Array.isArray(probePoints)) {
    errors.push('probePoints must be an array');
    return [];
  }
  const normalized = [];
  for (let i = 0; i < probePoints.length; i += 1) {
    const pt = probePoints[i];
    if (!isPlainObject(pt)) {
      errors.push(`probePoints[${i}] must be an object`);
      continue;
    }
    const latOk = validateLatitude(pt.lat, `probePoints[${i}].lat`, errors);
    const lonOk = validateLongitude(pt.lon, `probePoints[${i}].lon`, errors);
    const altVal = pt.altMeters !== undefined ? pt.altMeters : pt.alt;
    const altOk = isFiniteNumber(altVal);
    if (!altOk) {
      errors.push(`probePoints[${i}].altMeters must be a finite number`);
    }
    if (
      pt.id !== undefined &&
      (typeof pt.id !== 'string' || pt.id.trim().length === 0)
    ) {
      errors.push(
        `probePoints[${i}].id must be a non-empty string when provided`,
      );
    }
    if (latOk && lonOk && altOk) {
      normalized.push({
        id:
          typeof pt.id === 'string' && pt.id.trim().length > 0
            ? pt.id.trim()
            : `probe_${i}`,
        lat: pt.lat,
        lon: pt.lon,
        altMeters: altVal,
        ...(typeof pt.timestamp === 'string'
          ? { timestamp: pt.timestamp }
          : {}),
      });
    }
  }
  return normalized;
}

/**
 * Validate input for creating a 3D volumetric geofence and alert rule (R32-F03).
 * @param {unknown} input
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, errors: string[] }}
 */
export function validateCreateF03Input(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (title.length === 0 || title.length > 200) {
    errors.push('title must be a non-empty string up to 200 characters');
  }

  const status = input.status !== undefined ? input.status : 'active';
  if (!VALID_STATUSES.has(status)) {
    errors.push('status must be one of: active, paused, archived');
  }

  const shape = input.shape;
  if (!VALID_SHAPES.has(shape)) {
    errors.push('shape must be either "cylinder" or "aabb"');
  }

  const geometry = {};
  if (shape === 'cylinder') {
    if (validateLatitude(input.centerLat, 'centerLat', errors)) {
      geometry.centerLat = input.centerLat;
    }
    if (validateLongitude(input.centerLon, 'centerLon', errors)) {
      geometry.centerLon = input.centerLon;
    }
    if (
      !isFiniteNumber(input.radiusMeters) ||
      input.radiusMeters <= 0 ||
      input.radiusMeters > MAX_RADIUS_METERS
    ) {
      errors.push(
        `radiusMeters must be a finite number > 0 and <= ${MAX_RADIUS_METERS}`,
      );
    } else {
      geometry.radiusMeters = input.radiusMeters;
    }
  } else if (shape === 'aabb') {
    const minLatOk = validateLatitude(input.minLat, 'minLat', errors);
    const maxLatOk = validateLatitude(input.maxLat, 'maxLat', errors);
    const minLonOk = validateLongitude(input.minLon, 'minLon', errors);
    const maxLonOk = validateLongitude(input.maxLon, 'maxLon', errors);
    if (minLatOk && maxLatOk && input.minLat > input.maxLat) {
      errors.push('minLat must be less than or equal to maxLat');
    }
    if (minLonOk && maxLonOk && input.minLon > input.maxLon) {
      errors.push('minLon must be less than or equal to maxLon');
    }
    if (minLatOk && maxLatOk && minLonOk && maxLonOk) {
      geometry.minLat = input.minLat;
      geometry.maxLat = input.maxLat;
      geometry.minLon = input.minLon;
      geometry.maxLon = input.maxLon;
    }
  }

  const minAltMeters =
    input.minAltMeters !== undefined ? input.minAltMeters : 0;
  const maxAltMeters =
    input.maxAltMeters !== undefined ? input.maxAltMeters : 1000;
  const minAltOk = isFiniteNumber(minAltMeters);
  const maxAltOk = isFiniteNumber(maxAltMeters);
  if (!minAltOk) {
    errors.push('minAltMeters must be a finite number');
  }
  if (!maxAltOk) {
    errors.push('maxAltMeters must be a finite number');
  }
  if (minAltOk && maxAltOk && minAltMeters > maxAltMeters) {
    errors.push('minAltMeters must be less than or equal to maxAltMeters');
  }

  const severity = input.severity !== undefined ? input.severity : 'medium';
  if (!VALID_SEVERITIES.has(severity)) {
    errors.push('severity must be one of: low, medium, high, critical');
  }

  const vectorClock =
    input.vectorClock !== undefined
      ? validateVectorClock(input.vectorClock, errors)
      : {};

  const probePoints =
    input.probePoints !== undefined
      ? validateProbePoints(input.probePoints, errors)
      : [];

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title,
      status,
      shape,
      ...geometry,
      minAltMeters,
      maxAltMeters,
      severity,
      vectorClock,
      probePoints,
    },
  };
}

/**
 * Validate input for updating a 3D volumetric geofence and alert rule (R32-F03).
 * @param {unknown} input
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, errors: string[] }}
 */
export function validateUpdateF03Input(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const value = {};

  if (input.title !== undefined) {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (title.length === 0 || title.length > 200) {
      errors.push('title must be a non-empty string up to 200 characters');
    } else {
      value.title = title;
    }
  }

  if (input.status !== undefined) {
    if (!VALID_STATUSES.has(input.status)) {
      errors.push('status must be one of: active, paused, archived');
    } else {
      value.status = input.status;
    }
  }

  if (input.shape !== undefined) {
    if (!VALID_SHAPES.has(input.shape)) {
      errors.push('shape must be either "cylinder" or "aabb"');
    } else {
      value.shape = input.shape;
    }
  }

  if (input.centerLat !== undefined) {
    if (validateLatitude(input.centerLat, 'centerLat', errors)) {
      value.centerLat = input.centerLat;
    }
  }
  if (input.centerLon !== undefined) {
    if (validateLongitude(input.centerLon, 'centerLon', errors)) {
      value.centerLon = input.centerLon;
    }
  }
  if (input.radiusMeters !== undefined) {
    if (
      !isFiniteNumber(input.radiusMeters) ||
      input.radiusMeters <= 0 ||
      input.radiusMeters > MAX_RADIUS_METERS
    ) {
      errors.push(
        `radiusMeters must be a finite number > 0 and <= ${MAX_RADIUS_METERS}`,
      );
    } else {
      value.radiusMeters = input.radiusMeters;
    }
  }

  if (input.minLat !== undefined) {
    if (validateLatitude(input.minLat, 'minLat', errors)) {
      value.minLat = input.minLat;
    }
  }
  if (input.maxLat !== undefined) {
    if (validateLatitude(input.maxLat, 'maxLat', errors)) {
      value.maxLat = input.maxLat;
    }
  }
  if (
    value.minLat !== undefined &&
    value.maxLat !== undefined &&
    value.minLat > value.maxLat
  ) {
    errors.push('minLat must be less than or equal to maxLat');
  }

  if (input.minLon !== undefined) {
    if (validateLongitude(input.minLon, 'minLon', errors)) {
      value.minLon = input.minLon;
    }
  }
  if (input.maxLon !== undefined) {
    if (validateLongitude(input.maxLon, 'maxLon', errors)) {
      value.maxLon = input.maxLon;
    }
  }
  if (
    value.minLon !== undefined &&
    value.maxLon !== undefined &&
    value.minLon > value.maxLon
  ) {
    errors.push('minLon must be less than or equal to maxLon');
  }

  if (input.minAltMeters !== undefined) {
    if (!isFiniteNumber(input.minAltMeters)) {
      errors.push('minAltMeters must be a finite number');
    } else {
      value.minAltMeters = input.minAltMeters;
    }
  }
  if (input.maxAltMeters !== undefined) {
    if (!isFiniteNumber(input.maxAltMeters)) {
      errors.push('maxAltMeters must be a finite number');
    } else {
      value.maxAltMeters = input.maxAltMeters;
    }
  }
  if (
    value.minAltMeters !== undefined &&
    value.maxAltMeters !== undefined &&
    value.minAltMeters > value.maxAltMeters
  ) {
    errors.push('minAltMeters must be less than or equal to maxAltMeters');
  }

  if (input.severity !== undefined) {
    if (!VALID_SEVERITIES.has(input.severity)) {
      errors.push('severity must be one of: low, medium, high, critical');
    } else {
      value.severity = input.severity;
    }
  }

  if (input.vectorClock !== undefined) {
    value.vectorClock = validateVectorClock(input.vectorClock, errors);
  }

  if (input.probePoints !== undefined) {
    value.probePoints = validateProbePoints(input.probePoints, errors);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value };
}
