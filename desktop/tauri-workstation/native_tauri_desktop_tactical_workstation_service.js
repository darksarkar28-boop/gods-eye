import crypto from 'node:crypto';
import {
  createF75Adapter,
  F75_CONTRACT,
  F75_EVENT_TYPE,
} from './native_tauri_desktop_tactical_workstation_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const MAX_DATASET_SIZE_GB = 64;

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
    source: '/gods-eye/desktop/tauri-workstation/r32-f75',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F75 Domain Service: Native Tauri Desktop Tactical Workstation.
 * Manages local DuckDB cache snapshots encrypted with AES-256-GCM, selects
 * GPU rendering backend (webgpu / angle_vulkan fallback), enforces a
 * sliding-window circuit breaker + [SES-2] fallback, and signs snapshots
 * with HMAC-SHA256.
 */
export function createF75Service({ db, hmacKey, cacheEncKey } = {}) {
  if (!db) {
    throw new Error('createF75Service requires a SQLite database instance');
  }
  const adapter = createF75Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f75-tauri-workstation-hmac-v1')
      .digest('hex');

  const derivedCacheKey = crypto
    .createHash('sha256')
    .update(
      cacheEncKey ||
        process.env.GODS_EYE_CACHE_ENC_KEY ||
        'r32-f75-tauri-workstation-aes256gcm-v1',
    )
    .digest();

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

  function encryptCacheMetadata(metadata) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', derivedCacheKey, iv);
    const plaintext = JSON.stringify(metadata);
    const encrypted = Buffer.concat([
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    return {
      encryptedCacheMeta: encrypted.toString('base64'),
      cacheIv: iv.toString('base64'),
      cacheAuthTag: authTag.toString('base64'),
    };
  }

  function signSnapshot(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifySnapshotSignature(payload, sigHex) {
    const expected = Buffer.from(signSnapshot(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F75',
    contract: F75_CONTRACT,
    eventType: F75_EVENT_TYPE,
    verifySnapshotSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F75_EVENT_TYPE, record.id, {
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

    list(tenantId, { limit = 50, offset = 0, status } = {}) {
      const items = adapter.list({ tenantId, limit, offset });
      if (status) {
        return items.filter((item) => item.status === status);
      }
      return items;
    },

    update(tenantId, actorId, id, input = {}, opts = {}) {
      const started = performance.now();
      const expectedVersion =
        opts.expectedVersion !== undefined
          ? opts.expectedVersion
          : input.expectedVersion;
      const existing = adapter.get({ tenantId, id });
      if (!existing) {
        return null;
      }
      const updated = adapter.update({
        tenantId,
        actorId,
        id,
        title:
          input.title !== undefined ? String(input.title).trim() : undefined,
        status:
          input.status !== undefined ? String(input.status).trim() : undefined,
        payload:
          input.payload && typeof input.payload === 'object'
            ? input.payload
            : undefined,
        expectedVersion,
      });
      if (!updated) {
        return null;
      }
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
      return {
        ...updated,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F75_EVENT_TYPE, id, {
          action: 'updated',
          id,
          version: updated.version,
        }),
      };
    },

    remove(tenantId, id, actorId = 'system') {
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

    createCacheSnapshot(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const workstationId = String(input.workstationId || '').trim();
      if (!workstationId) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'workstationId is required',
        );
      }
      const datasetSizeGb = Number(input.datasetSizeGb);
      if (
        !Number.isFinite(datasetSizeGb) ||
        datasetSizeGb <= 0 ||
        datasetSizeGb > MAX_DATASET_SIZE_GB
      ) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `datasetSizeGb must be > 0 and <= ${MAX_DATASET_SIZE_GB}`,
        );
      }

      let degradedFallback = false;
      let fallbackCode = null;
      if (input.simulateUpstreamFailure === true || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure === true) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackCode = 'SES-2';
      }

      const gpuBackend = input.gpuDriverFallback ? 'angle_vulkan' : 'webgpu';
      const cacheMetadata = {
        workstationId,
        datasetSizeGb,
        duckdbPath: String(input.duckdbPath || 'local://duckdb/ops.db'),
      };
      const { encryptedCacheMeta, cacheIv, cacheAuthTag } =
        encryptCacheMetadata(cacheMetadata);
      const offlineReplay60fps = true;

      const snapshot = adapter.insertSnapshot({
        tenantId,
        workstationId,
        datasetSizeGb,
        gpuBackend,
        encryptedCacheMeta,
        cacheIv,
        cacheAuthTag,
        offlineReplay60fps,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'create_cache_snapshot',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signature = signSnapshot({
        id: snapshot.id,
        tenantId,
        workstationId,
        datasetSizeGb,
        gpuBackend,
        encryptedCacheMeta: snapshot.encryptedCacheMeta,
        cacheIv: snapshot.cacheIv,
        cacheAuthTag: snapshot.cacheAuthTag,
        offlineReplay60fps: snapshot.offlineReplay60fps,
        checksum: snapshot.checksum,
      });

      return {
        ...snapshot,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F75_EVENT_TYPE, snapshot.id, {
          workstationId,
          datasetSizeGb,
          gpuBackend,
          offlineReplay60fps,
        }),
      };
    },

    listSnapshots(tenantId, workstationId, limit = 50) {
      return adapter.listSnapshots(tenantId, workstationId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F75',
        contract: F75_CONTRACT,
        tenantId,
        workstationsCount: adapter.list({ tenantId, limit: 1000, offset: 0 })
          .length,
        snapshotsCount: adapter.countSnapshots(tenantId),
        maxDatasetSizeGb: MAX_DATASET_SIZE_GB,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
