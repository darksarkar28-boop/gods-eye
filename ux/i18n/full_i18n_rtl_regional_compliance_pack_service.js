import { gzipSync } from 'node:zlib';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  F33_TABLE,
  F33_CONTRACT,
  F33_EVENT_TYPE,
  createF33Adapter,
} from './full_i18n_rtl_regional_compliance_pack_adapter.js';

export { F33_TABLE, F33_CONTRACT, F33_EVENT_TYPE };

export const RTL_LANGS = Object.freeze(['ar', 'he', 'fa', 'ur']);

export const REGIONAL_FRAMEWORKS = Object.freeze({
  EU: 'GDPR',
  IN: 'DPDP',
  US: 'CCPA',
  JP: 'APPI',
  SA: 'PDPL',
});

const MAX_GZIP_BYTES = 15360;
const FALLBACK_LOCALE = 'en-US';
const COMPLEX_ICU_TYPES = new Set(['plural', 'select', 'selectordinal']);

function createHttpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Determine text direction ('rtl' or 'ltr') from a BCP-47 locale tag.
 * @param {string} locale
 * @returns {'rtl' | 'ltr'}
 */
export function detectDirection(locale) {
  const primary = String(locale || '')
    .trim()
    .toLowerCase()
    .split(/[-_]/)[0];
  return RTL_LANGS.includes(primary) ? 'rtl' : 'ltr';
}

/**
 * Validate balanced ICU braces and extract sorted unique placeholder names.
 * Throws a 400 error if braces are unbalanced.
 * @param {string} message
 * @returns {string[]}
 */
export function extractIcuVariables(message) {
  const text = String(message ?? '');
  const vars = new Set();
  const stack = [];

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const parent = stack[stack.length - 1];

    if (ch === '{') {
      if (parent && !parent.isBranch && parent.isComplex && !parent.inType) {
        parent.inBranch = true;
        stack.push({ isBranch: true });
      } else {
        stack.push({
          isBranch: false,
          inHeader: true,
          inType: false,
          isComplex: false,
          inBranch: false,
          header: '',
          typeBuf: '',
        });
      }
      continue;
    }

    if (ch === '}') {
      if (stack.length === 0) {
        throw createHttpError(
          400,
          `Unbalanced ICU braces: unexpected '}' at index ${i}`,
        );
      }
      const frame = stack.pop();
      if (frame.isBranch) {
        const nextParent = stack[stack.length - 1];
        if (nextParent) {
          nextParent.inBranch = false;
        }
      } else {
        const name = frame.header.trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
          vars.add(name);
        }
      }
      continue;
    }

    if (parent && !parent.isBranch) {
      if (parent.inHeader) {
        if (ch === ',') {
          parent.inHeader = false;
          parent.inType = true;
        } else {
          parent.header += ch;
        }
      } else if (parent.inType) {
        if (ch === ',') {
          parent.inType = false;
          if (COMPLEX_ICU_TYPES.has(parent.typeBuf.trim().toLowerCase())) {
            parent.isComplex = true;
          }
        } else {
          parent.typeBuf += ch;
        }
      }
    }
  }

  if (stack.length > 0) {
    throw createHttpError(400, 'Unbalanced ICU braces: missing closing brace');
  }

  return Array.from(vars).sort();
}

/**
 * Compile and validate a locale message bundle with real gzip sizing and SHA-256 checksum.
 * @param {{ locale: string, regionCode?: string, messages?: Record<string, string> }} params
 */
export function compileLocaleBundle({
  locale,
  regionCode = 'EU',
  messages = {},
}) {
  const normalizedLocale = String(locale || '').trim();
  if (!normalizedLocale) {
    throw createHttpError(400, 'locale is required');
  }

  const normalizedRegion = String(regionCode || '')
    .trim()
    .toUpperCase();
  const framework = REGIONAL_FRAMEWORKS[normalizedRegion];
  if (!framework) {
    throw createHttpError(
      400,
      `Unsupported regionCode: ${normalizedRegion}. Supported: ${Object.keys(REGIONAL_FRAMEWORKS).join(', ')}`,
    );
  }

  if (
    messages === null ||
    typeof messages !== 'object' ||
    Array.isArray(messages)
  ) {
    throw createHttpError(400, 'messages must be a JSON object');
  }

  const variableSet = new Set();
  const keys = Object.keys(messages).sort();
  for (const key of keys) {
    const vars = extractIcuVariables(messages[key]);
    for (const v of vars) {
      variableSet.add(v);
    }
  }

  const direction = detectDirection(normalizedLocale);
  const gzipBytes = gzipSync(
    Buffer.from(JSON.stringify(messages), 'utf8'),
  ).length;
  const slaMet = gzipBytes < MAX_GZIP_BYTES;
  const checksum = sha256Json({
    locale: normalizedLocale,
    direction,
    regionCode: normalizedRegion,
    framework,
    messages,
  });

  return {
    locale: normalizedLocale,
    direction,
    regionCode: normalizedRegion,
    framework,
    messageCount: keys.length,
    extractedVariables: Array.from(variableSet).sort(),
    gzipBytes,
    slaMet,
    checksum,
  };
}

function createSlidingWindowBreaker({
  failureThreshold = 5,
  windowMs = 30000,
} = {}) {
  const failureTimestamps = [];

  function prune(now) {
    const cutoff = now - windowMs;
    while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
      failureTimestamps.shift();
    }
  }

  function isOpen(now = Date.now()) {
    prune(now);
    return failureTimestamps.length >= failureThreshold;
  }

  return {
    isOpen,
    recordFailure(now = Date.now()) {
      prune(now);
      failureTimestamps.push(now);
    },
    recordSuccess() {
      failureTimestamps.length = 0;
    },
    snapshot(now = Date.now()) {
      prune(now);
      return {
        state: failureTimestamps.length >= failureThreshold ? 'OPEN' : 'CLOSED',
        failuresInWindow: failureTimestamps.length,
        failureThreshold,
        windowMs,
      };
    },
  };
}

/**
 * Create the Layer 2 domain service for R32-F33 (Full i18n, RTL & Regional Compliance Pack).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF33Service(db) {
  const adapter = createF33Adapter(db);
  const breaker = createSlidingWindowBreaker({
    failureThreshold: 5,
    windowMs: 30000,
  });

  return {
    list(tenantId, opts = {}) {
      return adapter.list({
        tenantId,
        status: opts.status,
        limit: opts.limit,
        offset: opts.offset,
      });
    },

    get(tenantId, id) {
      return adapter.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, opts = {}) {
      const title = String(input?.title || '').trim();
      if (!title) {
        throw createHttpError(400, 'title is required');
      }

      const idempotencyKey = opts.idempotencyKey ?? input.idempotencyKey;
      if (idempotencyKey) {
        const cached = adapter.checkIdempotency({ tenantId, idempotencyKey });
        if (cached) {
          return cached.response;
        }
      }

      const { record } = adapter.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: input.payload ?? {},
      });

      if (idempotencyKey) {
        adapter.saveIdempotency({
          tenantId,
          idempotencyKey,
          statusCode: 201,
          response: record,
        });
      }

      return record;
    },

    update(tenantId, actorId, id, patch = {}, opts = {}) {
      const expectedVersion = opts.expectedVersion ?? patch.expectedVersion;
      const result = adapter.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title: patch.title,
        status: patch.status,
        payload: patch.payload,
      });

      if (result.conflict) {
        const err = createHttpError(
          409,
          `Version conflict for bundle ${id} (currentVersion=${result.currentVersion})`,
        );
        err.currentVersion = result.currentVersion;
        throw err;
      }

      return result.record || null;
    },

    remove(tenantId, id, actorId) {
      const result = adapter.delete({ tenantId, id, actorId });
      return Boolean(result?.deleted);
    },

    publishLocalePack(
      tenantId,
      actorId,
      {
        locale,
        regionCode = 'EU',
        messages = {},
        policy = {},
        simulateFailure = false,
      } = {},
    ) {
      const normalizedLocale = String(locale || '').trim();
      if (!normalizedLocale) {
        throw createHttpError(400, 'locale is required');
      }

      const normalizedRegion = String(regionCode || '')
        .trim()
        .toUpperCase();
      if (!REGIONAL_FRAMEWORKS[normalizedRegion]) {
        throw createHttpError(
          400,
          `Unsupported regionCode: ${normalizedRegion}. Supported: ${Object.keys(REGIONAL_FRAMEWORKS).join(', ')}`,
        );
      }

      if (simulateFailure || breaker.isOpen()) {
        if (simulateFailure) {
          breaker.recordFailure();
        }
        const fallbackMessages = {
          fallback_notice: 'Serving default en-US LTR fallback bundle.',
        };
        const fallbackPolicy = {
          ...policy,
          fallbackLocale: FALLBACK_LOCALE,
          degradedReason: simulateFailure
            ? 'simulated_failure'
            : 'circuit_breaker_open',
          requestedLocale: normalizedLocale,
          publishedBy: actorId,
        };
        const compilation = compileLocaleBundle({
          locale: FALLBACK_LOCALE,
          regionCode: normalizedRegion,
          messages: fallbackMessages,
        });
        const profile = adapter.upsertComplianceProfile({
          tenantId,
          locale: compilation.locale,
          direction: compilation.direction,
          regionCode: compilation.regionCode,
          framework: compilation.framework,
          gzipBytes: compilation.gzipBytes,
          messages: fallbackMessages,
          policy: fallbackPolicy,
          checksum: compilation.checksum,
        });
        return { profile, compilation, degraded: true };
      }

      const compilation = compileLocaleBundle({
        locale: normalizedLocale,
        regionCode: normalizedRegion,
        messages,
      });
      breaker.recordSuccess();

      const profile = adapter.upsertComplianceProfile({
        tenantId,
        locale: compilation.locale,
        direction: compilation.direction,
        regionCode: compilation.regionCode,
        framework: compilation.framework,
        gzipBytes: compilation.gzipBytes,
        messages,
        policy: { ...policy, publishedBy: actorId },
        checksum: compilation.checksum,
      });

      return { profile, compilation, degraded: false };
    },

    listComplianceProfiles(tenantId, limit = 50) {
      return adapter.listComplianceProfiles({ tenantId, limit });
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F33',
        contract: F33_CONTRACT,
        circuitBreaker: breaker.snapshot(),
        profileCount: adapter.countComplianceProfiles(tenantId),
        maxGzipBytes: MAX_GZIP_BYTES,
      };
    },
  };
}
