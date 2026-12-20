import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF55Adapter,
  F55_CONTRACT,
  F55_EVENT_TYPE,
} from './aviation_notam_tfr_airspace_closure_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;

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
    source: '/gods-eye/aviation/notam-tfr/r32-f55',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

function normalizeFl(token) {
  const raw = String(token || '')
    .trim()
    .toUpperCase();
  if (!raw) return null;
  if (raw === 'SFC' || raw === 'GND' || raw === 'MSL' || raw === 'SURFACE') {
    return 0;
  }
  if (raw === 'UNL' || raw === 'UNLIMITED') {
    return 999;
  }
  const flMatch = raw.match(/^FL\s*(\d{1,3})$/);
  if (flMatch) {
    return Number(flMatch[1]);
  }
  const numMatch = raw.match(/^(\d{1,3})$/);
  if (numMatch) {
    return Number(numMatch[1]);
  }
  return null;
}

function parseRawIcaoNotam(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return {
      firCode: null,
      lowerFl: null,
      upperFl: null,
      radiusNm: null,
      parsedOk: false,
      fallbackRawTooltip: true,
      plainSummary: '',
    };
  }

  let firCode = null;
  let lowerFl = null;
  let upperFl = null;
  let radiusNm = null;

  // Match Q-line: e.g. Q) EGTT/QRTCA/IV/BO/W/000/180/5130N00010W015
  const qLineMatch = text.match(/\bQ\)\s*([A-Z]{4})\/([^\n\r]+)/i);
  if (qLineMatch) {
    firCode = qLineMatch[1].toUpperCase();
    const parts = qLineMatch[2].split('/').map((p) => p.trim());
    if (parts.length >= 6) {
      const qLower = normalizeFl(parts[4]);
      const qUpper = normalizeFl(parts[5]);
      if (qLower !== null) lowerFl = qLower;
      if (qUpper !== null) upperFl = qUpper;
    }
    if (parts.length >= 7) {
      const coordRadiusMatch = parts[6].match(/(\d{3})$/);
      if (coordRadiusMatch) {
        radiusNm = Number(coordRadiusMatch[1]);
      }
    }
  }

  // Match F) / G) altitude bounds: e.g. F) SFC G) FL180
  const fMatch = text.match(
    /\bF\)\s*(SFC|GND|MSL|SURFACE|FL\s*\d{1,3}|\d{1,3})/i,
  );
  const gMatch = text.match(/\bG\)\s*(UNL|UNLIMITED|FL\s*\d{1,3}|\d{1,3})/i);
  if (fMatch && gMatch) {
    const fVal = normalizeFl(fMatch[1]);
    const gVal = normalizeFl(gMatch[1]);
    if (fVal !== null && gVal !== null) {
      if (lowerFl === null) lowerFl = fVal;
      if (upperFl === null) upperFl = gVal;
    }
  }

  // Fallback radius extraction from E) text if not in Q-line
  if (radiusNm === null) {
    const radiusMatch = text.match(
      /(?:RADIUS\s+(\d{1,3})\s*NM|(\d{1,3})\s*NM\s+RADIUS)/i,
    );
    if (radiusMatch) {
      radiusNm = Number(radiusMatch[1] || radiusMatch[2]);
    }
  }

  const hasValidQLine = Boolean(qLineMatch && firCode);
  const hasValidBounds = lowerFl !== null && upperFl !== null;

  if (!hasValidQLine && !hasValidBounds) {
    return {
      firCode: null,
      lowerFl: null,
      upperFl: null,
      radiusNm: null,
      parsedOk: false,
      fallbackRawTooltip: true,
      plainSummary: text,
    };
  }

  const safeLower = lowerFl ?? 0;
  const safeUpper = upperFl ?? 999;
  const safeRadius = radiusNm ?? 0;
  const firLabel = firCode ? `FIR ${firCode}` : 'Unassigned FIR';
  const lowerLabel =
    safeLower === 0 ? 'SFC' : `FL${String(safeLower).padStart(3, '0')}`;
  const upperLabel =
    safeUpper >= 999 ? 'UNL' : `FL${String(safeUpper).padStart(3, '0')}`;
  const radiusLabel = safeRadius > 0 ? `${safeRadius} NM radius` : 'point/area';

  return {
    firCode: firCode || 'UNKNOWN',
    lowerFl: safeLower,
    upperFl: safeUpper,
    radiusNm: safeRadius,
    parsedOk: true,
    fallbackRawTooltip: false,
    plainSummary: `Airspace restriction in ${firLabel}: ${lowerLabel} to ${upperLabel} (${radiusLabel}).`,
  };
}

/**
 * R32-F55 Domain Service: Aviation NOTAM, TFR & Airspace-Closure.
 * Parses raw ICAO NOTAM text into structured 3D exclusion volumes with graceful
 * raw-tooltip fallback, sliding-window circuit breaker + [SES-2] fallback,
 * HMAC-SHA256 attestation, CloudEvents 1.0, and immutable usage ledger logging.
 */
export function createF55Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF55Service requires a SQLite database instance');
  }
  const adapter = createF55Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f55-notam-tfr-hmac-v1')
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

  function signNotam(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyNotamSignature(payload, sigHex) {
    const expected = Buffer.from(signNotam(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F55',
    contract: F55_CONTRACT,
    eventType: F55_EVENT_TYPE,
    verifyNotamSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F55_EVENT_TYPE, record.id, {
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
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
      const record = updated.record || updated;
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

    parseNotam(tenantId, actorId, input = {}) {
      const started = performance.now();
      const airspaceId = String(input.airspaceId || '').trim();
      const notamId = String(input.notamId || '').trim();
      const rawText = String(input.rawText || '');

      if (!airspaceId || !notamId) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'airspaceId and notamId are required',
        );
      }

      const parent = adapter.get({ tenantId, id: airspaceId });
      if (!parent) {
        throw createHttpError(
          404,
          'NOT_FOUND',
          `R32-F55 airspace closure record not found: ${airspaceId}`,
        );
      }

      const now = Date.now();
      let degradedFallback = false;
      let fallbackReason = null;

      if (input.simulateUpstreamFailure || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackReason =
          '[SES-2] cached FIR NOTAM parser fallback active due to upstream failure';
      }

      const parsed = degradedFallback
        ? {
            firCode: null,
            lowerFl: null,
            upperFl: null,
            radiusNm: null,
            parsedOk: false,
            fallbackRawTooltip: true,
            plainSummary: rawText.trim() || fallbackReason,
          }
        : parseRawIcaoNotam(rawText);

      const saved = adapter.insertNotam({
        tenantId,
        airspaceId,
        notamId,
        firCode: parsed.firCode,
        lowerFl: parsed.lowerFl,
        upperFl: parsed.upperFl,
        radiusNm: parsed.radiusNm,
        parsedOk: parsed.parsedOk,
        fallbackRawTooltip: parsed.fallbackRawTooltip,
        plainSummary: parsed.plainSummary,
      });

      const exclusionVolume = parsed.parsedOk
        ? {
            firCode: parsed.firCode,
            lowerFl: parsed.lowerFl,
            upperFl: parsed.upperFl,
            radiusNm: parsed.radiusNm,
          }
        : null;

      const signature = signNotam({
        id: saved.id,
        airspaceId,
        notamId,
        firCode: parsed.firCode,
        lowerFl: parsed.lowerFl,
        upperFl: parsed.upperFl,
        radiusNm: parsed.radiusNm,
        parsedOk: parsed.parsedOk,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'parse_notam',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback || parsed.fallbackRawTooltip,
      });

      return {
        ...saved,
        exclusionVolume,
        degradedFallback,
        fallbackReason,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F55_EVENT_TYPE, saved.id, {
          airspaceId,
          notamId,
          firCode: parsed.firCode,
          parsedOk: parsed.parsedOk,
          fallbackRawTooltip: parsed.fallbackRawTooltip,
        }),
      };
    },

    listNotams(tenantId, airspaceId, limit = 50) {
      return adapter.listNotams(tenantId, airspaceId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      const totalNotams = adapter.countNotams(tenantId);
      return {
        featureId: 'R32-F55',
        contract: F55_CONTRACT,
        tenantId,
        totalNotams,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        checksum: sha256Json({
          featureId: 'R32-F55',
          tenantId,
          totalNotams,
        }),
      };
    },
  };
}
