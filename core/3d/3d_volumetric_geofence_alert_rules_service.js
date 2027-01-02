import { performance } from 'node:perf_hooks';
import { createCircuitBreaker, sha256Json } from '../db/sqliteClient.js';
import { createF03Adapter } from './3d_volumetric_geofence_alert_rules_adapter.js';
import {
  F03_EVENT_TYPE,
  F03_FEATURE_ID,
  F03_ROUTE_SLUG,
  validateCreateF03Input,
  validateUpdateF03Input,
} from './3d_volumetric_geofence_alert_rules_schema.js';

const EARTH_RADIUS_METERS = 6_371_000;
const MAX_COMPACTED_ALERTS = 100;

/**
 * Compute great-circle Haversine distance in meters between two WGS-84 coordinates.
 * @param {number} lat1
 * @param {number} lon1
 * @param {number} lat2
 * @param {number} lon2
 * @returns {number}
 */
export function haversineDistanceMeters(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const rLat1 = toRad(lat1);
  const rLat2 = toRad(lat2);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const a =
    sinLat * sinLat + Math.cos(rLat1) * Math.cos(rLat2) * sinLon * sinLon;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return EARTH_RADIUS_METERS * c;
}

/**
 * Pure 3D volumetric containment check for cylinder and AABB geofences.
 * @param {{ geofence: Record<string, unknown>, point: { id?: string, lat: number, lon: number, altMeters?: number, alt?: number, timestamp?: string } }} params
 * @returns {{
 *   pointId: string | null,
 *   shape: string,
 *   inside: boolean,
 *   insideHorizontal: boolean,
 *   insideAltitude: boolean,
 *   horizontalDistanceMeters: number,
 *   altitudeMeters: number,
 *   minAltMeters: number,
 *   maxAltMeters: number,
 *   triggered: boolean,
 *   severity: string
 * }}
 */
export function evaluateVolumetricPoint({ geofence, point }) {
  const altMeters = point.altMeters !== undefined ? point.altMeters : point.alt;
  const minAltMeters = Number(geofence.minAltMeters ?? 0);
  const maxAltMeters = Number(geofence.maxAltMeters ?? 1000);
  const insideAltitude = altMeters >= minAltMeters && altMeters <= maxAltMeters;

  let insideHorizontal = false;
  let horizontalDistanceMeters = 0;

  if (geofence.shape === 'cylinder') {
    horizontalDistanceMeters = haversineDistanceMeters(
      Number(geofence.centerLat),
      Number(geofence.centerLon),
      Number(point.lat),
      Number(point.lon),
    );
    insideHorizontal =
      horizontalDistanceMeters <= Number(geofence.radiusMeters);
  } else if (geofence.shape === 'aabb') {
    const minLat = Number(geofence.minLat);
    const maxLat = Number(geofence.maxLat);
    const minLon = Number(geofence.minLon);
    const maxLon = Number(geofence.maxLon);
    insideHorizontal =
      point.lat >= minLat &&
      point.lat <= maxLat &&
      (minLon <= maxLon
        ? point.lon >= minLon && point.lon <= maxLon
        : point.lon >= minLon || point.lon <= maxLon);
    const centerLat = (minLat + maxLat) / 2;
    const centerLon = (minLon + maxLon + (minLon > maxLon ? 360 : 0)) / 2;
    horizontalDistanceMeters = haversineDistanceMeters(
      centerLat,
      centerLon,
      Number(point.lat),
      Number(point.lon),
    );
  } else {
    throw new Error(`Unsupported geofence shape: ${String(geofence.shape)}`);
  }

  const inside = insideHorizontal && insideAltitude;
  return {
    pointId: point.id || null,
    shape: String(geofence.shape),
    inside,
    insideHorizontal,
    insideAltitude,
    horizontalDistanceMeters: Number(horizontalDistanceMeters.toFixed(3)),
    altitudeMeters: altMeters,
    minAltMeters,
    maxAltMeters,
    triggered: inside,
    severity: inside ? String(geofence.severity || 'medium') : 'none',
  };
}

/**
 * Reconcile two vector clocks via conflict-free per-node max merge
 * with Lamport ordering and deterministic tie-break.
 * @param {Record<string, number>} baseClock
 * @param {Record<string, number>} incomingClock
 * @returns {{
 *   merged: Record<string, number>,
 *   lamportClock: number,
 *   relation: 'equal' | 'after' | 'before' | 'concurrent',
 *   tieBreakWinner: 'incoming' | 'base'
 * }}
 */
export function reconcileVectorClocks(baseClock = {}, incomingClock = {}) {
  const keys = Array.from(
    new Set([
      ...Object.keys(baseClock || {}),
      ...Object.keys(incomingClock || {}),
    ]),
  ).sort();

  const merged = {};
  let baseGreater = false;
  let incomingGreater = false;
  let baseLamport = 0;
  let incomingLamport = 0;
  let lamportClock = 0;

  for (const key of keys) {
    const baseVal = Number(baseClock?.[key] || 0);
    const incomingVal = Number(incomingClock?.[key] || 0);
    const maxVal = Math.max(baseVal, incomingVal);
    merged[key] = maxVal;
    baseLamport += baseVal;
    incomingLamport += incomingVal;
    lamportClock += maxVal;
    if (baseVal > incomingVal) baseGreater = true;
    if (incomingVal > baseVal) incomingGreater = true;
  }

  let relation = 'equal';
  if (incomingGreater && !baseGreater) {
    relation = 'after';
  } else if (baseGreater && !incomingGreater) {
    relation = 'before';
  } else if (baseGreater && incomingGreater) {
    relation = 'concurrent';
  }

  let tieBreakWinner = 'incoming';
  if (relation === 'before') {
    tieBreakWinner = 'base';
  } else if (relation === 'concurrent') {
    if (incomingLamport !== baseLamport) {
      tieBreakWinner = incomingLamport > baseLamport ? 'incoming' : 'base';
    } else {
      const incomingDigest = sha256Json(incomingClock || {});
      const baseDigest = sha256Json(baseClock || {});
      tieBreakWinner = incomingDigest >= baseDigest ? 'incoming' : 'base';
    }
  }

  return { merged, lamportClock, relation, tieBreakWinner };
}

/**
 * Deterministically compact geofence state, alerts, and vector clock into a canonical snapshot.
 * @param {{ geofence: Record<string, unknown>, vectorClock: Record<string, number>, alerts: Array<Record<string, unknown>>, version: number, fallbackUsed: boolean }} params
 * @returns {{
 *   version: number,
 *   shape: string,
 *   severity: string,
 *   lamportClock: number,
 *   vectorClock: Record<string, number>,
 *   triggeredCount: number,
 *   alerts: Array<Record<string, unknown>>,
 *   fallbackUsed: boolean,
 *   snapshotHash: string
 * }}
 */
export function compactGeofenceSnapshot({
  geofence,
  vectorClock,
  alerts,
  version,
  fallbackUsed,
}) {
  const sortedClock = {};
  let lamportClock = 0;
  for (const key of Object.keys(vectorClock || {}).sort()) {
    sortedClock[key] = vectorClock[key];
    lamportClock += Number(vectorClock[key] || 0);
  }

  const dedupedByPoint = new Map();
  for (const alert of alerts || []) {
    const key = String(alert.pointId ?? sha256Json(alert));
    dedupedByPoint.set(key, alert);
  }
  const compactedAlerts = Array.from(dedupedByPoint.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_COMPACTED_ALERTS)
    .map(([, alert]) => alert);

  const snapshotBody = {
    version,
    shape: String(geofence.shape),
    severity: String(geofence.severity || 'medium'),
    lamportClock,
    vectorClock: sortedClock,
    triggeredCount: compactedAlerts.length,
    alerts: compactedAlerts,
    fallbackUsed: Boolean(fallbackUsed),
  };

  return {
    ...snapshotBody,
    snapshotHash: sha256Json(snapshotBody),
  };
}

function createValidationError(errors) {
  const err = new Error(`Validation failed: ${errors.join('; ')}`);
  err.statusCode = 400;
  err.code = 'VALIDATION_ERROR';
  err.details = errors;
  return err;
}

function buildGeofenceFromInput(value) {
  const base = {
    shape: value.shape,
    minAltMeters: value.minAltMeters,
    maxAltMeters: value.maxAltMeters,
    severity: value.severity,
  };
  if (value.shape === 'cylinder') {
    return {
      ...base,
      centerLat: value.centerLat,
      centerLon: value.centerLon,
      radiusMeters: value.radiusMeters,
    };
  }
  return {
    ...base,
    minLat: value.minLat,
    maxLat: value.maxLat,
    minLon: value.minLon,
    maxLon: value.maxLon,
  };
}

function evaluateProbeBatch(
  geofence,
  probePoints,
  { degraded = false, fallbackReason = null } = {},
) {
  const evaluations = [];
  const alerts = [];

  for (let i = 0; i < probePoints.length; i += 1) {
    const point = probePoints[i];
    const result = evaluateVolumetricPoint({ geofence, point });
    evaluations.push(result);
    if (result.triggered) {
      alerts.push({
        alertId: sha256Json({
          pointId: result.pointId || `probe_${i}`,
          shape: result.shape,
          lat: point.lat,
          lon: point.lon,
          altMeters: result.altitudeMeters,
          severity: result.severity,
        }).slice(0, 16),
        pointId: result.pointId || `probe_${i}`,
        severity: result.severity,
        horizontalDistanceMeters: result.horizontalDistanceMeters,
        altitudeMeters: result.altitudeMeters,
        ...(degraded ? { fallbackMode: 'SES-2', fallbackReason } : {}),
      });
    }
  }

  return { evaluations, alerts };
}

/**
 * Create the Feature R32-F03 ("3D Volumetric Geofence & Alert Rules") service.
 * Persists all state in SQLite via the F03 adapter and enforces [SES-2] circuit-breaker fallback.
 * @param {{ db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF03Adapter> }} params
 */
export function createF03Service({ db, adapter } = {}) {
  const repo = adapter || createF03Adapter({ db });
  const circuitBreaker = createCircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 5_000,
  });

  return {
    featureId: F03_FEATURE_ID,
    routeSlug: F03_ROUTE_SLUG,
    eventType: F03_EVENT_TYPE,

    /**
     * Pure 3D volumetric containment check for a single point against a geofence.
     * @param {{ geofence: Record<string, unknown>, point: { id?: string, lat: number, lon: number, altMeters?: number, alt?: number, timestamp?: string } }} params
     */
    evaluatePoint({ geofence, point }) {
      return evaluateVolumetricPoint({ geofence, point });
    },

    /**
     * Create a new 3D volumetric geofence & alert rule, evaluating probe points,
     * merging vector clocks, compacting a deterministic snapshot, and persisting to SQLite.
     * @param {{ tenantId: string, actorId: string, input: Record<string, unknown>, idempotencyKey?: string, simulateFailure?: boolean }} params
     */
    async create({
      tenantId,
      actorId,
      input,
      idempotencyKey,
      simulateFailure = false,
    }) {
      const startedAt = performance.now();

      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          const latencyMs = Number((performance.now() - startedAt).toFixed(3));
          repo.recordUsage({
            tenantId,
            actorId,
            action: 'create_idempotent_hit',
            units: 1,
            latencyMs,
            fallbackUsed: Boolean(cached.fallbackUsed),
          });
          return { ...cached, idempotentReplay: true };
        }
      }

      const validation = validateCreateF03Input(input);
      if (!validation.ok) {
        throw createValidationError(validation.errors);
      }

      const valid = validation.value;
      const geofence = buildGeofenceFromInput(valid);
      const clockState = reconcileVectorClocks({}, valid.vectorClock);

      const execution = await circuitBreaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated 3D volumetric evaluation failure');
          }
          return evaluateProbeBatch(geofence, valid.probePoints);
        },
        async ({ reason }) =>
          evaluateProbeBatch(geofence, valid.probePoints, {
            degraded: true,
            fallbackReason: reason,
          }),
      );

      const snapshot = compactGeofenceSnapshot({
        geofence,
        vectorClock: clockState.merged,
        alerts: execution.data.alerts,
        version: 1,
        fallbackUsed: execution.fallbackUsed,
      });

      const payload = {
        geofence,
        vectorClock: clockState.merged,
        lamportClock: clockState.lamportClock,
        probePoints: valid.probePoints,
        evaluations: execution.data.evaluations,
        alerts: execution.data.alerts,
        snapshot,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
      };

      const { record, audit } = repo.create({
        tenantId,
        title: valid.title,
        status: valid.status,
        payload,
        actorId,
      });

      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: Math.max(1, valid.probePoints.length),
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      const response = {
        record,
        audit,
        alerts: execution.data.alerts,
        evaluations: execution.data.evaluations,
        vectorClock: clockState.merged,
        snapshot,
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
     * List 3D volumetric geofence rules for a tenant.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    async list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const startedAt = performance.now();
      const result = repo.list({ tenantId, status, limit, offset });
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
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
     * Retrieve a single 3D volumetric geofence rule by ID for a tenant.
     * @param {{ tenantId: string, id: string }} params
     */
    async getById({ tenantId, id }) {
      const startedAt = performance.now();
      const record = repo.getById({ tenantId, id });
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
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
     * Update an existing 3D volumetric geofence rule with vector-clock max-merge reconciliation,
     * probe re-evaluation, snapshot compaction, and optimistic locking.
     * @param {{ tenantId: string, actorId: string, id: string, expectedVersion?: number, input: Record<string, unknown> }} params
     */
    async update({ tenantId, actorId, id, expectedVersion, input }) {
      const startedAt = performance.now();

      const validation = validateUpdateF03Input(input);
      if (!validation.ok) {
        throw createValidationError(validation.errors);
      }

      const existing = repo.getById({ tenantId, id });
      if (!existing) {
        const err = new Error(`Entity not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }

      const patch = validation.value;
      const prevPayload = existing.payload || {};
      const prevGeofence = prevPayload.geofence || {};

      const mergedGeofenceCandidate = {
        ...prevGeofence,
        ...(patch.shape !== undefined ? { shape: patch.shape } : {}),
        ...(patch.centerLat !== undefined
          ? { centerLat: patch.centerLat }
          : {}),
        ...(patch.centerLon !== undefined
          ? { centerLon: patch.centerLon }
          : {}),
        ...(patch.radiusMeters !== undefined
          ? { radiusMeters: patch.radiusMeters }
          : {}),
        ...(patch.minLat !== undefined ? { minLat: patch.minLat } : {}),
        ...(patch.maxLat !== undefined ? { maxLat: patch.maxLat } : {}),
        ...(patch.minLon !== undefined ? { minLon: patch.minLon } : {}),
        ...(patch.maxLon !== undefined ? { maxLon: patch.maxLon } : {}),
        ...(patch.minAltMeters !== undefined
          ? { minAltMeters: patch.minAltMeters }
          : {}),
        ...(patch.maxAltMeters !== undefined
          ? { maxAltMeters: patch.maxAltMeters }
          : {}),
        ...(patch.severity !== undefined ? { severity: patch.severity } : {}),
      };

      const nextProbePoints =
        patch.probePoints !== undefined
          ? patch.probePoints
          : Array.isArray(prevPayload.probePoints)
            ? prevPayload.probePoints
            : [];

      const mergedValidation = validateCreateF03Input({
        title: patch.title !== undefined ? patch.title : existing.title,
        status: patch.status !== undefined ? patch.status : existing.status,
        ...mergedGeofenceCandidate,
        vectorClock: patch.vectorClock || prevPayload.vectorClock || {},
        probePoints: nextProbePoints,
      });
      if (!mergedValidation.ok) {
        throw createValidationError(mergedValidation.errors);
      }

      const nextGeofence = buildGeofenceFromInput(mergedValidation.value);
      const reconciliation = reconcileVectorClocks(
        prevPayload.vectorClock || {},
        patch.vectorClock || {},
      );

      const execution = await circuitBreaker.execute(
        async () => evaluateProbeBatch(nextGeofence, nextProbePoints),
        async ({ reason }) =>
          evaluateProbeBatch(nextGeofence, nextProbePoints, {
            degraded: true,
            fallbackReason: reason,
          }),
      );

      const nextVersion = existing.version + 1;
      const snapshot = compactGeofenceSnapshot({
        geofence: nextGeofence,
        vectorClock: reconciliation.merged,
        alerts: execution.data.alerts,
        version: nextVersion,
        fallbackUsed: execution.fallbackUsed,
      });

      const nextPayload = {
        geofence: nextGeofence,
        vectorClock: reconciliation.merged,
        lamportClock: reconciliation.lamportClock,
        reconciliation: {
          relation: reconciliation.relation,
          tieBreakWinner: reconciliation.tieBreakWinner,
        },
        probePoints: nextProbePoints,
        evaluations: execution.data.evaluations,
        alerts: execution.data.alerts,
        snapshot,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
      };

      const { record, audit } = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: patch.title !== undefined ? patch.title : existing.title,
        status: patch.status !== undefined ? patch.status : existing.status,
        payload: nextPayload,
        actorId,
      });

      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: Math.max(1, nextProbePoints.length),
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      return {
        record,
        audit,
        alerts: execution.data.alerts,
        evaluations: execution.data.evaluations,
        vectorClock: reconciliation.merged,
        reconciliation,
        snapshot,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
        latencyMs,
      };
    },

    /**
     * Delete a 3D volumetric geofence rule for a tenant.
     * @param {{ tenantId: string, actorId: string, id: string }} params
     */
    async delete({ tenantId, actorId, id, expectedVersion }) {
      const startedAt = performance.now();
      const result = repo.delete({ tenantId, id, actorId, expectedVersion });
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return { ...result, latencyMs };
    },

    /**
     * Return SQLite-backed usage, latency, audit count, and circuit breaker telemetry for a tenant.
     * @param {{ tenantId: string }} params
     */
    async getTelemetry({ tenantId }) {
      const usage = repo.getUsageSummary({ tenantId });
      const auditEvents = repo.listAuditEvents({ tenantId });
      return {
        featureId: F03_FEATURE_ID,
        routeSlug: F03_ROUTE_SLUG,
        eventType: F03_EVENT_TYPE,
        tenantId,
        circuitState: circuitBreaker.getState(),
        usage,
        auditEventCount: auditEvents.length,
      };
    },
  };
}
