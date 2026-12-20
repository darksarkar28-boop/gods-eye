import crypto from 'node:crypto';
import { createF78Adapter, F78_CONTRACT, F78_EVENT_TYPE } from './p8_sentinel_unified_geo_osint_blueprint_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const REQUIRED_P8_MODULES = ['R22_SSO', 'R25_EMAIL', 'R42_GRAPH', 'R37_ANALYTICS', 'R03_WORKFLOW', 'R08_E2EE'];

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
    source: '/gods-eye/platform/p8-sentinel/r32-f78',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

export function createF78Service({ db, e2eeKey } = {}) {
  if (!db) throw new Error('createF78Service requires a SQLite database instance');
  const adapter = createF78Adapter(db);
  const derivedKey = crypto
    .createHash('sha256')
    .update(e2eeKey || process.env.GODS_EYE_E2EE_KEY || 'r32-f78-p8-sentinel-aes256gcm-v1')
    .digest();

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

  function encryptBlueprintState(obj) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', derivedKey, iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
    return {
      e2eeCiphertext: enc.toString('base64'),
      e2eeIv: iv.toString('base64'),
      e2eeTag: cipher.getAuthTag().toString('base64'),
    };
  }

  return {
    featureId: 'R32-F78',
    contract: F78_CONTRACT,
    eventType: F78_EVENT_TYPE,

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
        payload: input.payload || { modules: REQUIRED_P8_MODULES },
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
    syncBlueprint(tenantId, actorId, input = {}) {
      const now = Date.now();
      if (isCircuitOpen(now)) {
        throw createHttpError(503, 'CIRCUIT_OPEN', 'P8 Sentinel bus circuit breaker is open');
      }
      const blueprintId = String(input.blueprintId || 'p8-sentinel-default').trim();
      const modules = Array.isArray(input.modules) && input.modules.length > 0 ? input.modules : REQUIRED_P8_MODULES;
      const cloudOffline = Boolean(input.cloudOffline);
      if (input.simulateBusFailure) {
        recordCircuitFailure(now);
        throw createHttpError(502, 'P8_BUS_ERROR', 'CloudEvents r32.* bus failure');
      }
      const offlineFallbackMode = cloudOffline ? 'local_duckdb_pmtiles' : 'cloud_mesh_active';
      const matched = REQUIRED_P8_MODULES.filter((m) => modules.includes(m)).length;
      const parityPct = Number(((matched / REQUIRED_P8_MODULES.length) * 100).toFixed(2));
      const sealed = encryptBlueprintState({ tenantId, blueprintId, modules, offlineFallbackMode, parityPct });
      const syncRec = adapter.insertSync({
        tenantId,
        blueprintId,
        modules,
        offlineFallbackMode,
        ...sealed,
        parityPct,
      });
      return {
        ...syncRec,
        actorId,
        cloudEvent: buildCloudEvent(tenantId, 'r32.p8.sentinel.synced', blueprintId, syncRec),
      };
    },
    listSyncs(tenantId, blueprintId, limit = 50) {
      return adapter.listSyncs(tenantId, blueprintId, limit);
    },
    getTelemetry(tenantId) {
      const records = adapter.list({ tenantId, limit: 1000 });
      return {
        featureId: 'R32-F78',
        tenantId,
        totalRecords: records.length,
        totalSyncs: adapter.countSyncs(tenantId),
        circuitOpen: isCircuitOpen(Date.now()),
        requiredModules: REQUIRED_P8_MODULES,
      };
    },
  };
}
