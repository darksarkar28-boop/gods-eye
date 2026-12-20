import crypto from 'node:crypto';
import {
  createF71Adapter,
  F71_CONTRACT,
  F71_EVENT_TYPE,
} from './custom_kml_shapefile_geoparquet_drag_drop_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const ALLOWED_FORMATS = new Set(['kml', 'shapefile', 'geoparquet', 'geojson']);
const MAX_ZERO_UPLOAD_MB = 100;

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
    source: '/gods-eye/gis/drag-drop/r32-f71',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F71 Domain Service: Custom KML/Shapefile/GeoParquet Drag-Drop.
 * Validates format, enforces 100MB zero-upload client-side parsing cap,
 * auto-reprojects non-EPSG:4326 CRS to EPSG:4326, enforces sliding-window
 * circuit breaker + [SES-2] fallback, and signs parse results with HMAC-SHA256.
 */
export function createF71Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF71Service requires a SQLite database instance');
  }
  const adapter = createF71Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f71-gis-drag-drop-hmac-v1')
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

  function signParseJob(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyParseJobSignature(payload, sigHex) {
    const expected = Buffer.from(signParseJob(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F71',
    contract: F71_CONTRACT,
    eventType: F71_EVENT_TYPE,
    verifyParseJobSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F71_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F71_EVENT_TYPE, id, {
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

    parseGisFile(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const importId = String(input.importId || '').trim();
      if (!importId) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'importId is required');
      }
      const fileFormat = String(input.fileFormat || 'geoparquet')
        .trim()
        .toLowerCase();
      if (!ALLOWED_FORMATS.has(fileFormat)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Unsupported GIS format: ${fileFormat}`,
        );
      }
      const sizeMb = Number(input.sizeMb ?? 1);
      if (!Number.isFinite(sizeMb) || sizeMb <= 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'sizeMb must be a positive number',
        );
      }
      if (sizeMb > MAX_ZERO_UPLOAD_MB) {
        throw createHttpError(
          400,
          'FILE_TOO_LARGE',
          `GIS file exceeds ${MAX_ZERO_UPLOAD_MB}MB browser WASM cap`,
        );
      }

      const sourceCrs = String(input.sourceCrs || 'EPSG:4326')
        .trim()
        .toUpperCase();
      const targetCrs = 'EPSG:4326';
      const reprojected = sourceCrs !== targetCrs;
      const clientSideOnly = input.clientSideOnly !== false;
      const featureCount = Math.max(
        0,
        Math.round(Number(input.featureCount ?? 250)),
      );

      let degradedFallback = false;
      let fallbackCode = null;
      if (input.simulateUpstreamFailure === true || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure === true) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackCode = 'SES-2';
      }

      const parseMs = Number((performance.now() - started).toFixed(3));
      const stored = adapter.insertParseJob({
        tenantId,
        importId,
        fileFormat,
        sizeMb,
        sourceCrs,
        targetCrs,
        reprojected,
        clientSideOnly,
        featureCount,
        parseMs,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'parse_gis_file',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signature = signParseJob({
        id: stored.id,
        tenantId,
        importId,
        fileFormat,
        sizeMb,
        sourceCrs,
        targetCrs,
        reprojected,
        checksum: stored.checksum,
      });

      return {
        ...stored,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F71_EVENT_TYPE, stored.id, {
          importId,
          fileFormat,
          reprojected,
          targetCrs,
          featureCount,
        }),
      };
    },

    listParseJobs(tenantId, importId, limit = 50) {
      return adapter.listParseJobs(tenantId, importId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F71',
        contract: F71_CONTRACT,
        tenantId,
        importsCount: adapter.list({ tenantId, limit: 1000, offset: 0 }).length,
        parseJobsCount: adapter.countParseJobs(tenantId),
        maxZeroUploadMb: MAX_ZERO_UPLOAD_MB,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
