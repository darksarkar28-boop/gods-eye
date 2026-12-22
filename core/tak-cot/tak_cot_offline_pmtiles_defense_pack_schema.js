/**
 * @fileoverview Schema validation and constants for Feature R32-F08
 * ("TAK/CoT & Offline PMTiles Defense Pack").
 */

/** @type {'R32-F08'} */
export const F08_FEATURE_ID = 'R32-F08';

/** @type {'/api/v2/gods_eye/tak-cot-offline-pmtiles-defense-pack'} */
export const F08_ROUTE_SLUG =
  '/api/v2/gods_eye/tak-cot-offline-pmtiles-defense-pack';

/** @type {'com.aether.r32.tak_cot_offline_pmtiles_defense_pack.v1'} */
export const F08_EVENT_TYPE =
  'com.aether.r32.tak_cot_offline_pmtiles_defense_pack.v1';

/** @type {'gods_eye_core_f08_state_f08'} */
export const F08_TABLE_NAME = 'gods_eye_core_f08_state_f08';

/** @type {'gods_eye_f08_cot_events'} */
export const F08_COT_EVENTS_TABLE = 'gods_eye_f08_cot_events';

/** @type {readonly ['1.0', '1.1', '2.0']} */
export const ALLOWED_ABI_VERSIONS = Object.freeze(['1.0', '1.1', '2.0']);

/** @type {readonly ['active', 'paused', 'degraded', 'archived', 'completed']} */
export const ALLOWED_STATUSES = Object.freeze([
  'active',
  'paused',
  'degraded',
  'archived',
  'completed',
]);

/** @type {readonly ['init', 'execute', 'teardown']} */
export const ALLOWED_LIFECYCLE_HOOKS = Object.freeze([
  'init',
  'execute',
  'teardown',
]);

/** @type {number} */
export const MAX_CPU_MS = 5000;

/** @type {number} */
export const MAX_MEMORY_MB = 512;

/** @type {number} */
export const DEFAULT_CPU_MS = 1000;

/** @type {number} */
export const DEFAULT_MEMORY_MB = 128;

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const COT_TYPE_RE = /^[a-z](?:-[a-zA-Z0-9]+){1,6}$/;

/**
 * Check whether a value is a non-null plain object.
 * @param {unknown} val
 * @returns {boolean}
 */
function isPlainObject(val) {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

/**
 * Extract CPU/RAM quota fields from either top-level input or nested quotas/capabilities.
 * @param {Record<string, unknown>} input
 * @returns {{ hasCpu: boolean, maxCpuMs: unknown, hasMemory: boolean, maxMemoryMb: unknown }}
 */
function extractQuotas(input) {
  const nestedQuotas = isPlainObject(input.quotas) ? input.quotas : null;
  const nestedCaps = isPlainObject(input.capabilities)
    ? input.capabilities
    : null;

  const hasCpu =
    input.maxCpuMs !== undefined ||
    nestedQuotas?.maxCpuMs !== undefined ||
    nestedCaps?.maxCpuMs !== undefined;
  const maxCpuMs =
    input.maxCpuMs !== undefined
      ? input.maxCpuMs
      : nestedQuotas?.maxCpuMs !== undefined
        ? nestedQuotas.maxCpuMs
        : nestedCaps?.maxCpuMs;

  const hasMemory =
    input.maxMemoryMb !== undefined ||
    nestedQuotas?.maxMemoryMb !== undefined ||
    nestedCaps?.maxMemoryMb !== undefined;
  const maxMemoryMb =
    input.maxMemoryMb !== undefined
      ? input.maxMemoryMb
      : nestedQuotas?.maxMemoryMb !== undefined
        ? nestedQuotas.maxMemoryMb
        : nestedCaps?.maxMemoryMb;

  return { hasCpu, maxCpuMs, hasMemory, maxMemoryMb };
}

/**
 * Validate and normalize a single Cursor-on-Target (CoT) event object.
 * @param {unknown} raw
 * @param {number} index
 * @param {string[]} errors
 * @returns {Record<string, unknown> | null}
 */
function validateCotEvent(raw, index, errors) {
  const prefix = `cotEvents[${index}]`;
  if (!isPlainObject(raw)) {
    errors.push(`${prefix} must be an object`);
    return null;
  }

  const uid = typeof raw.uid === 'string' ? raw.uid.trim() : '';
  if (!uid) {
    errors.push(`${prefix}.uid must be a non-empty string`);
  }

  const type = typeof raw.type === 'string' ? raw.type.trim() : '';
  if (!type || !COT_TYPE_RE.test(type)) {
    errors.push(
      `${prefix}.type must be a valid CoT type string (e.g. a-f-G-U-C)`,
    );
  }

  const lat = Number(raw.lat);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
    errors.push(`${prefix}.lat must be a finite number between -90 and 90`);
  }

  const lon = Number(raw.lon);
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
    errors.push(`${prefix}.lon must be a finite number between -180 and 180`);
  }

  const hae = raw.hae === undefined ? 0 : Number(raw.hae);
  if (!Number.isFinite(hae)) {
    errors.push(`${prefix}.hae must be a finite number`);
  }

  const staleSec = raw.staleSec === undefined ? 300 : Number(raw.staleSec);
  if (!Number.isFinite(staleSec) || staleSec <= 0 || staleSec > 86400) {
    errors.push(
      `${prefix}.staleSec must be a finite number between 1 and 86400`,
    );
  }

  const how =
    typeof raw.how === 'string' && raw.how.trim() ? raw.how.trim() : 'm-g';
  const callsign =
    typeof raw.callsign === 'string' && raw.callsign.trim()
      ? raw.callsign.trim()
      : undefined;
  const remarks =
    typeof raw.remarks === 'string' && raw.remarks.trim()
      ? raw.remarks.trim()
      : undefined;

  return {
    uid,
    type,
    lat,
    lon,
    hae,
    staleSec,
    how,
    ...(callsign ? { callsign } : {}),
    ...(remarks ? { remarks } : {}),
  };
}

/**
 * Validate and normalize an offline PMTiles archive manifest.
 * @param {unknown} raw
 * @param {string[]} errors
 * @returns {Record<string, unknown> | null}
 */
function validatePmtilesManifest(raw, errors) {
  if (!isPlainObject(raw)) {
    errors.push('pmtilesManifest must be an object');
    return null;
  }

  const archiveId =
    typeof raw.archiveId === 'string' && raw.archiveId.trim()
      ? raw.archiveId.trim()
      : 'pmtiles-defense-pack';

  const minZoom = Number(raw.minZoom);
  const maxZoom = Number(raw.maxZoom);
  if (!Number.isInteger(minZoom) || minZoom < 0 || minZoom > 24) {
    errors.push('pmtilesManifest.minZoom must be an integer between 0 and 24');
  }
  if (!Number.isInteger(maxZoom) || maxZoom < 0 || maxZoom > 24) {
    errors.push('pmtilesManifest.maxZoom must be an integer between 0 and 24');
  }
  if (
    Number.isInteger(minZoom) &&
    Number.isInteger(maxZoom) &&
    minZoom > maxZoom
  ) {
    errors.push(
      'pmtilesManifest.minZoom must be less than or equal to maxZoom',
    );
  }

  const rawBounds = raw.bounds !== undefined ? raw.bounds : raw.bbox;
  let bounds = null;
  if (Array.isArray(rawBounds) && rawBounds.length === 4) {
    bounds = rawBounds.map(Number);
  } else if (isPlainObject(rawBounds)) {
    bounds = [
      Number(rawBounds.west),
      Number(rawBounds.south),
      Number(rawBounds.east),
      Number(rawBounds.north),
    ];
  } else {
    errors.push(
      'pmtilesManifest.bounds must be a 4-element [west, south, east, north] array or object',
    );
  }

  if (bounds) {
    const [west, south, east, north] = bounds;
    if (
      !bounds.every(Number.isFinite) ||
      west < -180 ||
      east > 180 ||
      west > east ||
      south < -90 ||
      north > 90 ||
      south > north
    ) {
      errors.push(
        'pmtilesManifest.bounds must satisfy -180 <= west <= east <= 180 and -90 <= south <= north <= 90',
      );
    }
  }

  const rawChecksum =
    raw.bundleChecksum !== undefined
      ? raw.bundleChecksum
      : raw.sha256 !== undefined
        ? raw.sha256
        : raw.checksum;
  let bundleChecksum = null;
  if (rawChecksum !== undefined && rawChecksum !== null) {
    if (typeof rawChecksum !== 'string' || !SHA256_HEX_RE.test(rawChecksum)) {
      errors.push(
        'pmtilesManifest.bundleChecksum must be a 64-character hexadecimal SHA-256 digest',
      );
    } else {
      bundleChecksum = rawChecksum.toLowerCase();
    }
  }

  const expectedChecksum =
    raw.expectedChecksum !== undefined && raw.expectedChecksum !== null
      ? String(raw.expectedChecksum).toLowerCase()
      : undefined;
  if (expectedChecksum !== undefined && !SHA256_HEX_RE.test(expectedChecksum)) {
    errors.push(
      'pmtilesManifest.expectedChecksum must be a 64-character hexadecimal SHA-256 digest',
    );
  }

  const tileDigests = Array.isArray(raw.tileDigests)
    ? raw.tileDigests.map(String)
    : undefined;

  return {
    archiveId,
    minZoom,
    maxZoom,
    bounds,
    bundleChecksum,
    ...(expectedChecksum ? { expectedChecksum } : {}),
    ...(tileDigests ? { tileDigests } : {}),
  };
}

/**
 * Validate input for creating a Feature R32-F08 TAK/CoT & Offline PMTiles Defense Pack record.
 * Enforces ABI lens version ('1.0'|'1.1'|'2.0'), hard CPU/RAM quotas
 * (maxCpuMs <= 5000, maxMemoryMb <= 512 -> 422 QUOTA_EXCEEDED), CoT event structure,
 * and offline PMTiles archive manifest integrity.
 * @param {unknown} input
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, errors: string[], code?: string, statusCode?: number }}
 */
export function validateCreateF08Input(input) {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      errors: ['Input payload must be a plain JSON object'],
    };
  }

  const errors = [];
  let quotaExceeded = false;

  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 200) {
    errors.push('title must be a non-empty string up to 200 characters');
  }

  const status = input.status === undefined ? 'active' : input.status;
  if (typeof status !== 'string' || !ALLOWED_STATUSES.includes(status)) {
    errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
  }

  const abiVersion =
    input.abiVersion === undefined ? '2.0' : String(input.abiVersion);
  if (!ALLOWED_ABI_VERSIONS.includes(abiVersion)) {
    errors.push(
      `abiVersion must be one of: ${ALLOWED_ABI_VERSIONS.join(', ')}`,
    );
  }

  const extracted = extractQuotas(input);
  const maxCpuMs = extracted.hasCpu
    ? Number(extracted.maxCpuMs)
    : DEFAULT_CPU_MS;
  const maxMemoryMb = extracted.hasMemory
    ? Number(extracted.maxMemoryMb)
    : DEFAULT_MEMORY_MB;

  if (!Number.isFinite(maxCpuMs) || maxCpuMs <= 0) {
    errors.push('maxCpuMs must be a positive finite number');
  } else if (maxCpuMs > MAX_CPU_MS) {
    quotaExceeded = true;
    errors.push(
      `QUOTA_EXCEEDED: maxCpuMs (${maxCpuMs}) exceeds hard limit of ${MAX_CPU_MS}ms`,
    );
  }

  if (!Number.isFinite(maxMemoryMb) || maxMemoryMb <= 0) {
    errors.push('maxMemoryMb must be a positive finite number');
  } else if (maxMemoryMb > MAX_MEMORY_MB) {
    quotaExceeded = true;
    errors.push(
      `QUOTA_EXCEEDED: maxMemoryMb (${maxMemoryMb}) exceeds hard limit of ${MAX_MEMORY_MB}MB`,
    );
  }

  let capabilities = ['cot:normalize', 'pmtiles:verify', 'isolate:run'];
  if (Array.isArray(input.capabilities)) {
    capabilities = input.capabilities
      .map((c) => (typeof c === 'string' ? c.trim() : ''))
      .filter(Boolean);
    if (capabilities.length !== input.capabilities.length) {
      errors.push('capabilities must be an array of non-empty strings');
    }
  } else if (
    input.capabilities !== undefined &&
    !isPlainObject(input.capabilities)
  ) {
    errors.push('capabilities must be an array of strings or a quota object');
  }

  let lifecycleHooks = [...ALLOWED_LIFECYCLE_HOOKS];
  if (input.lifecycleHooks !== undefined) {
    if (
      !Array.isArray(input.lifecycleHooks) ||
      input.lifecycleHooks.length === 0
    ) {
      errors.push(
        `lifecycleHooks must be a non-empty array of: ${ALLOWED_LIFECYCLE_HOOKS.join(', ')}`,
      );
    } else {
      const invalid = input.lifecycleHooks.filter(
        (h) => !ALLOWED_LIFECYCLE_HOOKS.includes(h),
      );
      if (invalid.length > 0) {
        errors.push(`Unsupported lifecycleHooks: ${invalid.join(', ')}`);
      }
      lifecycleHooks = [...new Set(input.lifecycleHooks)];
    }
  }

  const rawEvents =
    input.cotEvents !== undefined
      ? input.cotEvents
      : input.cotEvent !== undefined
        ? [input.cotEvent]
        : [];
  const cotEvents = [];
  if (!Array.isArray(rawEvents)) {
    errors.push('cotEvents must be an array of CoT event objects');
  } else {
    for (let i = 0; i < rawEvents.length; i += 1) {
      const validated = validateCotEvent(rawEvents[i], i, errors);
      if (validated) cotEvents.push(validated);
    }
  }

  const rawManifest =
    input.pmtilesManifest !== undefined
      ? input.pmtilesManifest
      : input.manifest !== undefined
        ? input.manifest
        : input.pmtiles;
  let pmtilesManifest = null;
  if (rawManifest !== undefined && rawManifest !== null) {
    pmtilesManifest = validatePmtilesManifest(rawManifest, errors);
  }

  let metadata = {};
  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      metadata = { ...input.metadata };
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      code: quotaExceeded ? 'QUOTA_EXCEEDED' : 'VALIDATION_ERROR',
      statusCode: quotaExceeded ? 422 : 400,
      errors,
    };
  }

  return {
    ok: true,
    value: {
      title,
      status,
      abiVersion,
      quotas: { maxCpuMs, maxMemoryMb },
      capabilities,
      lifecycleHooks,
      cotEvents,
      pmtilesManifest,
      metadata,
    },
  };
}

/**
 * Validate partial input for updating an existing Feature R32-F08 record.
 * Enforces ABI lens version and hard CPU/RAM quotas (422 QUOTA_EXCEEDED).
 * @param {unknown} input
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, errors: string[], code?: string, statusCode?: number }}
 */
export function validateUpdateF08Input(input) {
  if (!isPlainObject(input)) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      statusCode: 400,
      errors: ['Update payload must be a plain JSON object'],
    };
  }

  const errors = [];
  let quotaExceeded = false;
  const value = {};

  if (input.title !== undefined) {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 200) {
      errors.push('title must be a non-empty string up to 200 characters');
    } else {
      value.title = title;
    }
  }

  if (input.status !== undefined) {
    if (
      typeof input.status !== 'string' ||
      !ALLOWED_STATUSES.includes(input.status)
    ) {
      errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
    } else {
      value.status = input.status;
    }
  }

  if (input.abiVersion !== undefined) {
    const abiVersion = String(input.abiVersion);
    if (!ALLOWED_ABI_VERSIONS.includes(abiVersion)) {
      errors.push(
        `abiVersion must be one of: ${ALLOWED_ABI_VERSIONS.join(', ')}`,
      );
    } else {
      value.abiVersion = abiVersion;
    }
  }

  const extracted = extractQuotas(input);
  if (extracted.hasCpu || extracted.hasMemory) {
    value.quotas = {};
    if (extracted.hasCpu) {
      const maxCpuMs = Number(extracted.maxCpuMs);
      if (!Number.isFinite(maxCpuMs) || maxCpuMs <= 0) {
        errors.push('maxCpuMs must be a positive finite number');
      } else if (maxCpuMs > MAX_CPU_MS) {
        quotaExceeded = true;
        errors.push(
          `QUOTA_EXCEEDED: maxCpuMs (${maxCpuMs}) exceeds hard limit of ${MAX_CPU_MS}ms`,
        );
      } else {
        value.quotas.maxCpuMs = maxCpuMs;
      }
    }
    if (extracted.hasMemory) {
      const maxMemoryMb = Number(extracted.maxMemoryMb);
      if (!Number.isFinite(maxMemoryMb) || maxMemoryMb <= 0) {
        errors.push('maxMemoryMb must be a positive finite number');
      } else if (maxMemoryMb > MAX_MEMORY_MB) {
        quotaExceeded = true;
        errors.push(
          `QUOTA_EXCEEDED: maxMemoryMb (${maxMemoryMb}) exceeds hard limit of ${MAX_MEMORY_MB}MB`,
        );
      } else {
        value.quotas.maxMemoryMb = maxMemoryMb;
      }
    }
  }

  if (Array.isArray(input.capabilities)) {
    const caps = input.capabilities
      .map((c) => (typeof c === 'string' ? c.trim() : ''))
      .filter(Boolean);
    if (caps.length !== input.capabilities.length) {
      errors.push('capabilities must be an array of non-empty strings');
    } else {
      value.capabilities = caps;
    }
  } else if (
    input.capabilities !== undefined &&
    !isPlainObject(input.capabilities)
  ) {
    errors.push('capabilities must be an array of strings or a quota object');
  }

  if (input.lifecycleHooks !== undefined) {
    if (
      !Array.isArray(input.lifecycleHooks) ||
      input.lifecycleHooks.length === 0
    ) {
      errors.push(
        `lifecycleHooks must be a non-empty array of: ${ALLOWED_LIFECYCLE_HOOKS.join(', ')}`,
      );
    } else {
      const invalid = input.lifecycleHooks.filter(
        (h) => !ALLOWED_LIFECYCLE_HOOKS.includes(h),
      );
      if (invalid.length > 0) {
        errors.push(`Unsupported lifecycleHooks: ${invalid.join(', ')}`);
      } else {
        value.lifecycleHooks = [...new Set(input.lifecycleHooks)];
      }
    }
  }

  if (input.cotEvents !== undefined || input.cotEvent !== undefined) {
    const rawEvents =
      input.cotEvents !== undefined ? input.cotEvents : [input.cotEvent];
    if (!Array.isArray(rawEvents)) {
      errors.push('cotEvents must be an array of CoT event objects');
    } else {
      const cotEvents = [];
      for (let i = 0; i < rawEvents.length; i += 1) {
        const validated = validateCotEvent(rawEvents[i], i, errors);
        if (validated) cotEvents.push(validated);
      }
      value.cotEvents = cotEvents;
    }
  }

  const rawManifest =
    input.pmtilesManifest !== undefined
      ? input.pmtilesManifest
      : input.manifest !== undefined
        ? input.manifest
        : input.pmtiles;
  if (rawManifest !== undefined) {
    if (rawManifest === null) {
      value.pmtilesManifest = null;
    } else {
      value.pmtilesManifest = validatePmtilesManifest(rawManifest, errors);
    }
  }

  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      value.metadata = { ...input.metadata };
    }
  }

  if (Object.keys(value).length === 0 && errors.length === 0) {
    errors.push('At least one updatable field must be provided');
  }

  if (errors.length > 0) {
    return {
      ok: false,
      code: quotaExceeded ? 'QUOTA_EXCEEDED' : 'VALIDATION_ERROR',
      statusCode: quotaExceeded ? 422 : 400,
      errors,
    };
  }

  return { ok: true, value };
}
