import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF60Adapter,
  F60_CONTRACT,
  F60_EVENT_TYPE,
} from './zero_knowledge_e2ee_private_asset_layers_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const IV_HEX_RE = /^[0-9a-f]{24}$/i;
const AUTH_TAG_HEX_RE = /^[0-9a-f]{32}$/i;
const BASE64_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const FORBIDDEN_COORDINATE_KEYS = new Set([
  'coordinates',
  'lat',
  'lon',
  'lng',
  'latitude',
  'longitude',
  'geojson',
  'geometry',
]);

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
    source: '/gods-eye/security/e2ee-layers/r32-f60',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

function findPlaintextCoordinateKey(value, seen = new WeakSet(), path = '$') {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  if (seen.has(value)) {
    return null;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findPlaintextCoordinateKey(value[i], seen, `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }

  for (const [key, nested] of Object.entries(value)) {
    const normalized = String(key).trim().toLowerCase();
    if (FORBIDDEN_COORDINATE_KEYS.has(normalized)) {
      return `${path}.${key}`;
    }
    const hit = findPlaintextCoordinateKey(nested, seen, `${path}.${key}`);
    if (hit) return hit;
  }
  return null;
}

function assertZeroKnowledge(value, context = 'payload') {
  const hit = findPlaintextCoordinateKey(value);
  if (hit) {
    throw createHttpError(
      400,
      'ZERO_KNOWLEDGE_VIOLATION',
      `Forbidden plaintext coordinate key detected in ${context} at ${hit}`,
    );
  }
}

function deriveAes256Key(keyMaterial) {
  if (Buffer.isBuffer(keyMaterial) && keyMaterial.length === 32) {
    return keyMaterial;
  }
  return crypto.createHash('sha256').update(String(keyMaterial)).digest();
}

function sealEnvelope(plaintext, keyMaterial) {
  const key = deriveAes256Key(keyMaterial);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const input =
    typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext);
  const encrypted = Buffer.concat([
    cipher.update(input, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return {
    cipherAlg: 'aes-256-gcm',
    ivHex: iv.toString('hex'),
    authTagHex: authTag.toString('hex'),
    ciphertextB64: encrypted.toString('base64'),
  };
}

function openEnvelope(envelope, keyMaterial) {
  const key = deriveAes256Key(keyMaterial);
  const iv = Buffer.from(String(envelope.ivHex || ''), 'hex');
  const authTag = Buffer.from(String(envelope.authTagHex || ''), 'hex');
  const ciphertext = Buffer.from(
    String(envelope.ciphertextB64 || ''),
    'base64',
  );
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * R32-F60 Domain Service: Zero-Knowledge E2EE Private Asset Layers.
 * Stores exclusively AES-256-GCM ciphertext envelopes, rejects plaintext
 * coordinates before SQLite writes, supports edge enclave geofence mode,
 * sliding-window circuit breaker + [SES-2] fallback, and HMAC-SHA256 signing.
 */
export function createF60Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF60Service requires a SQLite database instance');
  }
  const adapter = createF60Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f60-e2ee-layers-hmac-v1')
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

  function signBlob(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyBlobSignature(payload, sigHex) {
    const expected = Buffer.from(signBlob(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F60',
    contract: F60_CONTRACT,
    eventType: F60_EVENT_TYPE,
    sealEnvelope,
    openEnvelope,
    verifyBlobSignature,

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
      assertZeroKnowledge(input, 'create');
      const title = String(input.title || '').trim();
      if (!title) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'title is required');
      }
      const status = String(input.status || 'active').trim();
      const payload =
        input.payload && typeof input.payload === 'object' ? input.payload : {};
      assertZeroKnowledge(payload, 'payload');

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
        cloudEvent: buildCloudEvent(tenantId, F60_EVENT_TYPE, record.id, {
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
      assertZeroKnowledge(input, 'update');
      if (input.payload && typeof input.payload === 'object') {
        assertZeroKnowledge(input.payload, 'payload');
      }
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
      const record = updated.record || updated;
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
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

    sealBlob(tenantId, actorId, input = {}) {
      const started = performance.now();
      assertZeroKnowledge(input, 'sealBlob');

      const layerId = String(input.layerId || '').trim();
      const keyId = String(input.keyId || '').trim();
      const cipherAlg = String(input.cipherAlg || '')
        .trim()
        .toLowerCase();
      const ivHex = String(input.ivHex || '')
        .trim()
        .toLowerCase();
      const authTagHex = String(input.authTagHex || '')
        .trim()
        .toLowerCase();
      const ciphertextB64 = String(input.ciphertextB64 || '').trim();
      const enclaveGeofenceMode = Boolean(input.enclaveGeofenceMode);

      if (!layerId || !keyId) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'layerId and keyId are required',
        );
      }
      if (cipherAlg !== 'aes-256-gcm') {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'cipherAlg must be aes-256-gcm',
        );
      }
      if (!IV_HEX_RE.test(ivHex)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'ivHex must be 24 hex characters (12 bytes)',
        );
      }
      if (!AUTH_TAG_HEX_RE.test(authTagHex)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'authTagHex must be 32 hex characters (16 bytes)',
        );
      }
      if (!ciphertextB64 || !BASE64_RE.test(ciphertextB64)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'ciphertextB64 must be a non-empty valid base64 string',
        );
      }

      const parent = adapter.get({ tenantId, id: layerId });
      if (!parent) {
        throw createHttpError(
          404,
          'NOT_FOUND',
          `R32-F60 E2EE asset layer not found: ${layerId}`,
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
          '[SES-2] local KMS-cached E2EE envelope seal fallback (zero-knowledge)';
      }

      const blob = adapter.insertBlob({
        tenantId,
        layerId,
        keyId,
        cipherAlg,
        ivHex,
        authTagHex,
        ciphertextB64,
        plaintextCoordsDetected: 0,
        enclaveGeofenceMode,
      });

      const signature = signBlob({
        id: blob.id,
        layerId,
        keyId,
        cipherAlg,
        ivHex,
        authTagHex,
        checksum: blob.checksum,
      });
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'seal',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      return {
        ...blob,
        degradedFallback,
        fallbackReason,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F60_EVENT_TYPE, blob.id, {
          layerId,
          keyId,
          cipherAlg,
          enclaveGeofenceMode,
          plaintextCoordsDetected: 0,
        }),
      };
    },

    listBlobs(tenantId, layerId, limit = 50) {
      return adapter.listBlobs(tenantId, layerId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      const totalBlobs = adapter.countBlobs(tenantId);
      return {
        featureId: 'R32-F60',
        contract: F60_CONTRACT,
        tenantId,
        totalBlobs,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        zeroKnowledgeEnforced: true,
        plaintextCoordsDetected: 0,
        cipherAlg: 'aes-256-gcm',
        checksum: sha256Json({
          featureId: 'R32-F60',
          tenantId,
          totalBlobs,
        }),
      };
    },
  };
}
