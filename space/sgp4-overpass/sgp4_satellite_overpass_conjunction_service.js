import crypto from 'node:crypto';
import {
  F44_CONTRACT,
  F44_EVENT_TYPE,
  F44_TABLE,
  createF44Adapter,
  sha256Json,
} from './sgp4_satellite_overpass_conjunction_adapter.js';

const EARTH_RADIUS_KM = 6378.137;
const EARTH_MU_KM3_S2 = 398600.4418;
const SECONDS_PER_DAY = 86400;
const STALE_TLE_THRESHOLD_DAYS = 7;

const CIRCUIT_MAX_FAILURES = 5;
const CIRCUIT_WINDOW_MS = 30_000;

function createHttpError(
  message,
  statusCode = 400,
  code = 'F44_VALIDATION_ERROR',
) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function classifyConjunctionRisk(missDistanceKm) {
  if (missDistanceKm < 1) return 'critical';
  if (missDistanceKm < 5) return 'high';
  if (missDistanceKm < 15) return 'medium';
  return 'low';
}

function validateTlePair(tleLine1, tleLine2) {
  const has1 =
    tleLine1 !== undefined && tleLine1 !== null && String(tleLine1).length > 0;
  const has2 =
    tleLine2 !== undefined && tleLine2 !== null && String(tleLine2).length > 0;

  if (!has1 && !has2) {
    return {
      provided: false,
      line1: null,
      line2: null,
      epochDate: null,
      meanMotionRevPerDay: null,
    };
  }

  if (has1 !== has2) {
    throw createHttpError(
      'Both tleLine1 and tleLine2 must be provided together',
      400,
      'F44_INVALID_TLE',
    );
  }

  const line1 = String(tleLine1).trim();
  const line2 = String(tleLine2).trim();

  if (line1.length !== 69 || !line1.startsWith('1 ')) {
    throw createHttpError(
      'tleLine1 must be 69 characters and start with "1 "',
      400,
      'F44_INVALID_TLE_LINE1',
    );
  }
  if (line2.length !== 69 || !line2.startsWith('2 ')) {
    throw createHttpError(
      'tleLine2 must be 69 characters and start with "2 "',
      400,
      'F44_INVALID_TLE_LINE2',
    );
  }

  let epochDate = null;
  const epochYearRaw = line1.slice(18, 20).trim();
  const epochDayRaw = line1.slice(20, 32).trim();
  const epochYearNum = Number(epochYearRaw);
  const epochDayNum = Number(epochDayRaw);
  if (
    Number.isFinite(epochYearNum) &&
    Number.isFinite(epochDayNum) &&
    epochDayNum >= 1 &&
    epochDayNum <= 367
  ) {
    const fullYear =
      epochYearNum >= 57 ? 1900 + epochYearNum : 2000 + epochYearNum;
    const baseMs = Date.UTC(fullYear, 0, 1);
    epochDate = new Date(baseMs + (epochDayNum - 1) * SECONDS_PER_DAY * 1000);
  }

  let meanMotionRevPerDay = null;
  const mmNum = Number(line2.slice(52, 63).trim());
  if (Number.isFinite(mmNum) && mmNum > 0) {
    meanMotionRevPerDay = mmNum;
  }

  return { provided: true, line1, line2, epochDate, meanMotionRevPerDay };
}

function deterministicUnit(seedObj) {
  const hex = sha256Json(seedObj).slice(0, 8);
  const intVal = parseInt(hex, 16);
  return intVal / 0xffffffff;
}

function buildCloudEvent({ tenantId, actorId, action, subject, data }) {
  const nowIso = new Date().toISOString();
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: `/gods-eye/space/sgp4-overpass/${tenantId}`,
    type: F44_EVENT_TYPE,
    subject,
    time: nowIso,
    datacontenttype: 'application/json',
    data: {
      contract: F44_CONTRACT,
      table: F44_TABLE,
      action,
      actorId,
      tenantId,
      ...data,
    },
  };
}

export function createF44Service({ db }) {
  const adapter = createF44Adapter(db);
  const failureTimestamps = [];

  function pruneFailures(nowMs = Date.now()) {
    const cutoff = nowMs - CIRCUIT_WINDOW_MS;
    while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
      failureTimestamps.shift();
    }
  }

  function recordFailure(nowMs = Date.now()) {
    pruneFailures(nowMs);
    failureTimestamps.push(nowMs);
  }

  function isCircuitOpen(nowMs = Date.now()) {
    pruneFailures(nowMs);
    return failureTimestamps.length >= CIRCUIT_MAX_FAILURES;
  }

  function getCircuitState(nowMs = Date.now()) {
    pruneFailures(nowMs);
    return {
      state:
        failureTimestamps.length >= CIRCUIT_MAX_FAILURES ? 'open' : 'closed',
      recentFailures: failureTimestamps.length,
      maxFailures: CIRCUIT_MAX_FAILURES,
      windowMs: CIRCUIT_WINDOW_MS,
    };
  }

  function flattenRecord(result, action, tenantId, actorId) {
    if (!result) return null;
    const record = result.record ?? result;
    const auditChecksum =
      result.audit?.checksum ??
      result.audit?.hash ??
      sha256Json({
        id: record.id,
        tenantId,
        action,
        version: record.version ?? 1,
      });
    const cloudEvent = buildCloudEvent({
      tenantId,
      actorId,
      action,
      subject: record.id,
      data: { recordId: record.id, status: record.status, auditChecksum },
    });
    return {
      ...record,
      auditChecksum,
      cloudEvent,
    };
  }

  function computeOrbitalMetrics({
    overpassId,
    noradId,
    secondaryNoradId,
    tle,
    input,
  }) {
    const now = new Date();
    const seedBase = {
      overpassId: String(overpassId),
      noradId: String(noradId),
      secondaryNoradId: secondaryNoradId ? String(secondaryNoradId) : null,
      tleLine1: tle.line1,
      tleLine2: tle.line2,
    };

    const meanMotion =
      tle.meanMotionRevPerDay ??
      Number(
        (12 + deterministicUnit({ ...seedBase, k: 'mm' }) * 3.8).toFixed(6),
      );
    const orbitalPeriodMin = Number((1440 / meanMotion).toFixed(2));

    const nRadPerSec = (meanMotion * 2 * Math.PI) / SECONDS_PER_DAY;
    const semiMajorAxisKm = Math.cbrt(
      EARTH_MU_KM3_S2 / (nRadPerSec * nRadPerSec),
    );
    const altitudeEstimateKm = Number(
      Math.max(160, semiMajorAxisKm - EARTH_RADIUS_KM).toFixed(2),
    );

    const missDistanceKm =
      input.missDistanceKm !== undefined &&
      Number.isFinite(Number(input.missDistanceKm))
        ? Number(Number(input.missDistanceKm).toFixed(3))
        : Number(
            (
              0.2 +
              deterministicUnit({ ...seedBase, k: 'miss' }) * 24.8
            ).toFixed(3),
          );

    const maxElevationDeg =
      input.maxElevationDeg !== undefined &&
      Number.isFinite(Number(input.maxElevationDeg))
        ? Number(Number(input.maxElevationDeg).toFixed(2))
        : Number(
            (5 + deterministicUnit({ ...seedBase, k: 'elev' }) * 85).toFixed(2),
          );

    const conjunctionRisk = classifyConjunctionRisk(missDistanceKm);

    const leadMinutes =
      5 + Math.floor(deterministicUnit({ ...seedBase, k: 'tca' }) * 120);
    const tcaIso =
      input.tcaIso && !Number.isNaN(Date.parse(input.tcaIso))
        ? new Date(input.tcaIso).toISOString()
        : new Date(now.getTime() + leadMinutes * 60_000).toISOString();

    let staleTleWarning = false;
    let tleAgeDays = null;
    if (tle.epochDate) {
      tleAgeDays = Number(
        (
          (now.getTime() - tle.epochDate.getTime()) /
          (SECONDS_PER_DAY * 1000)
        ).toFixed(2),
      );
      staleTleWarning = tleAgeDays > STALE_TLE_THRESHOLD_DAYS;
    } else if (input.staleTle === true) {
      staleTleWarning = true;
    }

    return {
      orbitalPeriodMin,
      altitudeEstimateKm,
      missDistanceKm,
      maxElevationDeg,
      conjunctionRisk,
      tcaIso,
      staleTleWarning,
      tleAgeDays,
    };
  }

  return {
    create(tenantId, actorId, input = {}) {
      if (!tenantId || !actorId) {
        throw createHttpError(
          'tenantId and actorId are required',
          401,
          'F44_UNAUTHORIZED',
        );
      }

      const idempotencyKey = input.idempotencyKey
        ? String(input.idempotencyKey)
        : null;
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }

      const title = input.title ? String(input.title).trim() : '';
      if (!title) {
        throw createHttpError('title is required', 400, 'F44_VALIDATION_ERROR');
      }

      const status = input.status ? String(input.status) : 'active';
      const payload =
        input.payload && typeof input.payload === 'object' ? input.payload : {};

      const created = adapter.create({
        tenantId,
        actorId,
        title,
        status,
        payload,
      });
      const response = flattenRecord(created, 'create', tenantId, actorId);

      if (idempotencyKey) {
        adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    getById(tenantId, id, actorId = 'system') {
      if (!tenantId) {
        throw createHttpError('tenantId is required', 401, 'F44_UNAUTHORIZED');
      }
      const record = adapter.getById({ tenantId, id });
      if (!record) return null;
      return flattenRecord({ record }, 'read', tenantId, actorId);
    },

    list(
      tenantId,
      { status, limit = 50, offset = 0 } = {},
      actorId = 'system',
    ) {
      if (!tenantId) {
        throw createHttpError('tenantId is required', 401, 'F44_UNAUTHORIZED');
      }
      const res = adapter.list({
        tenantId,
        status,
        limit: Math.max(1, Math.min(Number(limit) || 50, 200)),
        offset: Math.max(0, Number(offset) || 0),
      });
      const items = Array.isArray(res)
        ? res
        : (res?.items ?? res?.records ?? []);
      return items.map((record) =>
        flattenRecord({ record }, 'list', tenantId, actorId),
      );
    },

    update(tenantId, id, actorId, input = {}) {
      if (!tenantId || !actorId) {
        throw createHttpError(
          'tenantId and actorId are required',
          401,
          'F44_UNAUTHORIZED',
        );
      }
      const updated = adapter.update({
        tenantId,
        id,
        actorId,
        expectedVersion: input.expectedVersion,
        title: input.title,
        status: input.status,
        payload: input.payload,
      });
      if (!updated) return null;
      return flattenRecord(updated, 'update', tenantId, actorId);
    },

    delete(tenantId, id, actorId) {
      if (!tenantId || !actorId) {
        throw createHttpError(
          'tenantId and actorId are required',
          401,
          'F44_UNAUTHORIZED',
        );
      }
      const existing = adapter.getById({ tenantId, id });
      if (!existing) return null;

      const cascaded = adapter.deleteConjunctionEventsByOverpass({
        tenantId,
        overpassId: id,
      });
      const deleted = adapter.delete({ tenantId, id, actorId });
      const response = flattenRecord(
        deleted ?? { record: existing },
        'delete',
        tenantId,
        actorId,
      );
      return {
        ...response,
        cascadedConjunctionEventsDeleted: cascaded.deleted,
      };
    },

    screenConjunction(tenantId, actorId, input = {}) {
      if (!tenantId || !actorId) {
        throw createHttpError(
          'tenantId and actorId are required',
          401,
          'F44_UNAUTHORIZED',
        );
      }

      const overpassId = input.overpassId
        ? String(input.overpassId).trim()
        : '';
      if (!overpassId) {
        throw createHttpError(
          'overpassId is required',
          400,
          'F44_VALIDATION_ERROR',
        );
      }

      const noradId =
        input.noradId !== undefined && input.noradId !== null
          ? String(input.noradId).trim()
          : '';
      if (!noradId) {
        throw createHttpError(
          'noradId is required',
          400,
          'F44_VALIDATION_ERROR',
        );
      }

      const secondaryNoradId =
        input.secondaryNoradId !== undefined && input.secondaryNoradId !== null
          ? String(input.secondaryNoradId).trim() || null
          : null;

      const tle = validateTlePair(input.tleLine1, input.tleLine2);

      const idempotencyKey = input.idempotencyKey
        ? String(input.idempotencyKey)
        : null;
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }

      const computedAt = new Date().toISOString();
      const eventId = crypto.randomUUID();
      let metrics;
      let fallback = false;
      let fallbackTag = null;

      if (input.simulateFailure === true) {
        recordFailure();
      }

      if (isCircuitOpen() || input.simulateFailure === true) {
        fallback = true;
        fallbackTag = '[SES-2]';
        const fallbackMiss = Number(
          (
            5 +
            deterministicUnit({
              overpassId,
              noradId,
              secondaryNoradId,
              mode: 'SES-2',
            }) *
              20
          ).toFixed(3),
        );
        metrics = {
          orbitalPeriodMin: 95.0,
          altitudeEstimateKm: 520.0,
          missDistanceKm: fallbackMiss,
          maxElevationDeg: 45.0,
          conjunctionRisk: classifyConjunctionRisk(fallbackMiss),
          tcaIso: new Date(Date.now() + 30 * 60_000).toISOString(),
          staleTleWarning: true,
          tleAgeDays: null,
        };
      } else {
        try {
          metrics = computeOrbitalMetrics({
            overpassId,
            noradId,
            secondaryNoradId,
            tle,
            input,
          });
        } catch (err) {
          recordFailure();
          if (isCircuitOpen()) {
            fallback = true;
            fallbackTag = '[SES-2]';
            metrics = {
              orbitalPeriodMin: 95.0,
              altitudeEstimateKm: 520.0,
              missDistanceKm: 12.5,
              maxElevationDeg: 40.0,
              conjunctionRisk: classifyConjunctionRisk(12.5),
              tcaIso: new Date(Date.now() + 30 * 60_000).toISOString(),
              staleTleWarning: true,
              tleAgeDays: null,
            };
          } else {
            throw err;
          }
        }
      }

      const checksum = sha256Json({
        id: eventId,
        tenantId,
        overpassId,
        noradId,
        secondaryNoradId,
        ...metrics,
        fallback,
        fallbackTag,
        computedAt,
      });

      const persisted = adapter.insertConjunctionEvent({
        id: eventId,
        tenantId,
        overpassId,
        noradId,
        secondaryNoradId,
        tcaIso: metrics.tcaIso,
        missDistanceKm: metrics.missDistanceKm,
        maxElevationDeg: metrics.maxElevationDeg,
        conjunctionRisk: metrics.conjunctionRisk,
        checksum,
        computedAt,
      });

      const cloudEvent = buildCloudEvent({
        tenantId,
        actorId,
        action: 'screen_conjunction',
        subject: eventId,
        data: {
          ...persisted,
          orbitalPeriodMin: metrics.orbitalPeriodMin,
          altitudeEstimateKm: metrics.altitudeEstimateKm,
          staleTleWarning: metrics.staleTleWarning,
          tleAgeDays: metrics.tleAgeDays,
          fallback,
          fallbackTag,
          circuitBreaker: getCircuitState(),
        },
      });

      const response = {
        ...persisted,
        orbitalPeriodMin: metrics.orbitalPeriodMin,
        altitudeEstimateKm: metrics.altitudeEstimateKm,
        staleTleWarning: metrics.staleTleWarning,
        tleAgeDays: metrics.tleAgeDays,
        fallback,
        fallbackTag,
        circuitBreaker: getCircuitState(),
        auditChecksum: checksum,
        cloudEvent,
      };

      if (idempotencyKey) {
        adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    listConjunctions(tenantId, overpassId, limit = 50) {
      if (!tenantId) {
        throw createHttpError('tenantId is required', 401, 'F44_UNAUTHORIZED');
      }
      if (!overpassId) {
        throw createHttpError(
          'overpassId is required',
          400,
          'F44_VALIDATION_ERROR',
        );
      }
      return adapter.listConjunctionEvents({ tenantId, overpassId, limit });
    },

    getTelemetry(tenantId) {
      if (!tenantId) {
        throw createHttpError('tenantId is required', 401, 'F44_UNAUTHORIZED');
      }
      return {
        contract: F44_CONTRACT,
        table: F44_TABLE,
        eventType: F44_EVENT_TYPE,
        tenantId,
        overpassCount: adapter.countOverpasses({ tenantId }),
        conjunctionEventCount: adapter.countConjunctionEvents({ tenantId }),
        circuitBreaker: getCircuitState(),
        timestamp: new Date().toISOString(),
      };
    },
  };
}
