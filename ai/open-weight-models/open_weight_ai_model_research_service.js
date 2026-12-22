import crypto from 'node:crypto';
import { createF79Adapter, F79_CONTRACT, F79_EVENT_TYPE } from './open_weight_ai_model_research_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const QUARANTINED_PATTERNS = [/yolo(v8|11|26)/i, /rf-detr[- ]plus/i, /llama[- ]?4/i];
const QUARANTINED_LICENSES = new Set(['AGPL-3.0', 'PML-1.0', 'LLAMA-4-EU-RESTRICTED']);
const TIER_COSTS = { budget_l4: 0.4, balanced_l40s: 0.65, enterprise_h100: 0.95 };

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
    source: '/gods-eye/ai/open-weight-models/r32-f79',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

export function createF79Service({ db, hmacKey } = {}) {
  if (!db) throw new Error('createF79Service requires a SQLite database instance');
  const adapter = createF79Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto.createHash('sha256').update('r32-f79-open-weight-models-hmac-v1').digest('hex');

  const circuitState = { failureTimestamps: [], openUntil: 0 };

  function isCircuitOpen(now) {
    circuitState.failureTimestamps = circuitState.failureTimestamps.filter((ts) => now - ts <= CIRCUIT_WINDOW_MS);
    return now < circuitState.openUntil;
  }

  function recordCircuitFailure(now) {
    circuitState.failureTimestamps.push(now);
    circuitState.failureTimestamps = circuitState.failureTimestamps.filter((ts) => now - ts <= CIRCUIT_WINDOW_MS);
    if (circuitState.failureTimestamps.length >= CIRCUIT_FAILURE_THRESHOLD) {
      circuitState.openUntil = now + CIRCUIT_WINDOW_MS;
    }
  }

  function signAttestation(payload) {
    return crypto.createHmac('sha256', signingKey).update(JSON.stringify(payload)).digest('hex');
  }

  return {
    featureId: 'R32-F79',
    contract: F79_CONTRACT,
    eventType: F79_EVENT_TYPE,

    create(tenantId, actorId, input = {}, opts = {}) {
      const idemKey = opts.idempotencyKey || input.idempotencyKey;
      if (idemKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey: idemKey });
        if (cached) return { ...cached, idempotentReplay: true };
      }
      const title = String(input.title || '').trim();
      if (title.length < 3 || title.length > 160) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'title must be 3-160 characters');
      }
      const created = adapter.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: input.payload || { modelName: input.modelName || 'RF-DETR-Large', weightLicense: 'Apache-2.0' },
        idempotencyKey: idemKey,
      });
      if (idemKey) adapter.repo.saveIdempotent({ tenantId, idempotencyKey: idemKey, response: created });
      return created;
    },
    get(tenantId, id) {
      return adapter.get({ tenantId, id });
    },
    list(tenantId, opts = {}) {
      return adapter.list({ tenantId, ...opts });
    },
    update(tenantId, actorId, id, input = {}, opts = {}) {
      return adapter.update({
        tenantId,
        actorId,
        id,
        title: input.title,
        status: input.status,
        payload: input.payload,
        expectedVersion: opts.expectedVersion ?? input.expectedVersion,
      });
    },
    remove(tenantId, id, actorId) {
      return adapter.remove({ tenantId, id, actorId });
    },
    auditModelLicense(tenantId, actorId, input = {}) {
      const now = Date.now();
      if (isCircuitOpen(now)) {
        throw createHttpError(503, 'CIRCUIT_OPEN', 'Model license audit circuit breaker is open');
      }
      if (input.simulateRegistryFailure) {
        recordCircuitFailure(now);
        throw createHttpError(502, 'MODEL_REGISTRY_ERROR', 'Model weight registry lookup failed');
      }
      const modelName = String(input.modelName || 'RF-DETR-Large').trim();
      const weightLicense = String(input.weightLicense || 'Apache-2.0').trim();
      const tierProfile = String(input.tierProfile || 'balanced_l40s').trim();
      const modelRecordId = String(input.modelRecordId || 'default-model-matrix').trim();

      const quarantined =
        QUARANTINED_LICENSES.has(weightLicense.toUpperCase()) ||
        QUARANTINED_PATTERNS.some((rx) => rx.test(modelName));
      if (quarantined) {
        throw createHttpError(422, 'LICENSE_QUARANTINED', `Model ${modelName} (${weightLicense}) is quarantined for commercial deployment`);
      }

      const estimatedCostUsd = TIER_COSTS[tierProfile] ?? 0.65;
      const attestationSig = signAttestation({ tenantId, modelRecordId, modelName, weightLicense, tierProfile, estimatedCostUsd });
      const audit = adapter.insertAudit({
        tenantId,
        modelRecordId,
        modelName,
        weightLicense,
        tierProfile,
        quarantined: false,
        estimatedCostUsd,
        attestationSig,
      });
      return {
        ...audit,
        actorId,
        cloudEvent: buildCloudEvent(tenantId, F79_EVENT_TYPE, modelRecordId, audit),
      };
    },
    listAudits(tenantId, modelRecordId, limit = 50) {
      return adapter.listAudits(tenantId, modelRecordId, limit);
    },
    getTelemetry(tenantId) {
      const records = adapter.list({ tenantId, limit: 1000 });
      return {
        featureId: 'R32-F79',
        tenantId,
        totalRecords: records.length,
        totalAudits: adapter.countAudits(tenantId),
        circuitOpen: isCircuitOpen(Date.now()),
        approvedLicenses: ['Apache-2.0'],
      };
    },
  };
}
