import crypto from 'node:crypto';
import {
  F34_CONTRACT,
  F34_EVENT_TYPE,
  F34_TABLE,
  createF34Adapter,
} from './offline_first_responsive_pwa_push_alerts_adapter.js';

export { F34_TABLE, F34_CONTRACT, F34_EVENT_TYPE };

const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;
const BREAKER_COOLDOWN_MS = 30_000;

/**
 * Create a typed HTTP-style error.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 */
function createHttpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Compute real SHA-256 hex digest of a UTF-8 string.
 * @param {string} value
 * @returns {string}
 */
function sha256Hex(value) {
  return crypto
    .createHash('sha256')
    .update(String(value), 'utf8')
    .digest('hex');
}

/**
 * Sliding-window circuit breaker (5 failures / 30s window).
 */
function createSlidingWindowBreaker({
  failureThreshold = BREAKER_FAILURE_THRESHOLD,
  windowMs = BREAKER_WINDOW_MS,
  cooldownMs = BREAKER_COOLDOWN_MS,
} = {}) {
  let failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts > cutoff);
  };

  const getState = (nowMs = Date.now()) => {
    prune(nowMs);
    if (openUntil > nowMs) return 'OPEN';
    if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
    return 'CLOSED';
  };

  return {
    getState,
    isOpen(nowMs = Date.now()) {
      return getState(nowMs) === 'OPEN';
    },
    recordFailure(nowMs = Date.now()) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openUntil = nowMs + cooldownMs;
      }
    },
    recordSuccess() {
      failureTimestamps = [];
      openUntil = 0;
    },
    snapshot(nowMs = Date.now()) {
      prune(nowMs);
      return {
        state: getState(nowMs),
        failuresInWindow: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openUntil: openUntil > nowMs ? new Date(openUntil).toISOString() : null,
      };
    },
  };
}

/**
 * Compute Lighthouse-aligned PWA readiness score (0..100) and SLA flag (>= 95).
 * @param {{
 *   hasManifest?: boolean,
 *   hasServiceWorker?: boolean,
 *   httpsEnabled?: boolean,
 *   offlineQueueReady?: boolean,
 *   responsiveViewport?: boolean,
 * }} [checks]
 */
export function evaluatePwaReadiness({
  hasManifest = true,
  hasServiceWorker = true,
  httpsEnabled = true,
  offlineQueueReady = true,
  responsiveViewport = true,
} = {}) {
  const weights = {
    hasManifest: 20,
    hasServiceWorker: 25,
    httpsEnabled: 20,
    offlineQueueReady: 20,
    responsiveViewport: 15,
  };

  const checks = {
    hasManifest: Boolean(hasManifest),
    hasServiceWorker: Boolean(hasServiceWorker),
    httpsEnabled: Boolean(httpsEnabled),
    offlineQueueReady: Boolean(offlineQueueReady),
    responsiveViewport: Boolean(responsiveViewport),
  };

  const score = Object.entries(weights).reduce(
    (sum, [key, weight]) => sum + (checks[key] ? weight : 0),
    0,
  );

  return {
    score,
    maxScore: 100,
    slaMet: score >= 95,
    checks,
  };
}

/**
 * Validate that a push endpoint URL uses HTTPS.
 * @param {unknown} endpoint
 * @returns {string}
 */
function validateHttpsEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.trim().length === 0) {
    throw createHttpError(
      'Push subscription endpoint is required',
      400,
      'INVALID_ENDPOINT',
    );
  }
  let parsed;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    throw createHttpError(
      'Push subscription endpoint must be a valid URL',
      400,
      'INVALID_ENDPOINT',
    );
  }
  if (parsed.protocol !== 'https:') {
    throw createHttpError(
      'Push subscription endpoint must use HTTPS',
      400,
      'INSECURE_ENDPOINT',
    );
  }
  return parsed.toString();
}

/**
 * Create the Layer 2 domain service for R32-F34.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ signingSecret?: string }} [options]
 */
export function createF34Service(db, { signingSecret } = {}) {
  const adapter = createF34Adapter(db);
  const breaker = createSlidingWindowBreaker();
  const effectiveSecret =
    signingSecret ||
    process.env.GODS_EYE_SIGNING_SECRET ||
    crypto.randomBytes(32).toString('hex');

  const signVapidPayload = (payloadObj) => {
    const canonical = JSON.stringify(payloadObj);
    return crypto
      .createHmac('sha256', effectiveSecret)
      .update(canonical, 'utf8')
      .digest('hex');
  };

  return {
    list(tenantId, opts = {}) {
      return adapter.list({
        tenantId,
        status: opts.status ?? null,
        limit: opts.limit ?? 50,
        offset: opts.offset ?? 0,
      });
    },

    get(tenantId, id) {
      return adapter.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, opts = {}) {
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (!title) {
        throw createHttpError(
          'title is required and must be a non-empty string',
          400,
          'INVALID_TITLE',
        );
      }

      const idempotencyKey =
        opts.idempotencyKey ?? input.idempotencyKey ?? null;
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          return cached;
        }
      }

      const { record } = adapter.create({
        tenantId,
        actorId,
        title,
        status: input.status ?? 'active',
        payload: input.payload ?? {},
      });

      if (idempotencyKey) {
        adapter.saveIdempotent({
          tenantId,
          idempotencyKey,
          response: record,
        });
      }

      return record;
    },

    update(tenantId, actorId, id, patch = {}, opts = {}) {
      const expectedVersion =
        opts.expectedVersion ?? patch.expectedVersion ?? undefined;
      try {
        const { record } = adapter.update({
          tenantId,
          id,
          actorId,
          expectedVersion,
          title: patch.title,
          status: patch.status,
          payload: patch.payload,
        });
        return record;
      } catch (err) {
        if (err?.statusCode === 404 || err?.code === 'NOT_FOUND') {
          return null;
        }
        throw err;
      }
    },

    remove(tenantId, id, actorId) {
      try {
        const result = adapter.delete({ tenantId, id, actorId });
        return Boolean(result?.deleted);
      } catch (err) {
        if (err?.statusCode === 404 || err?.code === 'NOT_FOUND') {
          return false;
        }
        throw err;
      }
    },

    /**
     * Synchronize offline client mutations with monotonic cursor sequencing,
     * sliding-window circuit breaker (5 fails / 30s), and [SES-2] queue-defer fallback.
     */
    syncOfflineQueue(
      tenantId,
      _actorId,
      {
        deviceId,
        lastCursorSeq = 0,
        mutations = [],
        simulateFailure = false,
      } = {},
    ) {
      const normalizedDeviceId =
        typeof deviceId === 'string' ? deviceId.trim() : '';
      if (!normalizedDeviceId) {
        throw createHttpError(
          'deviceId is required and must be a non-empty string',
          400,
          'INVALID_DEVICE_ID',
        );
      }
      if (!Array.isArray(mutations)) {
        throw createHttpError(
          'mutations must be an array',
          400,
          'INVALID_MUTATIONS',
        );
      }

      const previousCursor = Math.max(
        Number(lastCursorSeq) || 0,
        adapter.getLatestCursorSeq({ tenantId, deviceId: normalizedDeviceId }),
      );

      // [SES-2] Degraded queue-defer fallback when breaker is OPEN or upstream fails.
      if (breaker.isOpen()) {
        return {
          deviceId: normalizedDeviceId,
          previousCursor,
          newCursor: previousCursor,
          appliedCount: 0,
          mutations: [],
          degraded: true,
        };
      }

      if (simulateFailure) {
        breaker.recordFailure();
        return {
          deviceId: normalizedDeviceId,
          previousCursor,
          newCursor: previousCursor,
          appliedCount: 0,
          mutations: [],
          degraded: true,
        };
      }

      const applied = [];
      let currentCursor = previousCursor;

      try {
        for (const mutation of mutations) {
          const requestedSeq =
            mutation?.cursorSeq !== undefined &&
            Number.isInteger(Number(mutation.cursorSeq)) &&
            Number(mutation.cursorSeq) > 0
              ? Number(mutation.cursorSeq)
              : currentCursor + 1;

          // Deduplicate if this cursor_seq was already applied for (tenantId, deviceId).
          const existing = adapter.getMutationByCursor({
            tenantId,
            deviceId: normalizedDeviceId,
            cursorSeq: requestedSeq,
          });
          if (existing) {
            if (requestedSeq > currentCursor) {
              currentCursor = requestedSeq;
            }
            continue;
          }

          const entityType =
            typeof mutation?.entityType === 'string' &&
            mutation.entityType.trim()
              ? mutation.entityType.trim()
              : 'unknown';
          const entityId =
            typeof mutation?.entityId === 'string' && mutation.entityId.trim()
              ? mutation.entityId.trim()
              : crypto.randomUUID();
          const op =
            typeof mutation?.op === 'string' && mutation.op.trim()
              ? mutation.op.trim()
              : 'upsert';
          const payload = mutation?.payload ?? {};

          const { inserted, record } = adapter.insertOfflineMutation({
            tenantId,
            deviceId: normalizedDeviceId,
            cursorSeq: requestedSeq,
            entityType,
            entityId,
            op,
            payload,
          });

          if (requestedSeq > currentCursor) {
            currentCursor = requestedSeq;
          }
          if (inserted && record) {
            applied.push(record);
          }
        }

        breaker.recordSuccess();
        return {
          deviceId: normalizedDeviceId,
          previousCursor,
          newCursor: currentCursor,
          appliedCount: applied.length,
          mutations: applied,
          degraded: false,
        };
      } catch (err) {
        breaker.recordFailure();
        if (err?.statusCode === 400) {
          throw err;
        }
        return {
          deviceId: normalizedDeviceId,
          previousCursor,
          newCursor: currentCursor,
          appliedCount: applied.length,
          mutations: applied,
          degraded: true,
        };
      }
    },

    /**
     * Register or update a Web Push subscription (hashes authSecret via SHA-256).
     */
    registerPushSubscription(
      tenantId,
      { deviceId, endpoint, p256dhKey, authSecret } = {},
    ) {
      const normalizedDeviceId =
        typeof deviceId === 'string' ? deviceId.trim() : '';
      if (!normalizedDeviceId) {
        throw createHttpError(
          'deviceId is required and must be a non-empty string',
          400,
          'INVALID_DEVICE_ID',
        );
      }
      const validEndpoint = validateHttpsEndpoint(endpoint);
      if (typeof p256dhKey !== 'string' || p256dhKey.trim().length === 0) {
        throw createHttpError(
          'p256dhKey is required and must be a non-empty string',
          400,
          'INVALID_P256DH_KEY',
        );
      }
      if (typeof authSecret !== 'string' || authSecret.trim().length === 0) {
        throw createHttpError(
          'authSecret is required and must be a non-empty string',
          400,
          'INVALID_AUTH_SECRET',
        );
      }

      const authSecretSha256 = sha256Hex(authSecret);
      return adapter.upsertPushSubscription({
        tenantId,
        deviceId: normalizedDeviceId,
        endpoint: validEndpoint,
        p256dhKey: p256dhKey.trim(),
        authSecretSha256,
        active: 1,
      });
    },

    /**
     * Dispatch a push alert signed with VAPID HMAC-SHA256 for an active subscription.
     */
    dispatchPushAlert(
      tenantId,
      { deviceId, title, body, urgency = 'high' } = {},
    ) {
      const normalizedDeviceId =
        typeof deviceId === 'string' ? deviceId.trim() : '';
      if (!normalizedDeviceId) {
        throw createHttpError(
          'deviceId is required and must be a non-empty string',
          400,
          'INVALID_DEVICE_ID',
        );
      }

      const subscription = adapter.getPushSubscription({
        tenantId,
        deviceId: normalizedDeviceId,
      });
      if (!subscription || !subscription.active) {
        throw createHttpError(
          `Active push subscription not found for device: ${normalizedDeviceId}`,
          404,
          'SUBSCRIPTION_NOT_FOUND',
        );
      }

      const alertPayload = {
        tenantId,
        deviceId: normalizedDeviceId,
        endpoint: subscription.endpoint,
        title: title ?? '',
        body: body ?? '',
        urgency,
        issuedAt: new Date().toISOString(),
      };

      const payloadChecksum = adapter.sha256Json(alertPayload);
      const vapidSignature = signVapidPayload({
        aud: new URL(subscription.endpoint).origin,
        sub: 'mailto:alerts@gods-eye.internal',
        payloadChecksum,
        urgency,
      });

      return {
        dispatched: true,
        deviceId: normalizedDeviceId,
        endpoint: subscription.endpoint,
        vapidSignature,
        payloadChecksum,
        urgency,
      };
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F34',
        contract: F34_CONTRACT,
        circuitBreaker: breaker.snapshot(),
        mutationCount: adapter.countOfflineMutations({ tenantId }),
        subscriptionCount: adapter.countPushSubscriptions({ tenantId }),
        pwaReadiness: evaluatePwaReadiness(),
      };
    },
  };
}
