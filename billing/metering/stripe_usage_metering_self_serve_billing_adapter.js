import crypto from 'node:crypto';
import {
  buildCloudEvent,
  createCircuitBreaker,
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F20_TABLE = 'gods_eye_billing_entitlements_f20';
export const F20_CONTRACT = 'contracts.telemetry.otel.v1';
export const F20_EVENT_TYPE =
  'com.aether.r32.stripe_usage_metering_self_serve_billing.v1';

const F20_USAGE_EVENTS_TABLE = 'gods_eye_f20_usage_events';
const F20_INVOICES_TABLE = 'gods_eye_f20_invoices';
const DEFAULT_CACHE_TTL_MS = 5_000;
const DEFAULT_FAILURE_THRESHOLD = 5;
const DEFAULT_COOLDOWN_MS = 30_000;

function hydrateUsageEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    idempotencyKey: row.idempotency_key,
    meterName: row.meter_name,
    quantity: Number(row.quantity),
    unitPriceUsd: Number(row.unit_price_usd),
    totalUsd: Number(row.total_usd),
    windowBucket: row.window_bucket,
    checksum: row.checksum,
    createdAt: row.created_at,
  };
}

function hydrateInvoice(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    periodStart: row.period_start,
    periodEnd: row.period_end,
    subtotalUsd: Number(row.subtotal_usd),
    status: row.status,
    stripeEventSig: row.stripe_event_sig || null,
    lineItems: JSON.parse(row.line_items_json),
    checksum: row.checksum,
    createdAt: row.created_at,
  };
}

function roundUsd(value) {
  return Number(Number(value || 0).toFixed(6));
}

function emitCloudEvent(eventEmitter, envelope) {
  if (typeof eventEmitter === 'function') {
    eventEmitter(envelope);
  }
  return envelope;
}

/**
 * Layer 2 SQLite adapter for R32-F20 (Stripe/Usage Metering & Self-Serve Billing).
 * Wraps `gods_eye_billing_entitlements_f20`, `gods_eye_f20_usage_events`, and
 * `gods_eye_f20_invoices` with tenant scoping, a 5s entitlement cache,
 * a sliding-window circuit breaker (5 failures / 30s), and CloudEvents 1.0 envelopes.
 */
export function createF20Adapter({
  db,
  eventEmitter = null,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  failureThreshold = DEFAULT_FAILURE_THRESHOLD,
  cooldownMs = DEFAULT_COOLDOWN_MS,
} = {}) {
  if (!db) {
    throw new Error('createF20Adapter requires a SQLite db handle');
  }

  const repo = createSqliteRepository({
    db,
    tableName: F20_TABLE,
    featureId: 'R32-F20',
    eventType: F20_EVENT_TYPE,
  });

  const circuitBreaker = createCircuitBreaker({
    failureThreshold,
    cooldownMs,
  });

  const entitlementCache = new Map();

  const invalidateEntitlementCache = (tenantId) => {
    if (tenantId) {
      entitlementCache.delete(String(tenantId));
    } else {
      entitlementCache.clear();
    }
  };

  const getActiveEntitlementCached = (tenantId, nowMs = Date.now()) => {
    const key = String(tenantId);
    const cached = entitlementCache.get(key);
    if (cached && cached.expiresAt > nowMs) {
      return { record: cached.record, cacheHit: true };
    }

    const { items } = repo.list({ tenantId, status: 'active', limit: 10 });
    const record = items.length > 0 ? items[0] : null;
    entitlementCache.set(key, {
      record,
      expiresAt: nowMs + cacheTtlMs,
    });
    return { record, cacheHit: false };
  };

  const createEntitlementEvent = (subject, tenantId, data) =>
    emitCloudEvent(
      eventEmitter,
      buildCloudEvent({
        type: F20_EVENT_TYPE,
        source: '/gods-eye/r32-f20/billing',
        subject,
        tenantId,
        data: { contract: F20_CONTRACT, ...data },
      }),
    );

  return {
    tableName: F20_TABLE,
    contract: F20_CONTRACT,
    eventType: F20_EVENT_TYPE,
    repo,
    circuitBreaker,

    invalidateEntitlementCache,

    getActiveEntitlementCached,

    getCircuitState(nowMs = Date.now()) {
      return circuitBreaker.getState(nowMs);
    },

    resetCircuit() {
      circuitBreaker.reset();
    },

    executeWithBreaker(primaryFn, fallbackFn, nowMs = Date.now()) {
      return circuitBreaker.execute(primaryFn, fallbackFn, nowMs);
    },

    create({
      tenantId,
      id,
      title,
      status = 'active',
      payload = {},
      actorId = 'system',
      idempotencyKey = null,
    }) {
      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          return { ...cached, idempotentHit: true };
        }
      }

      const result = repo.create({
        tenantId,
        id,
        title,
        status,
        payload,
        actorId,
      });

      invalidateEntitlementCache(tenantId);

      const response = {
        record: result.record,
        audit: result.audit,
        cloudEvent: result.audit.envelope,
        idempotentHit: false,
      };

      emitCloudEvent(eventEmitter, result.audit.envelope);

      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }

      return response;
    },

    getById({ tenantId, id }) {
      return repo.getById({ tenantId, id });
    },

    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      return repo.list({ tenantId, status, limit, offset });
    },

    update({
      tenantId,
      id,
      expectedVersion,
      title,
      status,
      payload,
      actorId = 'system',
    }) {
      const result = repo.update({
        tenantId,
        id,
        expectedVersion,
        title,
        status,
        payload,
        actorId,
      });

      invalidateEntitlementCache(tenantId);
      emitCloudEvent(eventEmitter, result.audit.envelope);

      return {
        record: result.record,
        audit: result.audit,
        cloudEvent: result.audit.envelope,
      };
    },

    delete({ tenantId, id, actorId = 'system' }) {
      const result = repo.delete({ tenantId, id, actorId });
      invalidateEntitlementCache(tenantId);
      const cloudEvent = createEntitlementEvent(`${id}:deleted`, tenantId, {
        id,
        deletedBy: actorId,
      });
      return { ...result, cloudEvent };
    },

    insertUsageEvent({
      tenantId,
      idempotencyKey,
      meterName,
      quantity,
      unitPriceUsd,
      windowBucket,
    }) {
      const existingRow = db
        .prepare(
          `SELECT * FROM ${F20_USAGE_EVENTS_TABLE}
           WHERE tenant_id = ? AND idempotency_key = ?`,
        )
        .get(tenantId, idempotencyKey);

      if (existingRow) {
        return {
          event: hydrateUsageEvent(existingRow),
          idempotentHit: true,
        };
      }

      const id = crypto.randomUUID();
      const qty = Number(quantity);
      const unitPrice = Number(unitPriceUsd);
      const totalUsd = roundUsd(qty * unitPrice);
      const createdAt = new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        idempotencyKey,
        meterName,
        quantity: qty,
        unitPriceUsd: unitPrice,
        totalUsd,
        windowBucket,
      });

      try {
        db.prepare(
          `INSERT INTO ${F20_USAGE_EVENTS_TABLE}
            (id, tenant_id, idempotency_key, meter_name, quantity, unit_price_usd, total_usd, window_bucket, checksum, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          tenantId,
          idempotencyKey,
          meterName,
          qty,
          unitPrice,
          totalUsd,
          windowBucket,
          checksum,
          createdAt,
        );
      } catch (err) {
        if (String(err?.message || '').includes('UNIQUE')) {
          const racedRow = db
            .prepare(
              `SELECT * FROM ${F20_USAGE_EVENTS_TABLE}
               WHERE tenant_id = ? AND idempotency_key = ?`,
            )
            .get(tenantId, idempotencyKey);
          if (racedRow) {
            return {
              event: hydrateUsageEvent(racedRow),
              idempotentHit: true,
            };
          }
        }
        throw err;
      }

      const event = hydrateUsageEvent(
        db
          .prepare(
            `SELECT * FROM ${F20_USAGE_EVENTS_TABLE}
             WHERE id = ? AND tenant_id = ?`,
          )
          .get(id, tenantId),
      );

      const cloudEvent = createEntitlementEvent(
        `${id}:usage_recorded`,
        tenantId,
        {
          eventId: event.id,
          meterName: event.meterName,
          quantity: event.quantity,
          totalUsd: event.totalUsd,
          windowBucket: event.windowBucket,
          checksum: event.checksum,
        },
      );

      return { event, idempotentHit: false, cloudEvent };
    },

    sumUsageByWindow({ tenantId, windowBucket = null, meterName = null }) {
      const clauses = ['tenant_id = ?'];
      const params = [tenantId];

      if (windowBucket !== null && windowBucket !== undefined) {
        clauses.push('window_bucket = ?');
        params.push(windowBucket);
      }

      if (meterName !== null && meterName !== undefined) {
        clauses.push('meter_name = ?');
        params.push(meterName);
      }

      const rows = db
        .prepare(
          `SELECT meter_name,
                  COALESCE(SUM(quantity), 0) AS total_quantity,
                  COALESCE(SUM(total_usd), 0) AS total_usd,
                  COUNT(*) AS event_count
           FROM ${F20_USAGE_EVENTS_TABLE}
           WHERE ${clauses.join(' AND ')}
           GROUP BY meter_name
           ORDER BY meter_name ASC`,
        )
        .all(...params);

      return rows.map((row) => ({
        meterName: row.meter_name,
        quantity: Number(row.total_quantity),
        totalUsd: roundUsd(row.total_usd),
        eventCount: Number(row.event_count),
      }));
    },

    getMeterUsageTotal({ tenantId, meterName, windowBucket = null }) {
      const clauses = ['tenant_id = ?', 'meter_name = ?'];
      const params = [tenantId, meterName];

      if (windowBucket !== null && windowBucket !== undefined) {
        clauses.push('window_bucket = ?');
        params.push(windowBucket);
      }

      const row = db
        .prepare(
          `SELECT COALESCE(SUM(quantity), 0) AS total_quantity
           FROM ${F20_USAGE_EVENTS_TABLE}
           WHERE ${clauses.join(' AND ')}`,
        )
        .get(...params);

      return Number(row?.total_quantity || 0);
    },

    insertInvoice({
      tenantId,
      periodStart,
      periodEnd,
      subtotalUsd,
      status = 'draft',
      stripeEventSig = null,
      lineItems = [],
    }) {
      const id = crypto.randomUUID();
      const createdAt = new Date().toISOString();
      const normalizedSubtotal = roundUsd(subtotalUsd);
      const checksum = sha256Json({
        id,
        tenantId,
        periodStart,
        periodEnd,
        subtotalUsd: normalizedSubtotal,
        status,
        stripeEventSig,
        lineItems,
      });

      db.prepare(
        `INSERT INTO ${F20_INVOICES_TABLE}
          (id, tenant_id, period_start, period_end, subtotal_usd, status, stripe_event_sig, line_items_json, checksum, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        tenantId,
        periodStart,
        periodEnd,
        normalizedSubtotal,
        status,
        stripeEventSig,
        JSON.stringify(lineItems),
        checksum,
        createdAt,
      );

      const invoice = hydrateInvoice(
        db
          .prepare(
            `SELECT * FROM ${F20_INVOICES_TABLE}
             WHERE id = ? AND tenant_id = ?`,
          )
          .get(id, tenantId),
      );

      const cloudEvent = createEntitlementEvent(
        `${id}:invoice_generated`,
        tenantId,
        {
          invoiceId: invoice.id,
          periodStart: invoice.periodStart,
          periodEnd: invoice.periodEnd,
          subtotalUsd: invoice.subtotalUsd,
          status: invoice.status,
          checksum: invoice.checksum,
        },
      );

      return { invoice, cloudEvent };
    },

    listInvoices({ tenantId, limit = 50 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const rows = db
        .prepare(
          `SELECT * FROM ${F20_INVOICES_TABLE}
           WHERE tenant_id = ?
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(tenantId, safeLimit);

      return rows.map(hydrateInvoice);
    },
  };
}
