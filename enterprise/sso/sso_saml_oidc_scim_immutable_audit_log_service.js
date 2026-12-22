import crypto from 'node:crypto';
import {
  F27_CONTRACT,
  F27_EVENT_TYPE,
  F27_TABLE,
  createF27Adapter,
} from './sso_saml_oidc_scim_immutable_audit_log_adapter.js';
import { canonicalJson, sha256Json } from '../../core/db/sqliteClient.js';

export { F27_TABLE, F27_CONTRACT, F27_EVENT_TYPE };

const ALLOWED_PROTOCOLS = new Set(['saml', 'oidc']);
const GENESIS_HASH = '0'.repeat(64);
const SCIM_PROPAGATION_SLA_MS = 50;

function createHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Sliding-window circuit breaker (5 failures within 30s window) with [SES-2] degraded state.
 */
function createSlidingWindowBreaker({
  failureThreshold = 5,
  windowMs = 30_000,
  cooldownMs = 30_000,
} = {}) {
  const failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
      failureTimestamps.shift();
    }
  };

  const getState = (nowMs = Date.now()) => {
    prune(nowMs);
    if (openUntil > nowMs) return 'OPEN';
    if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
    return failureTimestamps.length > 0 ? 'DEGRADED' : 'CLOSED';
  };

  return {
    getState,
    isOpen(nowMs = Date.now()) {
      return openUntil > nowMs;
    },
    recordSuccess() {
      failureTimestamps.length = 0;
      openUntil = 0;
    },
    recordFailure(nowMs = Date.now()) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openUntil = nowMs + cooldownMs;
      }
      return getState(nowMs);
    },
    snapshot(nowMs = Date.now()) {
      const state = getState(nowMs);
      return {
        state,
        failureThreshold,
        windowMs,
        cooldownMs,
        recentFailures: failureTimestamps.length,
        openUntil: openUntil > nowMs ? new Date(openUntil).toISOString() : null,
      };
    },
  };
}

function isValidHexDigest(hex) {
  return (
    typeof hex === 'string' &&
    hex.length > 0 &&
    hex.length % 2 === 0 &&
    /^[0-9a-fA-F]+$/.test(hex)
  );
}

/**
 * Layer 2 domain service for R32-F27 (SSO SAML/OIDC, SCIM & Immutable Audit Log).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ signingSecret?: string }} [options]
 */
export function createF27Service(db, { signingSecret } = {}) {
  const adapter = createF27Adapter(db);
  const { repo } = adapter;
  const effectiveSecret =
    signingSecret ||
    process.env.GODS_EYE_SIGNING_SECRET ||
    crypto.randomBytes(32).toString('hex');
  const breaker = createSlidingWindowBreaker({
    failureThreshold: 5,
    windowMs: 30_000,
    cooldownMs: 30_000,
  });

  const appendAuditEntry = (
    tenantId,
    { eventType, actorId = 'system', resourceId = 'f27', details = {} },
  ) => {
    const latest = adapter.getLatestAuditEntry({ tenantId });
    const seq = latest ? Number(latest.seq) + 1 : 1;
    const prevHash = latest ? latest.entry_hash : GENESIS_HASH;
    const createdAt = new Date().toISOString();
    const resolvedEventType = eventType || F27_EVENT_TYPE;
    const entryHash = sha256Json({
      tenantId,
      seq,
      eventType: resolvedEventType,
      actorId,
      resourceId,
      details,
      prevHash,
      createdAt,
    });

    return adapter.insertAuditEntry({
      id: crypto.randomUUID(),
      tenantId,
      seq,
      eventType: resolvedEventType,
      actorId,
      resourceId,
      detailsJson: JSON.stringify(details),
      prevHash,
      entryHash,
      createdAt,
    });
  };

  const verifyAuditChain = (tenantId) => {
    const entries = adapter.listAuditEntriesAsc({ tenantId });
    if (entries.length === 0) {
      return {
        valid: true,
        count: 0,
        headHash: GENESIS_HASH,
        brokenAtSeq: null,
      };
    }

    let expectedPrevHash = GENESIS_HASH;
    let expectedSeq = 1;
    let headHash = GENESIS_HASH;

    for (const entry of entries) {
      if (entry.seq !== expectedSeq || entry.prevHash !== expectedPrevHash) {
        return {
          valid: false,
          count: entries.length,
          headHash,
          brokenAtSeq: entry.seq,
        };
      }
      const recomputed = sha256Json({
        tenantId: entry.tenantId,
        seq: entry.seq,
        eventType: entry.eventType,
        actorId: entry.actorId,
        resourceId: entry.resourceId,
        details: entry.details,
        prevHash: entry.prevHash,
        createdAt: entry.createdAt,
      });
      if (recomputed !== entry.entryHash) {
        return {
          valid: false,
          count: entries.length,
          headHash,
          brokenAtSeq: entry.seq,
        };
      }
      expectedPrevHash = entry.entryHash;
      headHash = entry.entryHash;
      expectedSeq += 1;
    }

    return {
      valid: true,
      count: entries.length,
      headHash,
      brokenAtSeq: null,
    };
  };

  return {
    list(tenantId, opts = {}) {
      return repo.list({
        tenantId,
        status: opts.status ?? null,
        limit: opts.limit,
        offset: opts.offset,
      });
    },

    get(tenantId, id) {
      return repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, opts = {}) {
      const idempotencyKey = opts.idempotencyKey ?? input.idempotencyKey;
      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }

      if (typeof input.title !== 'string' || input.title.trim().length === 0) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'title is required and must be a non-empty string',
        );
      }

      const { record } = repo.create({
        tenantId,
        id: input.id,
        title: input.title.trim(),
        status: input.status || 'active',
        payload: input.payload || {},
        actorId,
      });

      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response: record });
      }
      return record;
    },

    update(tenantId, actorId, id, patch = {}, opts = {}) {
      const expectedVersion =
        opts.expectedVersion !== undefined
          ? opts.expectedVersion
          : patch.expectedVersion;

      const { record } = repo.update({
        tenantId,
        id,
        expectedVersion,
        title:
          patch.title !== undefined ? String(patch.title).trim() : undefined,
        status: patch.status,
        payload: patch.payload,
        actorId,
      });
      return record;
    },

    remove(tenantId, id, actorId = 'system') {
      adapter.deleteGroupTuples({ tenantId, groupId: id });
      return repo.delete({ tenantId, id, actorId });
    },

    registerSsoProvider(
      tenantId,
      actorId,
      {
        id = crypto.randomUUID(),
        protocol,
        issuer,
        audience,
        clientId,
        certPem = '',
        config = {},
        enabled = true,
      } = {},
    ) {
      const normalizedProtocol = String(protocol || '').toLowerCase();
      if (!ALLOWED_PROTOCOLS.has(normalizedProtocol)) {
        throw createHttpError(
          400,
          'INVALID_PROTOCOL',
          `protocol must be one of: saml, oidc (received: ${protocol})`,
        );
      }
      if (!issuer || !audience || !clientId) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'issuer, audience, and clientId are required',
        );
      }

      const certSha256 = crypto
        .createHash('sha256')
        .update(String(certPem), 'utf8')
        .digest('hex');
      const now = new Date().toISOString();

      const provider = adapter.upsertProvider({
        id,
        tenantId,
        protocol: normalizedProtocol,
        issuer: String(issuer),
        audience: String(audience),
        clientId: String(clientId),
        certSha256,
        configJson: JSON.stringify(config || {}),
        enabled,
        now,
      });

      const auditEntry = appendAuditEntry(tenantId, {
        eventType: `${F27_EVENT_TYPE}.sso_provider.registered`,
        actorId: actorId || 'system',
        resourceId: provider.id,
        details: {
          protocol: provider.protocol,
          issuer: provider.issuer,
          audience: provider.audience,
          clientId: provider.clientId,
          certSha256: provider.certSha256,
        },
      });

      return { ...provider, auditEntry };
    },

    verifySsoAssertion(
      tenantId,
      {
        providerId,
        assertionToken,
        signatureHex,
        simulateFailure = false,
      } = {},
    ) {
      const startMs = performance.now();

      if (breaker.isOpen()) {
        const latencyMs = Number((performance.now() - startMs).toFixed(3));
        const auditEntry = appendAuditEntry(tenantId, {
          eventType: `${F27_EVENT_TYPE}.sso_assertion.fallback`,
          actorId: 'sso-verifier',
          resourceId: String(providerId || 'unknown'),
          details: {
            reason: 'circuit_open',
            degraded: true,
            fallbackUsed: true,
            latencyMs,
          },
        });
        return {
          verified: false,
          statusCode: 503,
          providerId,
          reason: 'circuit_open',
          degraded: true,
          fallbackUsed: true,
          circuitState: breaker.getState(),
          latencyMs,
          auditEntry,
        };
      }

      if (simulateFailure) {
        const circuitState = breaker.recordFailure();
        const latencyMs = Number((performance.now() - startMs).toFixed(3));
        const auditEntry = appendAuditEntry(tenantId, {
          eventType: `${F27_EVENT_TYPE}.sso_assertion.degraded`,
          actorId: 'sso-verifier',
          resourceId: String(providerId || 'unknown'),
          details: {
            reason: 'idp_unavailable',
            degraded: true,
            fallbackUsed: true,
            circuitState,
            latencyMs,
          },
        });
        return {
          verified: false,
          statusCode: 503,
          providerId,
          reason: 'idp_unavailable',
          degraded: true,
          fallbackUsed: true,
          circuitState,
          latencyMs,
          auditEntry,
        };
      }

      const provider = adapter.getProvider({ tenantId, id: providerId });
      if (!provider || !provider.enabled) {
        const latencyMs = Number((performance.now() - startMs).toFixed(3));
        const auditEntry = appendAuditEntry(tenantId, {
          eventType: `${F27_EVENT_TYPE}.sso_assertion.rejected`,
          actorId: 'sso-verifier',
          resourceId: String(providerId || 'unknown'),
          details: { reason: 'provider_not_found_or_disabled', latencyMs },
        });
        return {
          verified: false,
          statusCode: 401,
          providerId,
          reason: 'provider_not_found_or_disabled',
          degraded: false,
          fallbackUsed: false,
          circuitState: breaker.getState(),
          latencyMs,
          auditEntry,
        };
      }

      const canonicalPayload = canonicalJson({
        tenantId,
        providerId,
        assertionToken: String(assertionToken ?? ''),
      });
      const expectedHex = crypto
        .createHmac('sha256', effectiveSecret)
        .update(canonicalPayload, 'utf8')
        .digest('hex');

      let verified = false;
      if (isValidHexDigest(signatureHex)) {
        const expectedBuf = Buffer.from(expectedHex, 'hex');
        const providedBuf = Buffer.from(signatureHex, 'hex');
        if (expectedBuf.length === providedBuf.length) {
          verified = crypto.timingSafeEqual(expectedBuf, providedBuf);
        }
      }

      if (verified) {
        breaker.recordSuccess();
      }

      const latencyMs = Number((performance.now() - startMs).toFixed(3));
      const auditEntry = appendAuditEntry(tenantId, {
        eventType: verified
          ? `${F27_EVENT_TYPE}.sso_assertion.verified`
          : `${F27_EVENT_TYPE}.sso_assertion.invalid_signature`,
        actorId: 'sso-verifier',
        resourceId: provider.id,
        details: {
          protocol: provider.protocol,
          verified,
          latencyMs,
        },
      });

      return {
        verified,
        statusCode: verified ? 200 : 401,
        providerId: provider.id,
        protocol: provider.protocol,
        reason: verified ? null : 'invalid_signature',
        degraded: false,
        fallbackUsed: false,
        circuitState: breaker.getState(),
        latencyMs,
        auditEntry,
      };
    },

    syncScimGroup(
      tenantId,
      actorId,
      { groupId, groupName, members = [], mappings = [] } = {},
    ) {
      if (!groupId || !groupName) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'groupId and groupName are required',
        );
      }

      const startMs = performance.now();
      const now = new Date().toISOString();
      const effectiveMappings =
        Array.isArray(mappings) && mappings.length > 0
          ? mappings
          : [{ objectType: 'group', objectId: groupId, relation: 'member' }];

      const tuplesToInsert = [];
      for (const memberId of members) {
        for (const mapping of effectiveMappings) {
          const objectType = mapping.objectType || 'group';
          const objectId = mapping.objectId || groupId;
          const relation = mapping.relation || 'member';
          tuplesToInsert.push({
            id: sha256Json({
              tenantId,
              groupId,
              memberId,
              objectType,
              objectId,
              relation,
            }).slice(0, 32),
            groupName,
            memberId: String(memberId),
            objectType: String(objectType),
            objectId: String(objectId),
            relation: String(relation),
            syncedAt: now,
          });
        }
      }

      const tuples = adapter.replaceGroupTuples({
        tenantId,
        groupId,
        tuples: tuplesToInsert,
      });

      const propagationMs = Number((performance.now() - startMs).toFixed(3));
      const slaMet = propagationMs < SCIM_PROPAGATION_SLA_MS;

      const auditEntry = appendAuditEntry(tenantId, {
        eventType: `${F27_EVENT_TYPE}.scim_group.synced`,
        actorId: actorId || 'system',
        resourceId: groupId,
        details: {
          groupName,
          memberCount: members.length,
          mappingCount: effectiveMappings.length,
          tupleCount: tuples.length,
          propagationMs,
          slaMet,
        },
      });

      return {
        groupId,
        groupName,
        tupleCount: tuples.length,
        tuples,
        propagationMs,
        slaMet,
        auditEntry,
      };
    },

    listRebacTuples(tenantId, { memberId, groupId } = {}) {
      return adapter.listTuples({ tenantId, memberId, groupId });
    },

    appendAuditEntry,

    verifyAuditChain,

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F27',
        contract: F27_CONTRACT,
        circuitBreaker: breaker.snapshot(),
        auditChain: verifyAuditChain(tenantId),
        tupleCount: adapter.countTuples({ tenantId }),
        providerCount: adapter.countProviders({ tenantId }),
      };
    },
  };
}
