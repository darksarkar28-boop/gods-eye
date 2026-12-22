import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  F37_CONTRACT,
  F37_EVENT_TYPE,
  F37_FEATURE_ID,
  F37_TABLE,
  createF37Adapter,
} from './cross_org_federated_sharing_data_marketplace_adapter.js';

export const F37_SUPPORTED_CAPABILITIES = Object.freeze([
  'tiles.3d.read',
  'tracks.ais.stream',
  'tracks.adsb.stream',
  'alerts.geofence.sub',
  'osint.graph.query',
  'exports.pmtiles.pull',
]);

export const F37_HANDSHAKE_SLA_MS = 50;

const SUPPORTED_SET = new Set(F37_SUPPORTED_CAPABILITIES);
const CB_FAILURE_THRESHOLD = 5;
const CB_WINDOW_MS = 30_000;
const CB_OPEN_MS = 30_000;

function createHttpError(statusCode, message, code = 'F37_ERROR') {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw createHttpError(
      400,
      `${fieldName} must be a non-empty string.`,
      'F37_INVALID_INPUT',
    );
  }
  return value.trim();
}

function requireSigningSecret(secret) {
  if (typeof secret !== 'string' || secret.trim().length === 0) {
    throw createHttpError(
      500,
      'signingSecret must be provided from validated environment configuration for HMAC-SHA256 signing.',
      'F37_MISSING_SIGNING_SECRET',
    );
  }
  return secret;
}

function canonicalizeHandshakePayload({
  linkId,
  peerOrgId,
  requestedCapabilities,
  negotiatedCapabilities,
  tenantId,
}) {
  return JSON.stringify({
    tenantId,
    linkId,
    peerOrgId,
    requestedCapabilities: [...requestedCapabilities].sort(),
    negotiatedCapabilities: [...negotiatedCapabilities].sort(),
  });
}

/**
 * Compute an HMAC-SHA256 hex signature for a capability handshake payload.
 */
export function signHandshakePayload(payload, signingSecret) {
  const secret = requireSigningSecret(signingSecret);
  const message =
    typeof payload === 'string'
      ? payload
      : canonicalizeHandshakePayload(payload);
  return createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

/**
 * Verify an HMAC-SHA256 hex handshake signature using constant-time comparison.
 */
export function verifyHandshakeSignature(payload, signatureHex, signingSecret) {
  if (
    typeof signatureHex !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(signatureHex)
  ) {
    return false;
  }
  const expectedHex = signHandshakePayload(payload, signingSecret);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const actualBuf = Buffer.from(signatureHex, 'hex');
  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, actualBuf);
}

/**
 * Sliding-window circuit breaker (5 failures within 30s opens for 30s).
 */
function createCircuitBreaker({
  failureThreshold = CB_FAILURE_THRESHOLD,
  windowMs = CB_WINDOW_MS,
  openMs = CB_OPEN_MS,
} = {}) {
  let failureTimestamps = [];
  let openedAt = null;
  let totalTrips = 0;

  function prune(now) {
    const cutoff = now - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts >= cutoff);
  }

  function isOpen(now = Date.now()) {
    if (openedAt === null) return false;
    if (now - openedAt >= openMs) {
      openedAt = null;
      failureTimestamps = [];
      return false;
    }
    return true;
  }

  function recordFailure(now = Date.now()) {
    prune(now);
    failureTimestamps.push(now);
    if (failureTimestamps.length >= failureThreshold && openedAt === null) {
      openedAt = now;
      totalTrips += 1;
    }
  }

  function recordSuccess() {
    if (openedAt === null) {
      failureTimestamps = [];
    }
  }

  function getState(now = Date.now()) {
    const open = isOpen(now);
    prune(now);
    return {
      state: open ? 'open' : 'closed',
      recentFailures: failureTimestamps.length,
      failureThreshold,
      windowMs,
      openMs,
      openedAt: openedAt ? new Date(openedAt).toISOString() : null,
      totalTrips,
    };
  }

  return { isOpen, recordFailure, recordSuccess, getState };
}

function buildCloudEvent({ id, source, subject, tenantId, data }) {
  return {
    specversion: '1.0',
    id: id || randomUUID(),
    source,
    type: F37_EVENT_TYPE,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    contract: F37_CONTRACT,
    data,
  };
}

/**
 * Create the domain service for R32-F37 Cross-Org Federated Sharing & Data Marketplace.
 *
 * @param {{ db: object, signingSecret?: string }} options
 */
export function createF37Service({ db, signingSecret } = {}) {
  const adapter = createF37Adapter(db);
  const breaker = createCircuitBreaker();

  const metrics = {
    totalRequests: 0,
    totalHandshakes: 0,
    degradedHandshakes: 0,
    slaBreaches: 0,
    totalLatencyMs: 0,
    maxLatencyMs: 0,
    lastHandshakeAt: null,
  };

  function resolveSecret() {
    return requireSigningSecret(signingSecret);
  }

  function create(tenantId, actorId, input = {}, { idempotencyKey } = {}) {
    metrics.totalRequests += 1;
    const safeTenant = assertNonEmptyString(tenantId, 'tenantId');
    const safeActor =
      typeof actorId === 'string' && actorId.trim() ? actorId.trim() : 'system';

    if (idempotencyKey) {
      const existing = adapter.getIdempotent({
        tenantId: safeTenant,
        idempotencyKey,
      });
      if (existing) {
        return { ...existing, idempotentReplay: true };
      }
    }

    const title = assertNonEmptyString(input.title, 'title');
    const status =
      typeof input.status === 'string' && input.status.trim()
        ? input.status.trim()
        : 'active';
    const payload =
      input.payload && typeof input.payload === 'object' ? input.payload : {};

    const result = adapter.create({
      tenantId: safeTenant,
      actorId: safeActor,
      title,
      status,
      payload,
    });

    const response = {
      record: result.record,
      audit: result.audit,
      contract: F37_CONTRACT,
      eventType: F37_EVENT_TYPE,
    };

    if (idempotencyKey) {
      adapter.saveIdempotent({
        tenantId: safeTenant,
        idempotencyKey,
        response,
      });
    }

    return response;
  }

  function get(tenantId, id) {
    metrics.totalRequests += 1;
    const safeTenant = assertNonEmptyString(tenantId, 'tenantId');
    const safeId = assertNonEmptyString(id, 'id');
    const record = adapter.getById({ tenantId: safeTenant, id: safeId });
    if (!record) {
      throw createHttpError(
        404,
        `Federation link '${safeId}' not found.`,
        'F37_NOT_FOUND',
      );
    }
    return record;
  }

  function list(tenantId, { status, limit = 50, offset = 0 } = {}) {
    metrics.totalRequests += 1;
    const safeTenant = assertNonEmptyString(tenantId, 'tenantId');
    const safeLimit = Math.min(
      Math.max(Number.parseInt(limit, 10) || 50, 1),
      200,
    );
    const safeOffset = Math.max(Number.parseInt(offset, 10) || 0, 0);
    return adapter.list({
      tenantId: safeTenant,
      status:
        typeof status === 'string' && status.trim() ? status.trim() : undefined,
      limit: safeLimit,
      offset: safeOffset,
    });
  }

  function update(tenantId, actorId, id, input = {}) {
    metrics.totalRequests += 1;
    const safeTenant = assertNonEmptyString(tenantId, 'tenantId');
    const safeId = assertNonEmptyString(id, 'id');
    const safeActor =
      typeof actorId === 'string' && actorId.trim() ? actorId.trim() : 'system';

    const expectedVersion =
      input.expectedVersion !== undefined && input.expectedVersion !== null
        ? Number(input.expectedVersion)
        : undefined;

    if (
      expectedVersion !== undefined &&
      (!Number.isInteger(expectedVersion) || expectedVersion < 1)
    ) {
      throw createHttpError(
        400,
        'expectedVersion must be a positive integer.',
        'F37_INVALID_VERSION',
      );
    }

    const result = adapter.update({
      tenantId: safeTenant,
      id: safeId,
      actorId: safeActor,
      expectedVersion,
      title: input.title,
      status: input.status,
      payload: input.payload,
    });

    if (!result || !result.record) {
      throw createHttpError(
        404,
        `Federation link '${safeId}' not found.`,
        'F37_NOT_FOUND',
      );
    }

    return {
      record: result.record,
      audit: result.audit,
      contract: F37_CONTRACT,
      eventType: F37_EVENT_TYPE,
    };
  }

  function remove(tenantId, actorId, id) {
    metrics.totalRequests += 1;
    const safeTenant = assertNonEmptyString(tenantId, 'tenantId');
    const safeId = assertNonEmptyString(id, 'id');
    const safeActor =
      typeof actorId === 'string' && actorId.trim() ? actorId.trim() : 'system';

    const deletedHandshakes = adapter.deleteHandshakesForLink(
      safeTenant,
      safeId,
    );
    const deleted = adapter.delete({
      tenantId: safeTenant,
      id: safeId,
      actorId: safeActor,
    });

    if (!deleted) {
      throw createHttpError(
        404,
        `Federation link '${safeId}' not found.`,
        'F37_NOT_FOUND',
      );
    }

    return {
      deleted: true,
      id: safeId,
      deletedHandshakes,
    };
  }

  function negotiateCapabilities(tenantId, actorId, input = {}) {
    metrics.totalRequests += 1;
    const startedAt = performance.now();
    const safeTenant = assertNonEmptyString(tenantId, 'tenantId');
    const safeActor =
      typeof actorId === 'string' && actorId.trim() ? actorId.trim() : 'system';
    const linkId = assertNonEmptyString(input.linkId, 'linkId');
    const peerOrgId = assertNonEmptyString(input.peerOrgId, 'peerOrgId');

    if (
      !Array.isArray(input.requestedCapabilities) ||
      input.requestedCapabilities.length === 0
    ) {
      throw createHttpError(
        400,
        'requestedCapabilities must be a non-empty array of capability strings.',
        'F37_INVALID_CAPABILITIES',
      );
    }

    const requestedCapabilities = [
      ...new Set(
        input.requestedCapabilities
          .filter((cap) => typeof cap === 'string' && cap.trim().length > 0)
          .map((cap) => cap.trim()),
      ),
    ];

    if (requestedCapabilities.length === 0) {
      throw createHttpError(
        400,
        'requestedCapabilities must contain at least one valid non-empty string.',
        'F37_INVALID_CAPABILITIES',
      );
    }

    const secret = resolveSecret();
    const simulateFailure = input.simulateFailure === true;
    const breakerOpen = breaker.isOpen();

    let status = 'negotiated';
    let degraded = false;
    let fallbackReason = null;
    let negotiatedCapabilities = [];

    if (simulateFailure || breakerOpen) {
      if (simulateFailure) {
        breaker.recordFailure();
      }
      degraded = true;
      status = 'degraded_ses2_fallback';
      fallbackReason = breakerOpen
        ? 'circuit_breaker_open'
        : 'simulated_peer_failure';
      // [SES-2] degraded-mode fallback: read-only minimal capability set when peer is unreachable
      negotiatedCapabilities = requestedCapabilities.filter(
        (cap) => cap === 'tiles.3d.read',
      );
      metrics.degradedHandshakes += 1;
    } else {
      negotiatedCapabilities = requestedCapabilities.filter((cap) =>
        SUPPORTED_SET.has(cap),
      );
      if (negotiatedCapabilities.length === 0) {
        status = 'incompatible';
      }
      breaker.recordSuccess();
    }

    const handshakeId = randomUUID();
    const signature = signHandshakePayload(
      {
        tenantId: safeTenant,
        linkId,
        peerOrgId,
        requestedCapabilities,
        negotiatedCapabilities,
      },
      secret,
    );

    const latencyMs = Number((performance.now() - startedAt).toFixed(3));
    const slaMet = latencyMs < F37_HANDSHAKE_SLA_MS;
    if (!slaMet) {
      metrics.slaBreaches += 1;
    }
    metrics.totalHandshakes += 1;
    metrics.totalLatencyMs += latencyMs;
    if (latencyMs > metrics.maxLatencyMs) {
      metrics.maxLatencyMs = latencyMs;
    }

    const negotiatedAt = new Date().toISOString();
    metrics.lastHandshakeAt = negotiatedAt;

    const checksum = adapter.digestPayload({
      id: handshakeId,
      tenantId: safeTenant,
      linkId,
      peerOrgId,
      requestedCapabilities,
      negotiatedCapabilities,
      signature,
      latencyMs,
      status,
      negotiatedAt,
    });

    const persisted = adapter.insertHandshake({
      id: handshakeId,
      tenantId: safeTenant,
      linkId,
      peerOrgId,
      requestedCapabilities,
      negotiatedCapabilities,
      handshakeSignature: signature,
      latencyMs,
      status,
      checksum,
      negotiatedAt,
    });

    const cloudEvent = buildCloudEvent({
      id: handshakeId,
      source: `/enterprise/federation/${F37_FEATURE_ID.toLowerCase()}`,
      subject: `link/${linkId}/peer/${peerOrgId}`,
      tenantId: safeTenant,
      data: {
        actorId: safeActor,
        handshakeId,
        linkId,
        peerOrgId,
        requestedCapabilities,
        negotiatedCapabilities,
        status,
        degraded,
        fallbackTag: degraded ? 'SES-2' : null,
        fallbackReason,
        latencyMs,
        slaTargetMs: F37_HANDSHAKE_SLA_MS,
        slaMet,
        handshakeSignature: signature,
        checksum,
      },
    });

    return {
      handshake: persisted,
      degraded,
      fallbackTag: degraded ? 'SES-2' : null,
      fallbackReason,
      slaTargetMs: F37_HANDSHAKE_SLA_MS,
      slaMet,
      supportedCapabilities: F37_SUPPORTED_CAPABILITIES,
      cloudEvent,
    };
  }

  function listHandshakes(tenantId, linkId = null, limit = 50) {
    metrics.totalRequests += 1;
    const safeTenant = assertNonEmptyString(tenantId, 'tenantId');
    return adapter.listHandshakes(safeTenant, linkId, limit);
  }

  function getTelemetry(tenantId) {
    const safeTenant = assertNonEmptyString(tenantId, 'tenantId');
    const persistedHandshakeCount = adapter.countHandshakes(safeTenant);
    const avgLatencyMs =
      metrics.totalHandshakes > 0
        ? Number((metrics.totalLatencyMs / metrics.totalHandshakes).toFixed(3))
        : 0;

    return {
      featureId: F37_FEATURE_ID,
      tableName: F37_TABLE,
      contract: F37_CONTRACT,
      eventType: F37_EVENT_TYPE,
      tenantId: safeTenant,
      supportedCapabilities: F37_SUPPORTED_CAPABILITIES,
      slaTargetMs: F37_HANDSHAKE_SLA_MS,
      persistedHandshakeCount,
      metrics: {
        ...metrics,
        avgLatencyMs,
      },
      circuitBreaker: breaker.getState(),
      timestamp: new Date().toISOString(),
    };
  }

  return {
    create,
    get,
    list,
    update,
    remove,
    negotiateCapabilities,
    verifyHandshakeSignature: (payload, signatureHex) =>
      verifyHandshakeSignature(payload, signatureHex, resolveSecret()),
    listHandshakes,
    getTelemetry,
  };
}
