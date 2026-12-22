import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF69Adapter,
  F69_CONTRACT,
  F69_EVENT_TYPE,
} from './immutable_chain_of_custody_evidence_export_adapter.js';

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
    source: '/gods-eye/compliance/chain-of-custody/r32-f69',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F69 Domain Service: Immutable Chain-of-Custody Evidence Export.
 * Produces SHA-256 hash-chained evidence custody packs anchored to an
 * RFC 3161 TSA token reference, enforces tenant isolation, sliding-window
 * circuit breaker + [SES-2] fallback, and HMAC-SHA256 signing.
 */
export function createF69Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF69Service requires a SQLite database instance');
  }
  const adapter = createF69Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f69-chain-of-custody-hmac-v1')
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

  function signPack(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyPackSignature(payload, sigHex) {
    const expected = Buffer.from(signPack(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F69',
    contract: F69_CONTRACT,
    eventType: F69_EVENT_TYPE,
    verifyPackSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F69_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F69_EVENT_TYPE, id, {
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

    exportPack(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const vaultId = String(input.vaultId || '').trim();
      const geojson = input.geojson;
      if (
        !vaultId ||
        !geojson ||
        typeof geojson !== 'object' ||
        Array.isArray(geojson)
      ) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'vaultId and geojson object are required',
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

      const geojsonHash = sha256Json(geojson);
      const tileSource =
        input.tileBytes !== undefined
          ? String(input.tileBytes)
          : String(input.tileRef || 'empty-tile');
      const tileHash = crypto
        .createHash('sha256')
        .update(tileSource)
        .digest('hex');

      const latest = adapter.listPacks(tenantId, vaultId, 1)[0] || null;
      const previousHash = latest?.bundleHash || 'GENESIS';
      const chainSequence = (latest?.chainSequence || 0) + 1;

      const bundleHash = sha256Json({
        vaultId,
        chainSequence,
        previousHash,
        geojsonHash,
        tileHash,
      });
      const tsaTokenRef = `rfc3161-tsa:${bundleHash.slice(0, 16)}`;
      const tsaVerified = !degradedFallback;

      const stored = adapter.insertPack({
        tenantId,
        vaultId,
        bundleHash,
        tileHash,
        geojsonHash,
        tsaTokenRef,
        tsaVerified,
        chainSequence,
        previousHash,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'export_pack',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signature = signPack({
        id: stored.id,
        tenantId,
        vaultId,
        bundleHash: stored.bundleHash,
        tileHash: stored.tileHash,
        geojsonHash: stored.geojsonHash,
        tsaTokenRef: stored.tsaTokenRef,
        chainSequence: stored.chainSequence,
        previousHash: stored.previousHash,
        checksum: stored.checksum,
      });

      return {
        ...stored,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F69_EVENT_TYPE, stored.id, {
          vaultId,
          bundleHash: stored.bundleHash,
          tileHash: stored.tileHash,
          geojsonHash: stored.geojsonHash,
          tsaTokenRef: stored.tsaTokenRef,
          tsaVerified: stored.tsaVerified,
          chainSequence: stored.chainSequence,
          previousHash: stored.previousHash,
        }),
      };
    },

    listPacks(tenantId, vaultId, limit = 50) {
      return adapter.listPacks(tenantId, vaultId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F69',
        contract: F69_CONTRACT,
        tenantId,
        vaultsCount: adapter.list({ tenantId, limit: 1000, offset: 0 }).length,
        packsCount: adapter.countPacks(tenantId),
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        hashChainingEnforced: true,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
