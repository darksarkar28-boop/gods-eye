import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF41Adapter,
  F41_CONTRACT,
  F41_EVENT_TYPE,
} from './ais_dark_fleet_sts_transfer_detector_adapter.js';

const BREAKER_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;
const EARTH_RADIUS_KM = 6371.0;

function makeHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Number(
    (2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))).toFixed(
      3,
    ),
  );
}

function createCircuitBreaker() {
  const failuresByTenant = new Map();
  return {
    recordFailure(tenantId) {
      const now = Date.now();
      const list = (failuresByTenant.get(tenantId) || []).filter(
        (ts) => now - ts < BREAKER_WINDOW_MS,
      );
      list.push(now);
      failuresByTenant.set(tenantId, list);
    },
    recordSuccess(tenantId) {
      failuresByTenant.delete(tenantId);
    },
    isOpen(tenantId) {
      const now = Date.now();
      const list = (failuresByTenant.get(tenantId) || []).filter(
        (ts) => now - ts < BREAKER_WINDOW_MS,
      );
      failuresByTenant.set(tenantId, list);
      return list.length >= BREAKER_THRESHOLD;
    },
    state(tenantId) {
      return this.isOpen(tenantId) ? 'open' : 'closed';
    },
  };
}

function buildCloudEvent(tenantId, data) {
  return {
    specversion: '1.0',
    id: `ce_${crypto.randomBytes(8).toString('hex')}`,
    source: `urn:gods-eye:tenant:${tenantId}:r32-f41`,
    type: F41_EVENT_TYPE,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    data,
  };
}

/**
 * Layer 2 domain service for R32-F41 (AIS Dark-Fleet & STS-Transfer Detector).
 * Computes Haversine kinematic gaps, implied vessel speed in knots, ship-to-ship
 * proximity heuristics, OFAC/EU sanctions audit flags, and CloudEvents 1.0 envelopes.
 */
export function createF41Service({ db }) {
  const adapter = createF41Adapter(db);
  const breaker = createCircuitBreaker();

  return {
    contract: F41_CONTRACT,
    eventType: F41_EVENT_TYPE,

    list(tenantId, { limit = 50, status, offset = 0 } = {}) {
      return adapter.repo.list({ tenantId, limit, status, offset });
    },

    get(tenantId, id) {
      return adapter.repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input, { idempotencyKey } = {}) {
      if (idempotencyKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return { ...cached, idempotentReplay: true };
      }
      const title = String(input?.title || '').trim();
      if (!title) {
        throw makeHttpError(400, 'INVALID_TITLE', 'title is required');
      }
      const created = adapter.repo.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: {
          ...(input.payload || {}),
          mmsi: String(input.mmsi || input.payload?.mmsi || '000000000'),
          sanctionsList: input.sanctionsList || 'OFAC-EU',
          contract: F41_CONTRACT,
        },
      });
      const response = {
        ...created.record,
        auditChecksum: created.audit?.checksum || null,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'alert.created',
          id: created.record.id,
        }),
      };
      if (idempotencyKey) {
        adapter.repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    update(tenantId, actorId, id, input, { expectedVersion } = {}) {
      const existing = adapter.repo.getById({ tenantId, id });
      if (!existing) return null;
      const updated = adapter.repo.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title:
          input.title !== undefined ? String(input.title).trim() : undefined,
        status: input.status,
        payload: { ...(existing.payload || {}), ...(input.payload || {}) },
      });
      return {
        ...updated.record,
        auditChecksum: updated.audit?.checksum || null,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'alert.updated',
          id: updated.record.id,
          version: updated.record.version,
        }),
      };
    },

    remove(tenantId, id, actorId) {
      const deleted = adapter.repo.delete({ tenantId, id, actorId });
      if (deleted) {
        adapter.deleteDetectionsForAlert(tenantId, id);
      }
      return deleted;
    },

    detectGap(tenantId, actorId, input = {}) {
      const t0 = performance.now();
      const alertId = String(input.alertId || '').trim();
      const mmsi = String(input.mmsi || '').trim();
      if (!alertId || !mmsi) {
        throw makeHttpError(
          400,
          'INVALID_INPUT',
          'alertId and mmsi are required',
        );
      }
      const alert = adapter.repo.getById({ tenantId, id: alertId });
      if (!alert) {
        throw makeHttpError(404, 'NOT_FOUND', `Alert not found: ${alertId}`);
      }
      const gapMinutes = Number(input.gapMinutes ?? 0);
      if (!Number.isFinite(gapMinutes) || gapMinutes < 0) {
        throw makeHttpError(
          400,
          'INVALID_GAP',
          'gapMinutes must be a non-negative number',
        );
      }

      if (input.simulateFailure || breaker.isOpen(tenantId)) {
        if (input.simulateFailure) breaker.recordFailure(tenantId);
        const fallback = adapter.insertDetection(tenantId, {
          alertId,
          mmsi,
          peerMmsi: input.peerMmsi || null,
          gapMinutes,
          distanceKm: 0,
          impliedKnots: 0,
          stsSuspected: false,
          riskScore: 0.5,
          sanctionsMatch: Boolean(input.sanctionsMatch),
        });
        return {
          degraded: true,
          fallbackMode: 'ses-2-ais-dropout-weather-filter',
          circuitState: breaker.state(tenantId),
          detection: fallback,
          cloudEvent: buildCloudEvent(tenantId, {
            action: 'gap.fallback',
            alertId,
            mmsi,
          }),
        };
      }

      breaker.recordSuccess(tenantId);
      const fromLat = Number(input.fromLat ?? 0);
      const fromLon = Number(input.fromLon ?? 0);
      const toLat = Number(input.toLat ?? fromLat);
      const toLon = Number(input.toLon ?? fromLon);
      const distanceKm = haversineKm(fromLat, fromLon, toLat, toLon);
      const hours = gapMinutes > 0 ? gapMinutes / 60 : 1 / 60;
      const impliedKnots = Number((distanceKm / 1.852 / hours).toFixed(2));
      const peerDistanceKm =
        input.peerDistanceKm !== undefined
          ? Number(input.peerDistanceKm)
          : Infinity;
      const stsSuspected =
        Boolean(input.peerMmsi) && (peerDistanceKm <= 2.0 || gapMinutes >= 120);
      const sanctionsMatch = Boolean(input.sanctionsMatch);
      const rawRisk =
        (gapMinutes >= 120 ? 0.35 : gapMinutes >= 30 ? 0.15 : 0) +
        (impliedKnots >= 35 ? 0.25 : 0) +
        (stsSuspected ? 0.25 : 0) +
        (sanctionsMatch ? 0.25 : 0);
      const riskScore = Number(Math.min(1, rawRisk).toFixed(3));

      const detection = adapter.insertDetection(tenantId, {
        alertId,
        mmsi,
        peerMmsi: input.peerMmsi || null,
        gapMinutes,
        distanceKm,
        impliedKnots,
        stsSuspected,
        riskScore,
        sanctionsMatch,
      });

      const latencyMs = Number((performance.now() - t0).toFixed(3));
      return {
        degraded: false,
        circuitState: breaker.state(tenantId),
        latencyMs,
        detection,
        cloudEvent: buildCloudEvent(tenantId, {
          action: 'gap.detected',
          alertId,
          mmsi,
          stsSuspected,
          riskScore,
        }),
      };
    },

    listDetections(tenantId, alertId, limit = 50) {
      return adapter.listDetections(tenantId, alertId, limit);
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F41',
        contract: F41_CONTRACT,
        circuitState: breaker.state(tenantId),
        totalAlerts: adapter.repo.list({ tenantId, limit: 1000 }).length,
        totalDetections: adapter.countDetections(tenantId),
      };
    },
  };
}
