import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  buildCloudEvent,
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F18_TABLE = 'gods_eye_security_audit_ledger_f18';
export const F18_CONTRACT = 'contracts.auth.rebac.grpc.v1';
export const F18_EVENT_TYPE =
  'com.aether.r32.r08_zero_knowledge_e2ee_sensitive_vault_mode.v1';

const VAULT_BLOBS_TABLE = 'gods_eye_f18_vault_blobs';
const ZANZIBAR_TUPLES_TABLE = 'gods_eye_f18_zanzibar_tuples';
const ZANZIBAR_CACHE_TTL_MS = 5_000;
const CB_FAILURE_THRESHOLD = 5;
const CB_WINDOW_MS = 30_000;
const CB_COOLDOWN_MS = 30_000;

const RELATION_IMPLICATIONS = {
  viewer: new Set(['viewer', 'editor', 'owner']),
  decrypt: new Set(['decrypt', 'owner']),
  editor: new Set(['editor', 'owner']),
  owner: new Set(['owner']),
};

/**
 * Create a sliding-window circuit breaker (5 failures within 30s) with [SES-2] fallback.
 * @param {{ failureThreshold?: number, windowMs?: number, cooldownMs?: number }} [options]
 */
function createSlidingWindowCircuitBreaker({
  failureThreshold = CB_FAILURE_THRESHOLD,
  windowMs = CB_WINDOW_MS,
  cooldownMs = CB_COOLDOWN_MS,
} = {}) {
  const failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
      failureTimestamps.shift();
    }
  };

  return {
    getState(nowMs = Date.now()) {
      prune(nowMs);
      if (openUntil > nowMs) return 'OPEN';
      if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
      if (failureTimestamps.length > 0) return 'DEGRADED';
      return 'CLOSED';
    },

    getFailureCount(nowMs = Date.now()) {
      prune(nowMs);
      return failureTimestamps.length;
    },

    async execute(primaryFn, fallbackFn, nowMs = Date.now()) {
      prune(nowMs);
      if (openUntil > nowMs) {
        const data = await fallbackFn({
          reason: 'circuit_open',
          circuitState: 'OPEN',
        });
        return {
          data,
          fallbackUsed: true,
          fallbackTag: '[SES-2]',
          circuitState: 'OPEN',
        };
      }
      try {
        const data = await primaryFn();
        failureTimestamps.length = 0;
        openUntil = 0;
        return {
          data,
          fallbackUsed: false,
          fallbackTag: null,
          circuitState: 'CLOSED',
        };
      } catch (err) {
        if (err?.statusCode === 403 && err?.crossTenantViolation) {
          throw err;
        }
        failureTimestamps.push(nowMs);
        prune(nowMs);
        if (failureTimestamps.length >= failureThreshold) {
          openUntil = nowMs + cooldownMs;
        }
        const nextState = openUntil > nowMs ? 'OPEN' : 'DEGRADED';
        const data = await fallbackFn({
          reason: err?.message || 'primary_failure',
          circuitState: nextState,
        });
        return {
          data,
          fallbackUsed: true,
          fallbackTag: '[SES-2]',
          circuitState: nextState,
        };
      }
    },

    reset() {
      failureTimestamps.length = 0;
      openUntil = 0;
    },
  };
}

/**
 * Derive a 32-byte AES-256 key from tenant salt and client passphrase.
 * Never persists the passphrase or derived key.
 * @param {string} tenantId
 * @param {string} clientPassphrase
 * @returns {Buffer}
 */
function deriveVaultKey(tenantId, clientPassphrase) {
  if (typeof clientPassphrase !== 'string' || clientPassphrase.length === 0) {
    const err = new Error('clientPassphrase is required');
    err.statusCode = 400;
    err.code = 'INVALID_PASSPHRASE';
    throw err;
  }
  const salt = `f18-zk-vault:${tenantId}`;
  return crypto.scryptSync(clientPassphrase, salt, 32, {
    N: 1024,
    r: 8,
    p: 1,
  });
}

/**
 * Compute SHA-256 hex fingerprint of a derived key buffer.
 * @param {Buffer} keyBuffer
 * @returns {string}
 */
function keyFingerprintHex(keyBuffer) {
  return crypto.createHash('sha256').update(keyBuffer).digest('hex');
}

/**
 * Create the F18 adapter backed by SQLite, AES-256-GCM zero-knowledge vault,
 * and Zanzibar ReBAC relationship graph with 5s tenant-scoped cache.
 * @param {{ db: import('node:sqlite').DatabaseSync }} config
 */
export function createF18Adapter({ db }) {
  if (!db) {
    throw new Error('createF18Adapter requires a SQLite db instance');
  }

  const repo = createSqliteRepository({
    db,
    tableName: F18_TABLE,
    featureId: 'R32-F18',
    eventType: F18_EVENT_TYPE,
  });

  const circuitBreaker = createSlidingWindowCircuitBreaker({
    failureThreshold: CB_FAILURE_THRESHOLD,
    windowMs: CB_WINDOW_MS,
    cooldownMs: CB_COOLDOWN_MS,
  });

  // Tenant-scoped 5s decision cache: key => { allowed, matchedPath, expiresAt }
  const zanzibarCache = new Map();

  const invalidateTenantCache = (tenantId) => {
    const prefix = `${tenantId}|`;
    for (const key of zanzibarCache.keys()) {
      if (key.startsWith(prefix)) {
        zanzibarCache.delete(key);
      }
    }
  };

  const getSatisfyingRelations = (relation) => {
    if (RELATION_IMPLICATIONS[relation]) {
      return RELATION_IMPLICATIONS[relation];
    }
    return new Set([relation]);
  };

  const hasTupleRelation = ({
    tenantId,
    resource,
    relation,
    subject,
    visited,
  }) => {
    const visitKey = `${resource}|${relation}|${subject}`;
    if (visited.has(visitKey)) {
      return null;
    }
    visited.add(visitKey);

    const satisfying = getSatisfyingRelations(relation);
    const rows = db
      .prepare(
        `SELECT resource, relation, subject
         FROM ${ZANZIBAR_TUPLES_TABLE}
         WHERE tenant_id = ? AND resource = ?`,
      )
      .all(tenantId, resource);

    // Direct match pass
    for (const row of rows) {
      if (satisfying.has(row.relation) && row.subject === subject) {
        return `${row.resource}#${row.relation}->${row.subject}`;
      }
    }

    // Transitive group/userset pass (e.g., group:eng#member)
    for (const row of rows) {
      if (!satisfying.has(row.relation)) continue;
      const hashIdx = row.subject.indexOf('#');
      if (hashIdx === -1) continue;
      const groupResource = row.subject.slice(0, hashIdx);
      const groupRelation = row.subject.slice(hashIdx + 1);
      if (!groupResource || !groupRelation) continue;
      const nestedPath = hasTupleRelation({
        tenantId,
        resource: groupResource,
        relation: groupRelation,
        subject,
        visited,
      });
      if (nestedPath) {
        return `${row.resource}#${row.relation}->${row.subject} | ${nestedPath}`;
      }
    }

    return null;
  };

  const writeZanzibarTuple = ({ tenantId, resource, relation, subject }) => {
    if (!tenantId || !resource || !relation || !subject) {
      const err = new Error(
        'tenantId, resource, relation, and subject are required',
      );
      err.statusCode = 400;
      err.code = 'INVALID_TUPLE';
      throw err;
    }

    const id = `zt_${crypto.randomUUID()}`;
    const now = new Date().toISOString();

    db.prepare(
      `INSERT OR IGNORE INTO ${ZANZIBAR_TUPLES_TABLE}
        (id, tenant_id, resource, relation, subject, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(id, tenantId, resource, relation, subject, now);

    invalidateTenantCache(tenantId);

    const row = db
      .prepare(
        `SELECT id, tenant_id, resource, relation, subject, created_at
         FROM ${ZANZIBAR_TUPLES_TABLE}
         WHERE tenant_id = ? AND resource = ? AND relation = ? AND subject = ?`,
      )
      .get(tenantId, resource, relation, subject);

    return {
      id: row.id,
      tenantId: row.tenant_id,
      resource: row.resource,
      relation: row.relation,
      subject: row.subject,
      createdAt: row.created_at,
    };
  };

  const listZanzibarTuples = (tenantId) => {
    const rows = db
      .prepare(
        `SELECT id, tenant_id, resource, relation, subject, created_at
         FROM ${ZANZIBAR_TUPLES_TABLE}
         WHERE tenant_id = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(tenantId);
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      resource: row.resource,
      relation: row.relation,
      subject: row.subject,
      createdAt: row.created_at,
    }));
  };

  const checkZanzibarPermission = async ({
    tenantId,
    resource,
    relation,
    subject,
    targetTenantId = null,
    simulateFailure = false,
  }) => {
    const startedAt = performance.now();

    if (targetTenantId && targetTenantId !== tenantId) {
      const err = new Error(
        `Cross-tenant access denied: caller tenant ${tenantId} cannot query ${targetTenantId}`,
      );
      err.statusCode = 403;
      err.code = 'CROSS_TENANT_IDOR';
      err.crossTenantViolation = true;
      throw err;
    }

    const result = await circuitBreaker.execute(
      async () => {
        if (simulateFailure) {
          const err = new Error('Simulated Zanzibar ReBAC failure');
          err.statusCode = 503;
          err.code = 'REBAC_UNAVAILABLE';
          throw err;
        }

        const nowMs = Date.now();
        const cacheKey = `${tenantId}|${resource}|${relation}|${subject}`;
        const cached = zanzibarCache.get(cacheKey);
        if (cached && cached.expiresAt > nowMs) {
          return {
            allowed: cached.allowed,
            matchedPath: cached.matchedPath,
            cacheHit: true,
          };
        }

        const matchedPath = hasTupleRelation({
          tenantId,
          resource,
          relation,
          subject,
          visited: new Set(),
        });
        const allowed = Boolean(matchedPath);
        zanzibarCache.set(cacheKey, {
          allowed,
          matchedPath,
          expiresAt: nowMs + ZANZIBAR_CACHE_TTL_MS,
        });

        return { allowed, matchedPath, cacheHit: false };
      },
      async ({ reason, circuitState }) => ({
        allowed: false,
        matchedPath: null,
        cacheHit: false,
        reason,
        circuitState,
      }),
    );

    const decisionLatencyMs = Number(
      (performance.now() - startedAt).toFixed(3),
    );
    return {
      tenantId,
      resource,
      relation,
      subject,
      allowed: Boolean(result.data.allowed),
      matchedPath: result.data.matchedPath || null,
      cacheHit: Boolean(result.data.cacheHit),
      fallbackUsed: result.fallbackUsed,
      fallbackTag: result.fallbackTag,
      circuitState: result.circuitState,
      decisionLatencyMs,
      contract: F18_CONTRACT,
    };
  };

  const sealSecret = ({
    tenantId,
    actorId,
    vaultKey,
    plaintext,
    clientPassphrase,
    zanzibarResource = '',
  }) => {
    if (!tenantId || !vaultKey) {
      const err = new Error('tenantId and vaultKey are required');
      err.statusCode = 400;
      err.code = 'INVALID_VAULT_REQUEST';
      throw err;
    }

    const keyBuffer = deriveVaultKey(tenantId, clientPassphrase);
    const keyFingerprint = keyFingerprintHex(keyBuffer);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
    const serializedPlaintext =
      typeof plaintext === 'string' ? plaintext : JSON.stringify(plaintext);
    const ciphertext = Buffer.concat([
      cipher.update(serializedPlaintext, 'utf8'),
      cipher.final(),
    ]);
    const tag = cipher.getAuthTag();

    const ivB64 = iv.toString('base64');
    const tagB64 = tag.toString('base64');
    const ciphertextB64 = ciphertext.toString('base64');
    const now = new Date().toISOString();
    const id = `vb_${crypto.randomUUID()}`;
    const safeResource = zanzibarResource ? String(zanzibarResource) : '';

    db.prepare(
      `INSERT INTO ${VAULT_BLOBS_TABLE}
        (id, tenant_id, vault_key, alg, iv_b64, tag_b64, ciphertext_b64, key_fingerprint, zanzibar_resource, version, created_by, created_at, updated_at)
       VALUES (?, ?, ?, 'AES-256-GCM', ?, ?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(tenant_id, vault_key) DO UPDATE SET
         alg = 'AES-256-GCM',
         iv_b64 = excluded.iv_b64,
         tag_b64 = excluded.tag_b64,
         ciphertext_b64 = excluded.ciphertext_b64,
         key_fingerprint = excluded.key_fingerprint,
         zanzibar_resource = excluded.zanzibar_resource,
         version = ${VAULT_BLOBS_TABLE}.version + 1,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      tenantId,
      vaultKey,
      ivB64,
      tagB64,
      ciphertextB64,
      keyFingerprint,
      safeResource,
      actorId || 'system',
      now,
      now,
    );

    const row = db
      .prepare(
        `SELECT id, tenant_id, vault_key, alg, iv_b64, tag_b64, ciphertext_b64,
                key_fingerprint, zanzibar_resource, version, created_by, created_at, updated_at
         FROM ${VAULT_BLOBS_TABLE}
         WHERE tenant_id = ? AND vault_key = ?`,
      )
      .get(tenantId, vaultKey);

    return {
      id: row.id,
      tenantId: row.tenant_id,
      vaultKey: row.vault_key,
      alg: row.alg,
      ivB64: row.iv_b64,
      tagB64: row.tag_b64,
      ciphertextB64: row.ciphertext_b64,
      keyFingerprint: row.key_fingerprint,
      zanzibarResource: row.zanzibar_resource,
      version: row.version,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

  const unsealSecret = async ({
    tenantId,
    actorId,
    vaultKey,
    clientPassphrase,
  }) => {
    const row = db
      .prepare(
        `SELECT id, tenant_id, vault_key, alg, iv_b64, tag_b64, ciphertext_b64,
                key_fingerprint, zanzibar_resource, version, created_by, created_at, updated_at
         FROM ${VAULT_BLOBS_TABLE}
         WHERE tenant_id = ? AND vault_key = ?`,
      )
      .get(tenantId, vaultKey);

    if (!row) {
      const err = new Error(`Vault secret not found: ${vaultKey}`);
      err.statusCode = 404;
      err.code = 'VAULT_NOT_FOUND';
      throw err;
    }

    let zanzibarCheck = null;
    if (row.zanzibar_resource) {
      zanzibarCheck = await checkZanzibarPermission({
        tenantId,
        resource: row.zanzibar_resource,
        relation: 'decrypt',
        subject: actorId,
      });
      if (!zanzibarCheck.allowed) {
        const err = new Error(
          `Zanzibar denied decrypt on ${row.zanzibar_resource} for ${actorId}`,
        );
        err.statusCode = 403;
        err.code = 'ZANZIBAR_DENIED';
        throw err;
      }
    }

    const keyBuffer = deriveVaultKey(tenantId, clientPassphrase);
    try {
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        keyBuffer,
        Buffer.from(row.iv_b64, 'base64'),
      );
      decipher.setAuthTag(Buffer.from(row.tag_b64, 'base64'));
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(row.ciphertext_b64, 'base64')),
        decipher.final(),
      ]);
      return {
        id: row.id,
        tenantId: row.tenant_id,
        vaultKey: row.vault_key,
        alg: row.alg,
        plaintext: decrypted.toString('utf8'),
        keyFingerprint: row.key_fingerprint,
        zanzibarResource: row.zanzibar_resource,
        version: row.version,
        decisionLatencyMs: zanzibarCheck ? zanzibarCheck.decisionLatencyMs : 0,
      };
    } catch {
      const err = new Error(
        'Failed to decrypt vault secret: invalid passphrase or tampered ciphertext/tag',
      );
      err.statusCode = 403;
      err.code = 'DECRYPTION_FAILED';
      throw err;
    }
  };

  const listVaultBlobs = (tenantId) => {
    const rows = db
      .prepare(
        `SELECT id, tenant_id, vault_key, alg, key_fingerprint, zanzibar_resource,
                version, created_by, created_at, updated_at
         FROM ${VAULT_BLOBS_TABLE}
         WHERE tenant_id = ?
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(tenantId);
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      vaultKey: row.vault_key,
      alg: row.alg,
      keyFingerprint: row.key_fingerprint,
      zanzibarResource: row.zanzibar_resource,
      version: row.version,
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  };

  const emitCloudEvent = ({ tenantId, subject, data }) =>
    buildCloudEvent({
      type: F18_EVENT_TYPE,
      source: '/gods-eye/r32-f18',
      subject,
      tenantId,
      data,
    });

  return {
    table: F18_TABLE,
    contract: F18_CONTRACT,
    eventType: F18_EVENT_TYPE,
    repo,
    circuitBreaker,
    emitCloudEvent,
    computeChecksum: sha256Json,
    // Primary CRUD on gods_eye_security_audit_ledger_f18
    getIdempotent: (params) => repo.getIdempotent(params),
    saveIdempotent: (params) => repo.saveIdempotent(params),
    recordUsage: (params) => repo.recordUsage(params),
    getUsageSummary: (params) => repo.getUsageSummary(params),
    create: (params) => repo.create(params),
    getById: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    delete: (params) => repo.delete(params),
    listAuditEvents: (params) => repo.listAuditEvents(params),
    // Zero-knowledge AES-256-GCM vault
    sealSecret,
    unsealSecret,
    listVaultBlobs,
    // Zanzibar ReBAC graph
    writeZanzibarTuple,
    listZanzibarTuples,
    checkZanzibarPermission,
    clearZanzibarCache: (tenantId) => {
      if (tenantId) {
        invalidateTenantCache(tenantId);
      } else {
        zanzibarCache.clear();
      }
    },
  };
}
