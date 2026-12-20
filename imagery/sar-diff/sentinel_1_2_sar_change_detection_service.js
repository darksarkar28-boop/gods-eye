/**
 * R32-F45: Sentinel-1/2 & SAR Change-Detection — Service Layer
 * Contract: internal.core.v1
 * Event Type: com.aether.r32.sentinel_1_2_sar_change_detection.v1
 */

import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF45Adapter,
  F45_CONTRACT,
  F45_EVENT_TYPE,
  F45_TABLE,
} from './sentinel_1_2_sar_change_detection_adapter.js';

const VALID_SENSORS = new Set(['sentinel-1-sar', 'sentinel-2-eo']);
const CLOUD_FALLBACK_THRESHOLD = 40;
const CHANGE_DB_THRESHOLD = 3.0;
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;

function makeError(message, statusCode = 400, code = 'VALIDATION_ERROR') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function buildCloudEvent({
  tenantId,
  actorId,
  subject,
  action,
  data,
  checksum,
}) {
  return {
    specversion: '1.0',
    id: `evt_${crypto.randomUUID()}`,
    type: F45_EVENT_TYPE,
    source: '/imagery/sar-diff/r32-f45',
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    actorid: actorId,
    action,
    contract: F45_CONTRACT,
    checksum,
    data,
  };
}

/**
 * Sliding-window circuit breaker (5 failures within 30s).
 */
function createCircuitBreaker({
  failureThreshold = BREAKER_FAILURE_THRESHOLD,
  windowMs = BREAKER_WINDOW_MS,
} = {}) {
  let failures = [];
  let state = 'CLOSED';
  let openedAt = null;
  let totalTrips = 0;

  function prune(now = Date.now()) {
    failures = failures.filter((ts) => now - ts <= windowMs);
    if (state === 'OPEN' && openedAt !== null && now - openedAt >= windowMs) {
      state = 'HALF_OPEN';
    }
  }

  return {
    isOpen(now = Date.now()) {
      prune(now);
      return state === 'OPEN';
    },

    recordSuccess(now = Date.now()) {
      prune(now);
      if (state === 'HALF_OPEN') {
        failures = [];
        state = 'CLOSED';
        openedAt = null;
      }
    },

    recordFailure(now = Date.now()) {
      prune(now);
      failures.push(now);
      if (failures.length >= failureThreshold) {
        state = 'OPEN';
        openedAt = now;
        totalTrips += 1;
      }
    },

    snapshot(now = Date.now()) {
      prune(now);
      return {
        state,
        recentFailures: failures.length,
        failureThreshold,
        windowMs,
        totalTrips,
        openedAt: openedAt ? new Date(openedAt).toISOString() : null,
      };
    },
  };
}

function validateAnalyzeInput(input) {
  if (!input || typeof input !== 'object') {
    throw makeError('Request body must be a JSON object', 400, 'INVALID_BODY');
  }

  const detectionId = String(input.detectionId || '').trim();
  if (!detectionId) {
    throw makeError('detectionId is required', 400, 'MISSING_DETECTION_ID');
  }

  const stacItemId = String(input.stacItemId || '').trim();
  if (!stacItemId) {
    throw makeError('stacItemId is required', 400, 'MISSING_STAC_ITEM_ID');
  }

  const sensor = String(input.sensor || '').trim();
  if (!VALID_SENSORS.has(sensor)) {
    throw makeError(
      `Invalid sensor '${sensor}'. Must be one of: sentinel-1-sar, sentinel-2-eo`,
      400,
      'INVALID_SENSOR',
    );
  }

  const beforeDb = Number(input.beforeDb);
  const afterDb = Number(input.afterDb);
  if (!Number.isFinite(beforeDb)) {
    throw makeError(
      'beforeDb must be a finite number',
      400,
      'INVALID_BEFORE_DB',
    );
  }
  if (!Number.isFinite(afterDb)) {
    throw makeError('afterDb must be a finite number', 400, 'INVALID_AFTER_DB');
  }

  const cloudCoverPct =
    input.cloudCoverPct === undefined || input.cloudCoverPct === null
      ? 0
      : Number(input.cloudCoverPct);
  if (
    !Number.isFinite(cloudCoverPct) ||
    cloudCoverPct < 0 ||
    cloudCoverPct > 100
  ) {
    throw makeError(
      'cloudCoverPct must be a number between 0 and 100',
      400,
      'INVALID_CLOUD_COVER',
    );
  }

  return {
    detectionId,
    stacItemId,
    sensor,
    beforeDb,
    afterDb,
    cloudCoverPct,
    idempotencyKey: input.idempotencyKey
      ? String(input.idempotencyKey).trim()
      : null,
    simulateFailure: Boolean(input.simulateFailure),
  };
}

/**
 * Create the F45 Sentinel-1/2 & SAR Change-Detection service.
 * @param {{ db: object }} options
 */
export function createF45Service({ db }) {
  const adapter = createF45Adapter(db);
  const breaker = createCircuitBreaker();

  function formatRecordResponse({ tenantId, actorId, action, record, audit }) {
    const auditChecksum = audit?.checksum || sha256Json(record);
    const cloudEvent = buildCloudEvent({
      tenantId,
      actorId,
      subject: `${F45_TABLE}/${record.id}`,
      action,
      checksum: auditChecksum,
      data: record,
    });
    return {
      ...record,
      auditChecksum,
      cloudEvent,
    };
  }

  function create(tenantId, actorId, input = {}) {
    const idempotencyKey = input.idempotencyKey
      ? String(input.idempotencyKey).trim()
      : null;
    if (idempotencyKey) {
      const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
      if (cached) return cached;
    }

    const title = String(input.title || '').trim();
    if (!title) {
      throw makeError('title is required', 400, 'MISSING_TITLE');
    }

    const { record, audit } = adapter.create({
      tenantId,
      actorId,
      title,
      status: input.status || 'active',
      payload: input.payload ?? {},
    });

    const response = formatRecordResponse({
      tenantId,
      actorId,
      action: 'created',
      record,
      audit,
    });

    if (idempotencyKey) {
      adapter.saveIdempotent({ tenantId, idempotencyKey, response });
    }
    return response;
  }

  function getById(tenantId, id, actorId = 'system') {
    const record = adapter.getById({ tenantId, id });
    if (!record) {
      throw makeError(
        `SAR change detection '${id}' not found`,
        404,
        'NOT_FOUND',
      );
    }
    return formatRecordResponse({
      tenantId,
      actorId,
      action: 'read',
      record,
      audit: { checksum: sha256Json(record) },
    });
  }

  function list(tenantId, { status, limit = 50, offset = 0 } = {}) {
    return adapter.list({
      tenantId,
      status,
      limit: Math.max(1, Math.min(Number(limit) || 50, 500)),
      offset: Math.max(0, Number(offset) || 0),
    });
  }

  function update(tenantId, id, actorId, input = {}) {
    const result = adapter.update({
      tenantId,
      id,
      actorId,
      expectedVersion: input.expectedVersion,
      title: input.title,
      status: input.status,
      payload: input.payload,
    });

    if (!result || !result.record) {
      throw makeError(
        `SAR change detection '${id}' not found`,
        404,
        'NOT_FOUND',
      );
    }

    return formatRecordResponse({
      tenantId,
      actorId,
      action: 'updated',
      record: result.record,
      audit: result.audit,
    });
  }

  function remove(tenantId, id, actorId) {
    const deletedDiffs = adapter.deleteDiffsByDetection(tenantId, id);
    const result = adapter.delete({ tenantId, id, actorId });
    if (!result || (!result.record && !result.deleted)) {
      throw makeError(
        `SAR change detection '${id}' not found`,
        404,
        'NOT_FOUND',
      );
    }
    const baseRecord = result.record || {
      id,
      tenant_id: tenantId,
      status: 'deleted',
    };
    const response = formatRecordResponse({
      tenantId,
      actorId,
      action: 'deleted',
      record: { ...baseRecord, cascadedDiffsDeleted: deletedDiffs },
      audit: result.audit,
    });
    return response;
  }

  function analyzeChange(tenantId, actorId, input = {}) {
    const params = validateAnalyzeInput(input);

    if (params.idempotencyKey) {
      const cached = adapter.getIdempotent({
        tenantId,
        idempotencyKey: params.idempotencyKey,
      });
      if (cached) return cached;
    }

    const parent = adapter.getById({ tenantId, id: params.detectionId });
    if (!parent) {
      throw makeError(
        `Detection '${params.detectionId}' not found for tenant`,
        404,
        'DETECTION_NOT_FOUND',
      );
    }

    // Automatic cloud-cover fallback: Sentinel-2 EO -> Sentinel-1 SAR when cloudCoverPct >= 40
    let effectiveSensor = params.sensor;
    let sensorFallbackApplied = false;
    let fallbackReason = null;

    if (
      params.sensor === 'sentinel-2-eo' &&
      params.cloudCoverPct >= CLOUD_FALLBACK_THRESHOLD
    ) {
      effectiveSensor = 'sentinel-1-sar';
      sensorFallbackApplied = true;
      fallbackReason = `cloudCoverPct=${params.cloudCoverPct} >= ${CLOUD_FALLBACK_THRESHOLD}`;
    }

    const diffDb = Number((params.afterDb - params.beforeDb).toFixed(3));
    const absBefore = Math.abs(params.beforeDb);
    const rawAnomalyPct =
      absBefore > 0
        ? (Math.abs(diffDb) / absBefore) * 100
        : Math.abs(diffDb) * 100;
    const anomalyPct = Number(rawAnomalyPct.toFixed(2));
    const changeDetected = Math.abs(diffDb) >= CHANGE_DB_THRESHOLD;
    const analyzedAt = new Date().toISOString();
    const diffId = `diff_${crypto.randomUUID()}`;

    let ses2Fallback = false;
    let executionMode = 'PRIMARY';

    if (breaker.isOpen()) {
      ses2Fallback = true;
      executionMode = '[SES-2] FALLBACK';
    } else if (params.simulateFailure) {
      breaker.recordFailure();
      ses2Fallback = true;
      executionMode = '[SES-2] FALLBACK';
    } else {
      breaker.recordSuccess();
    }

    const checksum = sha256Json({
      id: diffId,
      tenantId,
      detectionId: params.detectionId,
      stacItemId: params.stacItemId,
      sensor: effectiveSensor,
      beforeDb: params.beforeDb,
      afterDb: params.afterDb,
      diffDb,
      anomalyPct,
      changeDetected,
      analyzedAt,
      executionMode,
    });

    const persisted = adapter.insertDiff({
      id: diffId,
      tenant_id: tenantId,
      detection_id: params.detectionId,
      stac_item_id: params.stacItemId,
      sensor: effectiveSensor,
      before_db: params.beforeDb,
      after_db: params.afterDb,
      diff_db: diffDb,
      anomaly_pct: anomalyPct,
      change_detected: changeDetected,
      checksum,
      analyzed_at: analyzedAt,
    });

    const payloadData = {
      id: persisted.id,
      detectionId: persisted.detection_id,
      stacItemId: persisted.stac_item_id,
      requestedSensor: params.sensor,
      sensor: persisted.sensor,
      sensorFallbackApplied,
      fallbackReason,
      cloudCoverPct: params.cloudCoverPct,
      beforeDb: persisted.before_db,
      afterDb: persisted.after_db,
      diffDb: persisted.diff_db,
      anomalyPct: persisted.anomaly_pct,
      changeDetected: persisted.change_detected,
      thresholdDb: CHANGE_DB_THRESHOLD,
      executionMode,
      ses2Fallback,
      checksum: persisted.checksum,
      analyzedAt: persisted.analyzed_at,
    };

    const cloudEvent = buildCloudEvent({
      tenantId,
      actorId,
      subject: `${F45_TABLE}/${params.detectionId}/diffs/${persisted.id}`,
      action: 'analyzed',
      checksum: persisted.checksum,
      data: payloadData,
    });

    if (params.idempotencyKey) {
      adapter.saveIdempotent({
        tenantId,
        idempotencyKey: params.idempotencyKey,
        response: cloudEvent,
      });
    }

    return cloudEvent;
  }

  function listDiffs(tenantId, detectionId, limit = 50) {
    return adapter.listDiffs(tenantId, detectionId, limit);
  }

  function getTelemetry(tenantId) {
    return {
      contract: F45_CONTRACT,
      eventType: F45_EVENT_TYPE,
      table: F45_TABLE,
      tenantId,
      cloudFallbackThresholdPct: CLOUD_FALLBACK_THRESHOLD,
      changeDbThreshold: CHANGE_DB_THRESHOLD,
      circuitBreaker: breaker.snapshot(),
      diffs: adapter.getDiffTelemetry(tenantId),
    };
  }

  return {
    create,
    getById,
    list,
    update,
    delete: remove,
    analyzeChange,
    listDiffs,
    getTelemetry,
    adapter,
  };
}
