import crypto from 'node:crypto';
import {
  F20_CONTRACT,
  F20_EVENT_TYPE,
  F20_TABLE,
  createF20Adapter,
} from './stripe_usage_metering_self_serve_billing_adapter.js';

const DEFAULT_ENTITLEMENT_TIER = 'free';
const DEFAULT_QUOTA_LIMIT = 1_000;
const HEX_SHA256_REGEX = /^[a-f0-9]{64}$/i;

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    const err = new Error(`${fieldName} is required`);
    err.statusCode = 400;
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }
  return value.trim();
}

function roundUsd(value) {
  return Number(Number(value || 0).toFixed(6));
}

function resolveQuotaFromEntitlement(entitlement, meterName) {
  const payload = entitlement?.payload || {};
  const tier = payload.tier || DEFAULT_ENTITLEMENT_TIER;

  let limit = DEFAULT_QUOTA_LIMIT;
  if (
    payload.limits &&
    typeof payload.limits === 'object' &&
    payload.limits[meterName] !== undefined
  ) {
    limit = Number(payload.limits[meterName]);
  } else if (
    payload.meterLimits &&
    typeof payload.meterLimits === 'object' &&
    payload.meterLimits[meterName] !== undefined
  ) {
    limit = Number(payload.meterLimits[meterName]);
  } else if (payload.limit !== undefined) {
    limit = Number(payload.limit);
  } else if (payload.quotaLimit !== undefined) {
    limit = Number(payload.quotaLimit);
  }

  return {
    tier,
    limit: Number.isFinite(limit) && limit >= 0 ? limit : DEFAULT_QUOTA_LIMIT,
  };
}

/**
 * Verify a Stripe webhook HMAC-SHA256 signature (`t=<ts>,v1=<hex>`).
 * Fails closed when `webhookSecret` is missing or signature headers are malformed.
 * Uses `crypto.timingSafeEqual` to prevent timing side channels.
 *
 * @param {string|Buffer} rawPayload
 * @param {string} sigHeader
 * @param {string} webhookSecret
 * @param {{ toleranceSec?: number | null, nowEpochSec?: number }} [options]
 * @returns {{ valid: boolean, timestamp: number | null, reason?: string }}
 */
export function verifyStripeWebhookSignature(
  rawPayload,
  sigHeader,
  webhookSecret,
  { toleranceSec = null, nowEpochSec = Math.floor(Date.now() / 1000) } = {},
) {
  if (typeof webhookSecret !== 'string' || webhookSecret.length === 0) {
    return { valid: false, timestamp: null, reason: 'missing_webhook_secret' };
  }

  if (typeof sigHeader !== 'string' || sigHeader.trim().length === 0) {
    return {
      valid: false,
      timestamp: null,
      reason: 'missing_signature_header',
    };
  }

  if (typeof rawPayload !== 'string' && !Buffer.isBuffer(rawPayload)) {
    return { valid: false, timestamp: null, reason: 'invalid_payload' };
  }

  const payloadString = Buffer.isBuffer(rawPayload)
    ? rawPayload.toString('utf8')
    : rawPayload;

  let timestamp = null;
  const v1Signatures = [];

  for (const part of sigHeader.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key === 't' && /^\d+$/.test(val)) {
      timestamp = val;
    } else if (key === 'v1' && HEX_SHA256_REGEX.test(val)) {
      v1Signatures.push(val.toLowerCase());
    }
  }

  if (!timestamp || v1Signatures.length === 0) {
    return {
      valid: false,
      timestamp: null,
      reason: 'malformed_signature_header',
    };
  }

  const parsedTs = Number(timestamp);
  if (
    typeof toleranceSec === 'number' &&
    toleranceSec > 0 &&
    Math.abs(nowEpochSec - parsedTs) > toleranceSec
  ) {
    return {
      valid: false,
      timestamp: parsedTs,
      reason: 'timestamp_out_of_tolerance',
    };
  }

  const signedPayload = `${timestamp}.${payloadString}`;
  const expectedHex = crypto
    .createHmac('sha256', webhookSecret)
    .update(signedPayload, 'utf8')
    .digest('hex')
    .toLowerCase();
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  for (const candidateHex of v1Signatures) {
    const candidateBuf = Buffer.from(candidateHex, 'hex');
    if (
      candidateBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(candidateBuf, expectedBuf)
    ) {
      return { valid: true, timestamp: parsedTs };
    }
  }

  return { valid: false, timestamp: parsedTs, reason: 'signature_mismatch' };
}

/**
 * Layer 2 domain service for R32-F20 (Stripe/Usage Metering & Self-Serve Billing).
 * Exposes CRUD for entitlements, idempotent usage metering, windowed aggregation,
 * cached <10ms entitlement checks with circuit breaker + [SES-2] fallback,
 * invoice generation/listing, and Stripe webhook signature verification.
 */
export function createF20Service({
  db,
  adapter = null,
  eventEmitter = null,
  cacheTtlMs = 5_000,
  failureThreshold = 5,
  cooldownMs = 30_000,
} = {}) {
  const store =
    adapter ||
    createF20Adapter({
      db,
      eventEmitter,
      cacheTtlMs,
      failureThreshold,
      cooldownMs,
    });

  return {
    tableName: F20_TABLE,
    contract: F20_CONTRACT,
    eventType: F20_EVENT_TYPE,
    adapter: store,
    verifyStripeWebhookSignature,

    createEntitlement({
      tenantId,
      id,
      title,
      status = 'active',
      payload = {},
      actorId = 'system',
      idempotencyKey = null,
    }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      const validTitle = assertNonEmptyString(title, 'title');
      return store.create({
        tenantId: validTenant,
        id,
        title: validTitle,
        status,
        payload,
        actorId,
        idempotencyKey,
      });
    },

    getEntitlement({ tenantId, id }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      const validId = assertNonEmptyString(id, 'id');
      return store.getById({ tenantId: validTenant, id: validId });
    },

    listEntitlements({ tenantId, status = null, limit = 50, offset = 0 }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      return store.list({ tenantId: validTenant, status, limit, offset });
    },

    updateEntitlement({
      tenantId,
      id,
      expectedVersion,
      title,
      status,
      payload,
      actorId = 'system',
    }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      const validId = assertNonEmptyString(id, 'id');
      return store.update({
        tenantId: validTenant,
        id: validId,
        expectedVersion,
        title,
        status,
        payload,
        actorId,
      });
    },

    deleteEntitlement({ tenantId, id, actorId = 'system' }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      const validId = assertNonEmptyString(id, 'id');
      return store.delete({ tenantId: validTenant, id: validId, actorId });
    },

    recordMeterEvent({
      tenantId,
      idempotencyKey,
      meterName,
      quantity,
      unitPriceUsd,
      windowBucket,
    }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      const validKey = assertNonEmptyString(idempotencyKey, 'idempotencyKey');
      const validMeter = assertNonEmptyString(meterName, 'meterName');
      const validBucket = assertNonEmptyString(windowBucket, 'windowBucket');

      const numericQty = Number(quantity);
      const numericUnitPrice = Number(unitPriceUsd);
      if (!Number.isFinite(numericQty) || numericQty < 0) {
        const err = new Error('quantity must be a non-negative finite number');
        err.statusCode = 400;
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }
      if (!Number.isFinite(numericUnitPrice) || numericUnitPrice < 0) {
        const err = new Error(
          'unitPriceUsd must be a non-negative finite number',
        );
        err.statusCode = 400;
        err.code = 'INVALID_ARGUMENT';
        throw err;
      }

      return store.insertUsageEvent({
        tenantId: validTenant,
        idempotencyKey: validKey,
        meterName: validMeter,
        quantity: numericQty,
        unitPriceUsd: numericUnitPrice,
        windowBucket: validBucket,
      });
    },

    aggregateUsageWindow({ tenantId, windowBucket }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      const validBucket = assertNonEmptyString(windowBucket, 'windowBucket');
      const meters = store.sumUsageByWindow({
        tenantId: validTenant,
        windowBucket: validBucket,
      });

      const totals = meters.reduce(
        (acc, item) => ({
          totalQuantity: Number((acc.totalQuantity + item.quantity).toFixed(6)),
          totalUsd: roundUsd(acc.totalUsd + item.totalUsd),
          eventCount: acc.eventCount + item.eventCount,
        }),
        { totalQuantity: 0, totalUsd: 0, eventCount: 0 },
      );

      return {
        tenantId: validTenant,
        windowBucket: validBucket,
        meters,
        totals,
      };
    },

    async checkEntitlement({
      tenantId,
      meterName,
      requestedUnits = 1,
      simulateFailure = false,
      windowBucket = null,
    }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      const validMeter = assertNonEmptyString(meterName, 'meterName');
      const units = Number(requestedUnits);
      const safeUnits = Number.isFinite(units) && units >= 0 ? units : 1;

      const start = performance.now();
      const breakerResult = await store.executeWithBreaker(
        () => {
          if (simulateFailure) {
            throw new Error('simulated_billing_entitlement_failure');
          }
          const { record, cacheHit } =
            store.getActiveEntitlementCached(validTenant);
          const { tier, limit } = resolveQuotaFromEntitlement(
            record,
            validMeter,
          );
          const used = store.getMeterUsageTotal({
            tenantId: validTenant,
            meterName: validMeter,
            windowBucket,
          });
          const remaining = Math.max(0, Number((limit - used).toFixed(6)));
          const allowed = used + safeUnits <= limit;
          return { allowed, tier, used, limit, remaining, cacheHit };
        },
        ({ reason }) => ({
          allowed: true,
          tier: 'ses2_fallback',
          used: 0,
          limit: DEFAULT_QUOTA_LIMIT,
          remaining: DEFAULT_QUOTA_LIMIT,
          cacheHit: false,
          fallbackReason: `[SES-2] ${reason}`,
        }),
      );
      const checkLatencyMs = Number((performance.now() - start).toFixed(3));

      return {
        ...breakerResult.data,
        tenantId: validTenant,
        meterName: validMeter,
        requestedUnits: safeUnits,
        fallbackUsed: breakerResult.fallbackUsed,
        circuitState: breakerResult.circuitState,
        checkLatencyMs,
        slaCompliant: checkLatencyMs < 10,
      };
    },

    generateInvoice({
      tenantId,
      periodStart,
      periodEnd,
      windowBucket,
      stripeEventSig = null,
      status = 'draft',
    }) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      const validStart = assertNonEmptyString(periodStart, 'periodStart');
      const validEnd = assertNonEmptyString(periodEnd, 'periodEnd');
      const validBucket = assertNonEmptyString(windowBucket, 'windowBucket');

      const usage = store.sumUsageByWindow({
        tenantId: validTenant,
        windowBucket: validBucket,
      });

      const lineItems = usage.map((entry) => ({
        meterName: entry.meterName,
        quantity: entry.quantity,
        totalUsd: entry.totalUsd,
        eventCount: entry.eventCount,
        windowBucket: validBucket,
      }));

      const subtotalUsd = roundUsd(
        lineItems.reduce((sum, item) => sum + item.totalUsd, 0),
      );

      return store.insertInvoice({
        tenantId: validTenant,
        periodStart: validStart,
        periodEnd: validEnd,
        subtotalUsd,
        status,
        stripeEventSig,
        lineItems,
      });
    },

    listInvoices(tenantId, { limit = 50 } = {}) {
      const validTenant = assertNonEmptyString(tenantId, 'tenantId');
      return store.listInvoices({ tenantId: validTenant, limit });
    },
  };
}
