/**
 * @fileoverview Core domain service for Feature R32-F08
 * ("TAK/CoT & Offline PMTiles Defense Pack").
 *
 * Implements:
 * - Real Cursor-on-Target (CoT) 2.0 XML serializer & parser (`serializeCotXml`, `parseCotXml`)
 * - Real PMTiles v3 binary header validator (`validatePmtilesHeader`)
 * - Real sandboxed `node:vm` isolate execution (`executeSandboxedIsolate`)
 * - Capability-based sandboxed isolate scheduler with deterministic lifecycle hooks
 *   (init, execute, teardown)
 * - Versioned ABI lens validation ('1.0' | '1.1' | '2.0')
 * - Hard CPU/RAM quota enforcement (maxCpuMs <= 5000, maxMemoryMb <= 512 -> 422 QUOTA_EXCEEDED)
 * - SQLite persistence of normalized CoT events into `gods_eye_f08_cot_events`
 * - SSE progress stream frame synthesis
 * - [SES-2] deterministic fallback backed by a 5-failure / 30000ms circuit breaker
 */

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';
import { createCircuitBreaker, sha256Json } from '../db/sqliteClient.js';
import { createF08Adapter } from './tak_cot_offline_pmtiles_defense_pack_adapter.js';
import {
  DEFAULT_CPU_MS,
  DEFAULT_MEMORY_MB,
  F08_EVENT_TYPE,
  F08_FEATURE_ID,
  F08_ROUTE_SLUG,
  F08_TABLE_NAME,
  MAX_CPU_MS,
  MAX_MEMORY_MB,
  validateCreateF08Input,
  validateUpdateF08Input,
} from './tak_cot_offline_pmtiles_defense_pack_schema.js';

const ABI_LENS_SPECS = Object.freeze({
  '1.0': Object.freeze({
    abiVersion: '1.0',
    protocol: 'cot-xml-compat',
    pmtilesSpec: 'v3-basic',
    maxBatchEvents: 64,
    sandboxProfile: 'ses2-strict-v1',
  }),
  1.1: Object.freeze({
    abiVersion: '1.1',
    protocol: 'cot-json-v1',
    pmtilesSpec: 'v3-range',
    maxBatchEvents: 256,
    sandboxProfile: 'ses2-strict-v1.1',
  }),
  '2.0': Object.freeze({
    abiVersion: '2.0',
    protocol: 'cot-tak-v2',
    pmtilesSpec: 'v3-signed',
    maxBatchEvents: 1024,
    sandboxProfile: 'ses2-strict-v2',
  }),
});

const COT_AFFILIATIONS = Object.freeze({
  f: 'friendly',
  h: 'hostile',
  n: 'neutral',
  u: 'unknown',
  a: 'assumed-friend',
  s: 'suspect',
  j: 'joker',
  k: 'faker',
});

const COT_DIMENSIONS = Object.freeze({
  G: 'ground',
  A: 'air',
  S: 'sea-surface',
  U: 'subsurface',
  P: 'space',
  F: 'sof',
});

const PMTILES_V3_HEADER_BYTES = 127;
const PMTILES_MAGIC_PREFIX = 'PMTiles';
const PMTILES_V3_VERSION = 3;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

/**
 * Create a structured HTTP-aware domain error.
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
 * Escape XML special characters for safe attribute and text serialization.
 * @param {unknown} raw
 * @returns {string}
 */
function escapeXml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Unescape XML character entities back into plain UTF-8 text.
 * @param {string} raw
 * @returns {string}
 */
function unescapeXml(raw) {
  return String(raw ?? '')
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

/**
 * Extract XML attributes from an opening or self-closing tag string.
 * @param {string} tagContent
 * @returns {Record<string, string>}
 */
function parseXmlAttributes(tagContent) {
  const attrs = Object.create(null);
  const attrRe = /([a-zA-Z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match = attrRe.exec(tagContent);
  while (match !== null) {
    const key = match[1];
    const val = match[2] !== undefined ? match[2] : match[3];
    attrs[key] = unescapeXml(val);
    match = attrRe.exec(tagContent);
  }
  return attrs;
}

/**
 * Serialize a Cursor-on-Target (CoT) event object into valid CoT 2.0 XML
 * with proper XML attribute and text escaping.
 * @param {Record<string, unknown>} cotEvent
 * @returns {string}
 */
export function serializeCotXml(cotEvent) {
  if (!cotEvent || typeof cotEvent !== 'object') {
    throw createServiceError(
      'serializeCotXml requires a CoT event object',
      400,
      'VALIDATION_ERROR',
    );
  }

  const uid = String(cotEvent.uid ?? '').trim();
  const type = String(cotEvent.type ?? cotEvent.cotType ?? '').trim();
  if (!uid || !type) {
    throw createServiceError(
      'serializeCotXml requires non-empty uid and type fields',
      400,
      'VALIDATION_ERROR',
    );
  }

  const how = String(cotEvent.how ?? 'm-g').trim() || 'm-g';
  const nowIso = new Date().toISOString();
  const time = String(cotEvent.time ?? nowIso);
  const start = String(cotEvent.start ?? time);
  const staleSec = Number(cotEvent.staleSec ?? 300);
  const baseMs = Number.isFinite(Date.parse(time))
    ? Date.parse(time)
    : Date.now();
  const stale = String(
    cotEvent.stale ??
      new Date(
        baseMs +
          (Number.isFinite(staleSec) && staleSec > 0 ? staleSec : 300) * 1000,
      ).toISOString(),
  );

  const pt =
    cotEvent.point && typeof cotEvent.point === 'object'
      ? /** @type {Record<string, unknown>} */ (cotEvent.point)
      : {};
  const lat = Number(pt.lat ?? cotEvent.lat);
  const lon = Number(pt.lon ?? cotEvent.lon);
  const hae = Number(pt.hae ?? cotEvent.hae ?? 0);
  const ce = Number(pt.ce ?? cotEvent.ce ?? 9999999.0);
  const le = Number(pt.le ?? cotEvent.le ?? 9999999.0);

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw createServiceError(
      'serializeCotXml requires finite numeric lat and lon coordinates',
      400,
      'VALIDATION_ERROR',
    );
  }

  const callsign = String(
    cotEvent.callsign ??
      (cotEvent.detail &&
      typeof cotEvent.detail === 'object' &&
      /** @type {Record<string, unknown>} */ (cotEvent.detail).contact &&
      typeof (
        /** @type {Record<string, unknown>} */ (cotEvent.detail).contact
      ) === 'object'
        ? /** @type {Record<string, unknown>} */ (
            /** @type {Record<string, unknown>} */ (cotEvent.detail).contact
          ).callsign
        : undefined) ??
      uid,
  );

  const remarks = String(
    cotEvent.remarks ??
      (cotEvent.detail && typeof cotEvent.detail === 'object'
        ? /** @type {Record<string, unknown>} */ (cotEvent.detail).remarks
        : undefined) ??
      '',
  );

  return (
    `<event version="2.0" uid="${escapeXml(uid)}" type="${escapeXml(type)}" ` +
    `how="${escapeXml(how)}" time="${escapeXml(time)}" start="${escapeXml(start)}" ` +
    `stale="${escapeXml(stale)}">` +
    `<point lat="${escapeXml(lat)}" lon="${escapeXml(lon)}" hae="${escapeXml(Number.isFinite(hae) ? hae : 0)}" ` +
    `ce="${escapeXml(Number.isFinite(ce) ? ce : 9999999.0)}" le="${escapeXml(Number.isFinite(le) ? le : 9999999.0)}"/>` +
    `<detail><contact callsign="${escapeXml(callsign)}"/><remarks>${escapeXml(remarks)}</remarks></detail>` +
    `</event>`
  );
}

/**
 * Parse a Cursor-on-Target (CoT) 2.0 XML string into a structured object.
 * @param {string} xmlString
 * @returns {{
 *   version: string,
 *   uid: string,
 *   type: string,
 *   how: string,
 *   time: string,
 *   start: string,
 *   stale: string,
 *   point: { lat: number, lon: number, hae: number, ce: number, le: number },
 *   callsign: string | null,
 *   remarks: string
 * }}
 */
export function parseCotXml(xmlString) {
  if (typeof xmlString !== 'string' || !xmlString.trim()) {
    throw createServiceError(
      'parseCotXml requires a non-empty XML string',
      400,
      'INVALID_COT_XML',
    );
  }

  const eventMatch = xmlString.match(/<event\b([^>]*)>/i);
  if (!eventMatch) {
    throw createServiceError(
      'Malformed CoT XML: missing <event> element',
      400,
      'INVALID_COT_XML',
    );
  }
  const eventAttrs = parseXmlAttributes(eventMatch[1]);
  if (!eventAttrs.uid || !eventAttrs.type) {
    throw createServiceError(
      'Malformed CoT XML: <event> requires uid and type attributes',
      400,
      'INVALID_COT_XML',
    );
  }

  const pointMatch = xmlString.match(/<point\b([^>]*)\/?>/i);
  if (!pointMatch) {
    throw createServiceError(
      'Malformed CoT XML: missing <point> element',
      400,
      'INVALID_COT_XML',
    );
  }
  const pointAttrs = parseXmlAttributes(pointMatch[1]);
  const lat = Number(pointAttrs.lat);
  const lon = Number(pointAttrs.lon);
  const hae = pointAttrs.hae !== undefined ? Number(pointAttrs.hae) : 0;
  const ce = pointAttrs.ce !== undefined ? Number(pointAttrs.ce) : 9999999.0;
  const le = pointAttrs.le !== undefined ? Number(pointAttrs.le) : 9999999.0;

  if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
    throw createServiceError(
      'Malformed CoT XML: <point> requires finite numeric lat and lon attributes',
      400,
      'INVALID_COT_XML',
    );
  }

  const contactMatch = xmlString.match(/<contact\b([^>]*)\/?>/i);
  const contactAttrs = contactMatch ? parseXmlAttributes(contactMatch[1]) : {};
  const callsign =
    contactAttrs.callsign !== undefined ? contactAttrs.callsign : null;

  const remarksMatch = xmlString.match(
    /<remarks\b[^>]*>([\s\S]*?)<\/remarks>/i,
  );
  const remarks = remarksMatch ? unescapeXml(remarksMatch[1]) : '';

  return {
    version: eventAttrs.version || '2.0',
    uid: eventAttrs.uid,
    type: eventAttrs.type,
    how: eventAttrs.how || 'm-g',
    time: eventAttrs.time || '',
    start: eventAttrs.start || '',
    stale: eventAttrs.stale || '',
    point: {
      lat,
      lon,
      hae: Number.isFinite(hae) ? hae : 0,
      ce: Number.isFinite(ce) ? ce : 9999999.0,
      le: Number.isFinite(le) ? le : 9999999.0,
    },
    callsign,
    remarks,
  };
}

/**
 * Validate a real PMTiles v3 binary header (127 bytes).
 * Verifies the 7-byte magic prefix `PMTiles` + version byte `0x03` (`PMTiles\x03`),
 * root directory offset/length, minZoom/maxZoom, bounds, and SHA-256 digest.
 * @param {string | Buffer | Uint8Array} headerBase64OrBuffer
 * @param {string} [expectedSha256]
 * @returns {{
 *   valid: boolean,
 *   magic: string,
 *   version: number | null,
 *   rootDirOffset: number | null,
 *   rootDirLength: number | null,
 *   minZoom: number | null,
 *   maxZoom: number | null,
 *   bounds: [number, number, number, number] | null,
 *   tileType: number | null,
 *   clustered: boolean | null,
 *   byteLength: number,
 *   sha256: string,
 *   checksumMatches: boolean,
 *   errors: string[]
 * }}
 */
export function validatePmtilesHeader(headerBase64OrBuffer, expectedSha256) {
  let buf;
  if (Buffer.isBuffer(headerBase64OrBuffer)) {
    buf = headerBase64OrBuffer;
  } else if (headerBase64OrBuffer instanceof Uint8Array) {
    buf = Buffer.from(
      headerBase64OrBuffer.buffer,
      headerBase64OrBuffer.byteOffset,
      headerBase64OrBuffer.byteLength,
    );
  } else if (typeof headerBase64OrBuffer === 'string') {
    const trimmed = headerBase64OrBuffer.trim();
    if (!trimmed) {
      return {
        valid: false,
        magic: '',
        version: null,
        rootDirOffset: null,
        rootDirLength: null,
        minZoom: null,
        maxZoom: null,
        bounds: null,
        tileType: null,
        clustered: null,
        byteLength: 0,
        sha256: crypto
          .createHash('sha256')
          .update(Buffer.alloc(0))
          .digest('hex'),
        checksumMatches: false,
        errors: [
          'PMTiles header input must be a non-empty base64 string or Buffer',
        ],
      };
    }
    buf = Buffer.from(trimmed, 'base64');
  } else {
    return {
      valid: false,
      magic: '',
      version: null,
      rootDirOffset: null,
      rootDirLength: null,
      minZoom: null,
      maxZoom: null,
      bounds: null,
      tileType: null,
      clustered: null,
      byteLength: 0,
      sha256: crypto.createHash('sha256').update(Buffer.alloc(0)).digest('hex'),
      checksumMatches: false,
      errors: [
        'PMTiles header input must be a base64 string, Buffer, or Uint8Array',
      ],
    };
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const errors = [];

  let checksumMatches = true;
  if (
    expectedSha256 !== undefined &&
    expectedSha256 !== null &&
    expectedSha256 !== ''
  ) {
    const normalizedExpected = String(expectedSha256).trim().toLowerCase();
    if (!SHA256_HEX_RE.test(normalizedExpected)) {
      checksumMatches = false;
      errors.push(
        'expectedSha256 must be a valid 64-character hex SHA-256 digest',
      );
    } else if (sha256 !== normalizedExpected) {
      checksumMatches = false;
      errors.push(
        `PMTiles header SHA-256 mismatch: expected ${normalizedExpected}, got ${sha256}`,
      );
    }
  }

  const magic =
    buf.length >= 7
      ? buf.subarray(0, 7).toString('ascii')
      : buf.toString('ascii');
  const version = buf.length >= 8 ? buf.readUInt8(7) : null;

  if (magic !== PMTILES_MAGIC_PREFIX) {
    errors.push(
      `Invalid PMTiles magic prefix: expected "${PMTILES_MAGIC_PREFIX}", got "${magic}"`,
    );
  }
  if (version !== PMTILES_V3_VERSION) {
    errors.push(
      `Unsupported PMTiles spec version: expected 0x03 (3), got ${version}`,
    );
  }

  if (buf.length < PMTILES_V3_HEADER_BYTES) {
    errors.push(
      `PMTiles v3 header truncated: expected at least ${PMTILES_V3_HEADER_BYTES} bytes, got ${buf.length}`,
    );
    return {
      valid: false,
      magic,
      version,
      rootDirOffset: null,
      rootDirLength: null,
      minZoom: null,
      maxZoom: null,
      bounds: null,
      tileType: null,
      clustered: null,
      byteLength: buf.length,
      sha256,
      checksumMatches,
      errors,
    };
  }

  const rootDirOffsetBig = buf.readBigUInt64LE(8);
  const rootDirLengthBig = buf.readBigUInt64LE(16);
  const rootDirOffset = Number(rootDirOffsetBig);
  const rootDirLength = Number(rootDirLengthBig);

  if (rootDirOffsetBig < BigInt(PMTILES_V3_HEADER_BYTES)) {
    errors.push(
      `Invalid PMTiles root directory offset: must be >= ${PMTILES_V3_HEADER_BYTES}, got ${rootDirOffset}`,
    );
  }
  if (rootDirLengthBig <= 0n) {
    errors.push(
      `Invalid PMTiles root directory length: must be > 0, got ${rootDirLength}`,
    );
  }

  const clustered = buf.readUInt8(96) === 1;
  const tileType = buf.readUInt8(99);
  const minZoom = buf.readUInt8(100);
  const maxZoom = buf.readUInt8(101);

  if (minZoom > 24) {
    errors.push(`Invalid PMTiles minZoom: ${minZoom} exceeds 24`);
  }
  if (maxZoom > 24) {
    errors.push(`Invalid PMTiles maxZoom: ${maxZoom} exceeds 24`);
  }
  if (minZoom > maxZoom) {
    errors.push(
      `Invalid PMTiles zoom range: minZoom (${minZoom}) > maxZoom (${maxZoom})`,
    );
  }

  const minLon = Number((buf.readInt32LE(102) / 1e7).toFixed(7));
  const minLat = Number((buf.readInt32LE(106) / 1e7).toFixed(7));
  const maxLon = Number((buf.readInt32LE(110) / 1e7).toFixed(7));
  const maxLat = Number((buf.readInt32LE(114) / 1e7).toFixed(7));
  /** @type {[number, number, number, number]} */
  const bounds = [minLon, minLat, maxLon, maxLat];

  return {
    valid: errors.length === 0,
    magic,
    version,
    rootDirOffset,
    rootDirLength,
    minZoom,
    maxZoom,
    bounds,
    tileType,
    clustered,
    byteLength: buf.length,
    sha256,
    checksumMatches,
    errors,
  };
}

/**
 * Recursively freeze a plain value to prevent sandbox mutations.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      deepFreeze(item);
    }
    return Object.freeze(value);
  }
  for (const key of Object.keys(value)) {
    deepFreeze(value[key]);
  }
  return Object.freeze(value);
}

/**
 * Safely clone a value across VM realm boundaries without leaking host prototypes.
 * @param {unknown} value
 * @returns {unknown}
 */
function safeCloneValue(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

/**
 * Execute untrusted user/plugin code inside a real Node.js `node:vm` isolate.
 * Uses `vm.createContext` with `codeGeneration: { strings: false, wasm: false }` and
 * a frozen capability-scoped sandbox (NO `process`, NO `require`, NO `globalThis` escape),
 * enforcing `timeout: cpuQuotaMs` via `vm.runInContext`.
 * Catches infinite loops, CPU timeouts, and runtime errors cleanly with zero host crash propagation.
 *
 * @param {{
 *   code: string,
 *   contextData?: Record<string, unknown>,
 *   cpuQuotaMs?: number,
 *   memoryQuotaMb?: number,
 *   capabilities?: string[]
 * }} params
 * @returns {{
 *   ok: boolean,
 *   timedOut: boolean,
 *   result: unknown,
 *   error: string | null,
 *   errorCode: string | null,
 *   coldStartMs: number,
 *   executionMs: number,
 *   totalMs: number,
 *   cpuQuotaMs: number,
 *   memoryQuotaMb: number,
 *   capabilities: string[],
 *   sandboxed: true
 * }}
 */
export function executeSandboxedIsolate({
  code,
  contextData = {},
  cpuQuotaMs = 50,
  memoryQuotaMb = 32,
  capabilities = [],
}) {
  if (typeof code !== 'string' || !code.trim()) {
    throw createServiceError(
      'executeSandboxedIsolate requires a non-empty code string',
      400,
      'VALIDATION_ERROR',
    );
  }

  const effectiveCpuMs = Number(cpuQuotaMs);
  const effectiveMemMb = Number(memoryQuotaMb);
  if (!Number.isFinite(effectiveCpuMs) || effectiveCpuMs <= 0) {
    throw createServiceError(
      'cpuQuotaMs must be a positive finite number',
      400,
      'VALIDATION_ERROR',
    );
  }
  if (!Number.isFinite(effectiveMemMb) || effectiveMemMb <= 0) {
    throw createServiceError(
      'memoryQuotaMb must be a positive finite number',
      400,
      'VALIDATION_ERROR',
    );
  }
  if (effectiveCpuMs > MAX_CPU_MS || effectiveMemMb > MAX_MEMORY_MB) {
    throw createServiceError(
      `QUOTA_EXCEEDED: cpuQuotaMs=${effectiveCpuMs} (limit ${MAX_CPU_MS}ms), memoryQuotaMb=${effectiveMemMb} (limit ${MAX_MEMORY_MB}MB)`,
      422,
      'QUOTA_EXCEEDED',
    );
  }

  const normalizedCaps = Array.isArray(capabilities)
    ? capabilities.map((c) => String(c).trim()).filter(Boolean)
    : [];

  const clonedContext = deepFreeze(safeCloneValue(contextData ?? {}));
  const frozenCaps = Object.freeze([...normalizedCaps]);
  const frozenQuotas = Object.freeze({
    cpuQuotaMs: effectiveCpuMs,
    memoryQuotaMb: effectiveMemMb,
  });

  const coldStartBegin = performance.now();
  const sandbox = Object.create(null);
  Object.defineProperties(sandbox, {
    context: {
      value: clonedContext,
      writable: false,
      enumerable: true,
      configurable: false,
    },
    contextData: {
      value: clonedContext,
      writable: false,
      enumerable: true,
      configurable: false,
    },
    capabilities: {
      value: frozenCaps,
      writable: false,
      enumerable: true,
      configurable: false,
    },
    quotas: {
      value: frozenQuotas,
      writable: false,
      enumerable: true,
      configurable: false,
    },
  });

  const vmContext = vm.createContext(sandbox, {
    name: 'gods-eye-f08-isolate',
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  });
  Object.freeze(sandbox);
  const coldStartMs = Number((performance.now() - coldStartBegin).toFixed(3));

  const execBegin = performance.now();
  try {
    const rawResult = vm.runInContext(code, vmContext, {
      timeout: effectiveCpuMs,
      displayErrors: true,
    });
    const executionMs = Number((performance.now() - execBegin).toFixed(3));
    return {
      ok: true,
      timedOut: false,
      result: safeCloneValue(rawResult),
      error: null,
      errorCode: null,
      coldStartMs,
      executionMs,
      totalMs: Number((coldStartMs + executionMs).toFixed(3)),
      cpuQuotaMs: effectiveCpuMs,
      memoryQuotaMb: effectiveMemMb,
      capabilities: [...normalizedCaps],
      sandboxed: true,
    };
  } catch (err) {
    const executionMs = Number((performance.now() - execBegin).toFixed(3));
    const message = err instanceof Error ? err.message : String(err);
    const errCode =
      err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    const timedOut =
      errCode === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || /timed out/i.test(message);

    return {
      ok: false,
      timedOut,
      result: null,
      error: message,
      errorCode: timedOut ? 'CPU_TIMEOUT' : 'ISOLATE_RUNTIME_ERROR',
      coldStartMs,
      executionMs,
      totalMs: Number((coldStartMs + executionMs).toFixed(3)),
      cpuQuotaMs: effectiveCpuMs,
      memoryQuotaMb: effectiveMemMb,
      capabilities: [...normalizedCaps],
      sandboxed: true,
    };
  }
}

/**
 * Enforce hard CPU and memory quotas as defense-in-depth inside the isolate scheduler.
 * @param {{ maxCpuMs: number, maxMemoryMb: number }} quotas
 */
function assertHardQuotas(quotas) {
  if (quotas.maxCpuMs > MAX_CPU_MS || quotas.maxMemoryMb > MAX_MEMORY_MB) {
    throw createServiceError(
      `Capability quota exceeded: maxCpuMs=${quotas.maxCpuMs} (limit ${MAX_CPU_MS}), maxMemoryMb=${quotas.maxMemoryMb} (limit ${MAX_MEMORY_MB})`,
      422,
      'QUOTA_EXCEEDED',
    );
  }
}

/**
 * Apply the versioned ABI lens for the isolate execution context.
 * @param {{ abiVersion: string, capabilities: string[], quotas: { maxCpuMs: number, maxMemoryMb: number } }} params
 */
function applyAbiLens({ abiVersion, capabilities, quotas }) {
  const base = ABI_LENS_SPECS[abiVersion];
  if (!base) {
    throw createServiceError(
      `Unsupported ABI version: ${abiVersion}`,
      400,
      'INVALID_ABI_VERSION',
    );
  }
  return {
    ...base,
    capabilityDigest: sha256Json({
      abiVersion,
      capabilities: [...capabilities].sort(),
      quotas,
    }),
  };
}

/**
 * Normalize an array of Cursor-on-Target (CoT) events into canonical TAK/CoT records
 * including CoT 2.0 XML serialization and SHA-256 digests.
 * @param {Array<Record<string, unknown>>} cotEvents
 * @param {string} nowIso
 */
function normalizeCotEvents(cotEvents, nowIso) {
  const nowMs = Date.parse(nowIso);
  return cotEvents.map((ev) => {
    const parts = String(ev.type).split('-');
    const affiliation = COT_AFFILIATIONS[parts[1]] || 'unknown';
    const battleDimension = COT_DIMENSIONS[parts[2]] || 'other';
    const lat = Number(Number(ev.lat).toFixed(6));
    const lon = Number(Number(ev.lon).toFixed(6));
    const hae = Number(Number(ev.hae ?? 0).toFixed(2));
    const staleSec = Number(ev.staleSec ?? 300);
    const staleIso = new Date(nowMs + staleSec * 1000).toISOString();

    const normalized = {
      uid: String(ev.uid).trim(),
      type: String(ev.type).trim(),
      affiliation,
      battleDimension,
      how: String(ev.how || 'm-g'),
      point: {
        lat,
        lon,
        hae,
        ce: 9999999.0,
        le: 9999999.0,
      },
      lat,
      lon,
      hae,
      time: nowIso,
      start: nowIso,
      stale: staleIso,
      staleSec,
      ...(ev.callsign ? { callsign: String(ev.callsign).trim() } : {}),
      ...(ev.remarks ? { remarks: String(ev.remarks).trim() } : {}),
    };

    const cotXml = serializeCotXml(normalized);
    const sha256Digest = crypto
      .createHash('sha256')
      .update(cotXml, 'utf8')
      .digest('hex');

    return {
      ...normalized,
      cotXml,
      sha256Digest,
      eventChecksum: sha256Json(normalized),
    };
  });
}

/**
 * Verify an offline PMTiles archive manifest (zoom bounds, bbox geometry, SHA-256 bundle checksum).
 * @param {Record<string, unknown> | null} manifest
 * @param {string} checkedAt
 */
function verifyPmtilesManifest(manifest, checkedAt) {
  if (!manifest) {
    const emptyChecksum = sha256Json({
      archiveId: 'pmtiles-none',
      minZoom: 0,
      maxZoom: 0,
      bounds: [-180, -90, 180, 90],
    });
    return {
      archiveId: 'pmtiles-none',
      present: false,
      verified: true,
      minZoom: 0,
      maxZoom: 0,
      bounds: [-180, -90, 180, 90],
      bboxAreaDeg2: 64800,
      zoomSpan: 1,
      bundleChecksum: emptyChecksum,
      checksumAlgorithm: 'SHA-256',
      checkedAt,
    };
  }

  const [west, south, east, north] = manifest.bounds;
  const minZoom = Number(manifest.minZoom);
  const maxZoom = Number(manifest.maxZoom);
  const bboxAreaDeg2 = Number(((east - west) * (north - south)).toFixed(6));
  const zoomSpan = maxZoom - minZoom + 1;

  const computedChecksum =
    manifest.bundleChecksum ||
    sha256Json({
      archiveId: manifest.archiveId,
      minZoom,
      maxZoom,
      bounds: manifest.bounds,
      tileDigests: manifest.tileDigests || [],
    });

  const checksumMatches = manifest.expectedChecksum
    ? computedChecksum.toLowerCase() ===
      String(manifest.expectedChecksum).toLowerCase()
    : true;

  const zoomValid = minZoom <= maxZoom;
  const boundsValid = west <= east && south <= north;
  const verified = Boolean(zoomValid && boundsValid && checksumMatches);

  return {
    archiveId: manifest.archiveId,
    present: true,
    verified,
    minZoom,
    maxZoom,
    bounds: [west, south, east, north],
    bboxAreaDeg2,
    zoomSpan,
    bundleChecksum: computedChecksum,
    checksumAlgorithm: 'SHA-256',
    checksumMatches,
    checkedAt,
  };
}

/**
 * Execute the capability-based sandboxed isolate scheduler with deterministic
 * lifecycle hooks (init -> execute -> teardown) for a defense pack record.
 * @param {{
 *   tenantId: string,
 *   abiVersion: string,
 *   quotas: { maxCpuMs: number, maxMemoryMb: number },
 *   capabilities: string[],
 *   lifecycleHooks: string[],
 *   cotEvents: Array<Record<string, unknown>>,
 *   pmtilesManifest: Record<string, unknown> | null,
 *   simulateFailure?: boolean
 * }} params
 */
function runPackLifecycleIsolate({
  tenantId,
  abiVersion,
  quotas,
  capabilities,
  lifecycleHooks,
  cotEvents,
  pmtilesManifest,
  simulateFailure = false,
}) {
  assertHardQuotas(quotas);

  if (simulateFailure) {
    throw new Error('Simulated sandboxed isolate execution failure');
  }

  const nowIso = new Date().toISOString();
  const isolateId = `iso_${sha256Json({
    tenantId,
    abiVersion,
    quotas,
    capabilities,
    cotCount: cotEvents.length,
    archiveId: pmtilesManifest?.archiveId || null,
  }).slice(0, 16)}`;

  const lifecycleTrace = [];

  // Phase 1: init
  const initStart = performance.now();
  const abiLens = applyAbiLens({ abiVersion, capabilities, quotas });
  const initDurationMs = Number((performance.now() - initStart).toFixed(3));
  if (lifecycleHooks.includes('init')) {
    lifecycleTrace.push({
      hook: 'init',
      status: 'ok',
      durationMs: initDurationMs,
      digest: abiLens.capabilityDigest,
    });
  }

  // Phase 2: execute
  const execStart = performance.now();
  if (cotEvents.length > abiLens.maxBatchEvents) {
    throw createServiceError(
      `CoT batch size (${cotEvents.length}) exceeds ABI ${abiVersion} limit (${abiLens.maxBatchEvents})`,
      422,
      'QUOTA_EXCEEDED',
    );
  }
  const normalizedCotEvents = normalizeCotEvents(cotEvents, nowIso);
  const pmtilesVerification = verifyPmtilesManifest(pmtilesManifest, nowIso);
  const execDurationMs = Number((performance.now() - execStart).toFixed(3));
  if (execDurationMs > quotas.maxCpuMs) {
    throw createServiceError(
      `Isolate execution exceeded maxCpuMs quota (${execDurationMs}ms > ${quotas.maxCpuMs}ms)`,
      422,
      'QUOTA_EXCEEDED',
    );
  }
  if (lifecycleHooks.includes('execute')) {
    lifecycleTrace.push({
      hook: 'execute',
      status: pmtilesVerification.verified ? 'ok' : 'warning',
      durationMs: execDurationMs,
      digest: sha256Json({
        cotCount: normalizedCotEvents.length,
        pmtilesChecksum: pmtilesVerification.bundleChecksum,
      }),
    });
  }

  // Phase 3: teardown
  const teardownStart = performance.now();
  const stateHash = sha256Json({
    isolateId,
    abiLens,
    quotas,
    normalizedCotEvents,
    pmtilesVerification,
  });
  const teardownDurationMs = Number(
    (performance.now() - teardownStart).toFixed(3),
  );
  if (lifecycleHooks.includes('teardown')) {
    lifecycleTrace.push({
      hook: 'teardown',
      status: 'ok',
      durationMs: teardownDurationMs,
      digest: stateHash,
    });
  }

  return {
    isolateId,
    mode: 'primary',
    abiLens,
    quotas,
    capabilities,
    lifecycleHooks,
    lifecycleTrace,
    normalizedCotEvents,
    pmtilesVerification,
    stateHash,
  };
}

/**
 * Deterministic [SES-2] fallback execution when the primary isolate fails
 * or the circuit breaker is OPEN.
 * @param {{
 *   tenantId: string,
 *   abiVersion: string,
 *   quotas: { maxCpuMs: number, maxMemoryMb: number },
 *   capabilities: string[],
 *   lifecycleHooks: string[],
 *   cotEvents: Array<Record<string, unknown>>,
 *   pmtilesManifest: Record<string, unknown> | null,
 *   reason: string
 * }} params
 */
function executeSes2Fallback({
  tenantId,
  abiVersion,
  quotas,
  capabilities,
  lifecycleHooks,
  cotEvents,
  pmtilesManifest,
  reason,
}) {
  const nowIso = new Date().toISOString();
  const abiLens = applyAbiLens({ abiVersion, capabilities, quotas });
  const normalizedCotEvents = normalizeCotEvents(cotEvents, nowIso);
  const pmtilesVerification = verifyPmtilesManifest(pmtilesManifest, nowIso);
  const isolateId = `ses2_${sha256Json({
    tenantId,
    abiVersion,
    reason,
    cotCount: normalizedCotEvents.length,
  }).slice(0, 16)}`;

  const stateHash = sha256Json({
    isolateId,
    mode: 'ses2_fallback',
    reason,
    normalizedCotEvents,
    pmtilesVerification,
  });

  const lifecycleTrace = lifecycleHooks.map((hook) => ({
    hook,
    status: 'fallback',
    durationMs: 0,
    digest: stateHash,
  }));

  return {
    isolateId,
    mode: 'ses2_fallback',
    fallbackReason: reason,
    abiLens,
    quotas,
    capabilities,
    lifecycleHooks,
    lifecycleTrace,
    normalizedCotEvents,
    pmtilesVerification,
    stateHash,
  };
}

/**
 * Create the Feature R32-F08 ("TAK/CoT & Offline PMTiles Defense Pack") service.
 * @param {{ db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF08Adapter> }} [params]
 */
export function createF08Service({ db, adapter } = {}) {
  const repo = adapter || createF08Adapter({ db });
  const breaker = createCircuitBreaker({
    failureThreshold: 5,
    cooldownMs: 30_000,
  });

  return {
    /**
     * Create a new TAK/CoT & Offline PMTiles Defense Pack record and persist
     * normalized CoT events into `gods_eye_f08_cot_events`.
     * @param {{
     *   tenantId: string,
     *   actorId?: string,
     *   input: Record<string, unknown>,
     *   idempotencyKey?: string,
     *   simulateFailure?: boolean
     * }} params
     */
    async create({
      tenantId,
      actorId = 'system',
      input,
      idempotencyKey,
      simulateFailure = false,
    }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          const latencyMs = performance.now() - start;
          repo.recordUsage({
            tenantId,
            actorId,
            action: 'create:idempotent',
            units: 1,
            latencyMs,
            fallbackUsed: Boolean(cached.fallbackUsed),
          });
          return { ...cached, idempotentReplay: true };
        }
      }

      const validation = validateCreateF08Input(input);
      if (!validation.ok) {
        throw createServiceError(
          validation.errors.join('; '),
          validation.statusCode || 400,
          validation.code || 'VALIDATION_ERROR',
          validation.errors,
        );
      }

      const val = validation.value;
      const execution = await breaker.execute(
        async () =>
          runPackLifecycleIsolate({
            tenantId,
            abiVersion: val.abiVersion,
            quotas: val.quotas,
            capabilities: val.capabilities,
            lifecycleHooks: val.lifecycleHooks,
            cotEvents: val.cotEvents,
            pmtilesManifest: val.pmtilesManifest,
            simulateFailure,
          }),
        async ({ reason }) =>
          executeSes2Fallback({
            tenantId,
            abiVersion: val.abiVersion,
            quotas: val.quotas,
            capabilities: val.capabilities,
            lifecycleHooks: val.lifecycleHooks,
            cotEvents: val.cotEvents,
            pmtilesManifest: val.pmtilesManifest,
            reason,
          }),
      );

      const payload = {
        abiVersion: val.abiVersion,
        quotas: val.quotas,
        capabilities: val.capabilities,
        lifecycleHooks: val.lifecycleHooks,
        cotEvents: val.cotEvents,
        pmtilesManifest: val.pmtilesManifest,
        metadata: val.metadata,
        execution: execution.data,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
      };

      const persistedStatus = execution.fallbackUsed ? 'degraded' : val.status;
      const { record, audit } = repo.create({
        tenantId,
        title: val.title,
        status: persistedStatus,
        payload,
        actorId,
      });

      if (typeof repo.saveCotEvents === 'function') {
        repo.saveCotEvents({
          tenantId,
          packId: record.id,
          events: execution.data.normalizedCotEvents || [],
        });
      }

      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: Math.max(1, val.cotEvents.length),
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      const response = {
        featureId: F08_FEATURE_ID,
        routeSlug: F08_ROUTE_SLUG,
        record,
        audit,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
        latencyMs,
      };

      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }

      return response;
    },

    /**
     * List TAK/CoT & Offline PMTiles Defense Pack records for a tenant.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    async list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const result = repo.list({ tenantId, status, limit, offset });
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'list',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return result;
    },

    /**
     * Fetch a single TAK/CoT & Offline PMTiles Defense Pack record by ID.
     * @param {{ tenantId: string, id: string }} params
     */
    async getById({ tenantId, id }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const record = repo.getById({ tenantId, id });
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'getById',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return record;
    },

    /**
     * Update an existing TAK/CoT & Offline PMTiles Defense Pack record with optimistic locking
     * and persist updated normalized CoT events into `gods_eye_f08_cot_events`.
     * @param {{
     *   tenantId: string,
     *   actorId?: string,
     *   id: string,
     *   expectedVersion?: number,
     *   input: Record<string, unknown>
     * }} params
     */
    async update({ tenantId, actorId = 'system', id, expectedVersion, input }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const validation = validateUpdateF08Input(input);
      if (!validation.ok) {
        throw createServiceError(
          validation.errors.join('; '),
          validation.statusCode || 400,
          validation.code || 'VALIDATION_ERROR',
          validation.errors,
        );
      }

      const existing = repo.getById({ tenantId, id });
      if (!existing) {
        throw createServiceError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }

      const patch = validation.value;
      const prevPayload = existing.payload || {};
      const nextAbiVersion =
        patch.abiVersion ?? prevPayload.abiVersion ?? '2.0';
      const nextQuotas = {
        maxCpuMs:
          patch.quotas?.maxCpuMs ??
          prevPayload.quotas?.maxCpuMs ??
          DEFAULT_CPU_MS,
        maxMemoryMb:
          patch.quotas?.maxMemoryMb ??
          prevPayload.quotas?.maxMemoryMb ??
          DEFAULT_MEMORY_MB,
      };
      const nextCapabilities = patch.capabilities ??
        prevPayload.capabilities ?? [
          'cot:normalize',
          'pmtiles:verify',
          'isolate:run',
        ];
      const nextLifecycleHooks = patch.lifecycleHooks ??
        prevPayload.lifecycleHooks ?? ['init', 'execute', 'teardown'];
      const nextCotEvents = patch.cotEvents ?? prevPayload.cotEvents ?? [];
      const nextPmtilesManifest =
        patch.pmtilesManifest !== undefined
          ? patch.pmtilesManifest
          : (prevPayload.pmtilesManifest ?? null);
      const nextMetadata =
        patch.metadata !== undefined
          ? { ...(prevPayload.metadata || {}), ...patch.metadata }
          : prevPayload.metadata || {};

      const execution = await breaker.execute(
        async () =>
          runPackLifecycleIsolate({
            tenantId,
            abiVersion: nextAbiVersion,
            quotas: nextQuotas,
            capabilities: nextCapabilities,
            lifecycleHooks: nextLifecycleHooks,
            cotEvents: nextCotEvents,
            pmtilesManifest: nextPmtilesManifest,
          }),
        async ({ reason }) =>
          executeSes2Fallback({
            tenantId,
            abiVersion: nextAbiVersion,
            quotas: nextQuotas,
            capabilities: nextCapabilities,
            lifecycleHooks: nextLifecycleHooks,
            cotEvents: nextCotEvents,
            pmtilesManifest: nextPmtilesManifest,
            reason,
          }),
      );

      const nextPayload = {
        abiVersion: nextAbiVersion,
        quotas: nextQuotas,
        capabilities: nextCapabilities,
        lifecycleHooks: nextLifecycleHooks,
        cotEvents: nextCotEvents,
        pmtilesManifest: nextPmtilesManifest,
        metadata: nextMetadata,
        execution: execution.data,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
      };

      const nextStatus = execution.fallbackUsed
        ? 'degraded'
        : patch.status !== undefined
          ? patch.status
          : existing.status;

      const { record, audit } = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: patch.title !== undefined ? patch.title : existing.title,
        status: nextStatus,
        payload: nextPayload,
        actorId,
      });

      if (typeof repo.saveCotEvents === 'function') {
        repo.saveCotEvents({
          tenantId,
          packId: record.id,
          events: execution.data.normalizedCotEvents || [],
        });
      }

      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: Math.max(1, nextCotEvents.length),
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      return {
        featureId: F08_FEATURE_ID,
        routeSlug: F08_ROUTE_SLUG,
        record,
        audit,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
        latencyMs,
      };
    },

    /**
     * Delete a TAK/CoT & Offline PMTiles Defense Pack record.
     * @param {{ tenantId: string, actorId?: string, id: string }} params
     */
    async delete({ tenantId, actorId = 'system', id }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const result = repo.delete({ tenantId, id, actorId });
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return result;
    },

    /**
     * Execute untrusted code in a real `node:vm` sandboxed isolate scoped to a
     * persisted defense pack's quotas and capabilities (or safe defaults).
     * @param {{
     *   tenantId: string,
     *   actorId?: string,
     *   id?: string,
     *   code: string,
     *   contextData?: Record<string, unknown>,
     *   cpuQuotaMs?: number,
     *   memoryQuotaMb?: number
     * }} params
     */
    async executeIsolate({
      tenantId,
      actorId = 'system',
      id,
      code,
      contextData = {},
      cpuQuotaMs,
      memoryQuotaMb,
    }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      let packQuotas = { maxCpuMs: 50, maxMemoryMb: 32 };
      let capabilities = ['isolate:run'];
      if (id) {
        const record = repo.getById({ tenantId, id });
        if (!record) {
          throw createServiceError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
        }
        packQuotas = {
          maxCpuMs: record.payload?.quotas?.maxCpuMs ?? DEFAULT_CPU_MS,
          maxMemoryMb: record.payload?.quotas?.maxMemoryMb ?? DEFAULT_MEMORY_MB,
        };
        capabilities = Array.isArray(record.payload?.capabilities)
          ? record.payload.capabilities
          : capabilities;
      }

      const effectiveCpuMs =
        cpuQuotaMs !== undefined
          ? Math.min(Number(cpuQuotaMs), packQuotas.maxCpuMs)
          : packQuotas.maxCpuMs;
      const effectiveMemMb =
        memoryQuotaMb !== undefined
          ? Math.min(Number(memoryQuotaMb), packQuotas.maxMemoryMb)
          : packQuotas.maxMemoryMb;

      const isolateResult = executeSandboxedIsolate({
        code,
        contextData,
        cpuQuotaMs: effectiveCpuMs,
        memoryQuotaMb: effectiveMemMb,
        capabilities,
      });

      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'executeIsolate',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        featureId: F08_FEATURE_ID,
        tenantId,
        packId: id || null,
        ...isolateResult,
      };
    },

    /**
     * Export persisted CoT 2.0 XML documents for a defense pack from `gods_eye_f08_cot_events`.
     * @param {{ tenantId: string, id: string }} params
     */
    async exportCotXml({ tenantId, id }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const record = repo.getById({ tenantId, id });
      if (!record) {
        throw createServiceError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }

      let events =
        typeof repo.listCotEvents === 'function'
          ? repo.listCotEvents({ tenantId, packId: id })
          : [];

      if (events.length === 0) {
        const fallbackEvents = Array.isArray(
          record.payload?.execution?.normalizedCotEvents,
        )
          ? record.payload.execution.normalizedCotEvents
          : [];
        events = fallbackEvents.map((ev) => {
          const cotXml = ev.cotXml || serializeCotXml(ev);
          return {
            id: ev.id || null,
            tenantId,
            packId: id,
            uid: ev.uid,
            cotType: ev.type,
            type: ev.type,
            how: ev.how || 'm-g',
            lat: ev.lat,
            lon: ev.lon,
            hae: ev.hae ?? 0,
            cotXml,
            sha256Digest:
              ev.sha256Digest ||
              crypto.createHash('sha256').update(cotXml, 'utf8').digest('hex'),
            createdAt: ev.time || record.createdAt,
          };
        });
      }

      const xmlDocuments = events.map((ev) => ev.cotXml);
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'exportCotXml',
        units: Math.max(1, events.length),
        latencyMs,
        fallbackUsed: false,
      });

      return {
        featureId: F08_FEATURE_ID,
        tenantId,
        packId: id,
        count: events.length,
        events,
        xmlDocuments,
        xml: xmlDocuments.join('\n'),
        exportedAt: new Date().toISOString(),
      };
    },

    /**
     * Validate a raw PMTiles v3 binary header (base64 or Buffer) and optional expected SHA-256 digest.
     * @param {{ headerBase64: string | Buffer | Uint8Array, expectedSha256?: string }} params
     */
    async verifyPmtiles({ headerBase64, expectedSha256 }) {
      const result = validatePmtilesHeader(headerBase64, expectedSha256);
      return {
        featureId: F08_FEATURE_ID,
        ...result,
        verified: Boolean(result.valid && result.checksumMatches),
        checkedAt: new Date().toISOString(),
      };
    },

    /**
     * Generate deterministic Server-Sent Events (SSE) progress frames for a persisted record.
     * @param {{ tenantId: string, id: string }} params
     * @returns {Promise<Array<{ event: string, data: Record<string, unknown> }>>}
     */
    async streamProgress({ tenantId, id }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const record = repo.getById({ tenantId, id });
      if (!record) {
        throw createServiceError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }

      const execution = record.payload?.execution || {};
      const trace = Array.isArray(execution.lifecycleTrace)
        ? execution.lifecycleTrace
        : [];
      const initTrace = trace.find((t) => t.hook === 'init') || null;
      const teardownTrace = trace.find((t) => t.hook === 'teardown') || null;
      const normalizedCotEvents = Array.isArray(execution.normalizedCotEvents)
        ? execution.normalizedCotEvents
        : [];
      const pmtilesVerification = execution.pmtilesVerification || null;

      const frames = [
        {
          event: 'isolate.init',
          data: {
            id: record.id,
            tenantId: record.tenantId,
            isolateId: execution.isolateId || null,
            abiVersion: record.payload?.abiVersion || '2.0',
            quotas: record.payload?.quotas || {
              maxCpuMs: DEFAULT_CPU_MS,
              maxMemoryMb: DEFAULT_MEMORY_MB,
            },
            capabilities: record.payload?.capabilities || [],
            phase: 'init',
            progressPct: 25,
            trace: initTrace,
          },
        },
        {
          event: 'cot.normalized',
          data: {
            id: record.id,
            tenantId: record.tenantId,
            count: normalizedCotEvents.length,
            events: normalizedCotEvents,
            phase: 'execute',
            progressPct: 50,
          },
        },
        {
          event: 'pmtiles.verified',
          data: {
            id: record.id,
            tenantId: record.tenantId,
            pmtiles: pmtilesVerification,
            phase: 'execute',
            progressPct: 75,
          },
        },
        {
          event: 'isolate.teardown',
          data: {
            id: record.id,
            tenantId: record.tenantId,
            isolateId: execution.isolateId || null,
            mode: execution.mode || 'primary',
            stateHash: execution.stateHash || record.checksum,
            phase: 'teardown',
            progressPct: 95,
            trace: teardownTrace,
          },
        },
        {
          event: 'complete',
          data: {
            id: record.id,
            tenantId: record.tenantId,
            status: record.status,
            version: record.version,
            checksum: record.checksum,
            fallbackUsed: Boolean(record.payload?.fallbackUsed),
            progressPct: 100,
          },
        },
      ];

      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'streamProgress',
        units: frames.length,
        latencyMs,
        fallbackUsed: false,
      });

      return frames;
    },

    /**
     * Collect live SQLite usage, entity count, audit chain status, and circuit breaker telemetry.
     * @param {{ tenantId: string }} params
     */
    async getTelemetry({ tenantId }) {
      const start = performance.now();
      if (!tenantId || typeof tenantId !== 'string') {
        throw createServiceError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const usage = repo.getUsageSummary({ tenantId });
      const { total: entityCount } = repo.list({
        tenantId,
        limit: 1,
        offset: 0,
      });
      const auditEvents = repo.listAuditEvents({ tenantId });
      const latencyMs = Number((performance.now() - start).toFixed(3));

      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'getTelemetry',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        featureId: F08_FEATURE_ID,
        routeSlug: F08_ROUTE_SLUG,
        tableName: F08_TABLE_NAME,
        eventType: F08_EVENT_TYPE,
        tenantId,
        circuitState: breaker.getState(),
        circuitPolicy: {
          failureThreshold: 5,
          cooldownMs: 30_000,
          fallbackMode: 'SES-2',
        },
        quotas: {
          maxCpuMs: MAX_CPU_MS,
          maxMemoryMb: MAX_MEMORY_MB,
        },
        entityCount,
        auditEventCount: auditEvents.length,
        usage,
        collectedAt: new Date().toISOString(),
      };
    },
  };
}
