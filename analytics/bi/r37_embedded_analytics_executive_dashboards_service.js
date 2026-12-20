import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  CONTRACT,
  CONTRACT_ID,
  DEFAULT_TTL_SEC,
  EVENT_TYPE,
  FEATURE_ID,
  MAX_TTL_SEC,
  SLA_P95_MS,
  buildF23CloudEvent,
  computeP95,
  computeWidgetPayload,
  createDomainError,
  createF23Adapter,
  createSlidingWindowCircuitBreaker,
  signRs256Jwt,
  verifyRs256Jwt,
} from './r37_embedded_analytics_executive_dashboards_adapter.js';

export { CONTRACT, CONTRACT_ID, EVENT_TYPE, FEATURE_ID };

/**
 * Create the Layer 2 service for R32-F23 (R37 Embedded Analytics & Executive Dashboards).
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ privateKeyPem?: string, publicKeyPem?: string }} [keyOptions]
 */
export function createF23Service(db, { privateKeyPem, publicKeyPem } = {}) {
  const adapter = createF23Adapter(db, { privateKeyPem, publicKeyPem });
  const circuitBreaker = createSlidingWindowCircuitBreaker({
    failureThreshold: 5,
    windowMs: 30_000,
    cooldownMs: 30_000,
  });

  /** @type {Map<string, { renders: number, fallbackCount: number, slaCompliantCount: number, latencies: number[] }>} */
  const renderTelemetry = new Map();

  const getOrInitTenantTelemetry = (tenantId) => {
    let entry = renderTelemetry.get(tenantId);
    if (!entry) {
      entry = {
        renders: 0,
        fallbackCount: 0,
        slaCompliantCount: 0,
        latencies: [],
      };
      renderTelemetry.set(tenantId, entry);
    }
    return entry;
  };

  const requireTenant = (tenantId) => {
    if (!tenantId || typeof tenantId !== 'string') {
      throw createDomainError('tenantId is required', 400, 'MISSING_TENANT_ID');
    }
  };

  return {
    contract: CONTRACT,
    contractId: CONTRACT_ID,
    eventType: EVENT_TYPE,
    publicKeyPem: adapter.keys.publicKeyPem,

    /**
     * Create a report schedule entity with optional idempotency key.
     */
    create({
      tenantId,
      actorId = 'system',
      title,
      status = 'active',
      idempotencyKey,
      payload = {},
    }) {
      requireTenant(tenantId);
      if (!title || typeof title !== 'string') {
        throw createDomainError('title is required', 400, 'INVALID_TITLE');
      }
      if (idempotencyKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }

      const start = performance.now();
      const id = crypto.randomUUID();
      const { record, audit } = adapter.insertSchedule({
        tenantId,
        id,
        title,
        status,
        payload,
        actorId,
      });
      const latencyMs = Number((performance.now() - start).toFixed(3));
      adapter.repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      const response = {
        ...record,
        cloudEvent: audit.envelope,
        eventHash: audit.eventHash,
      };
      if (idempotencyKey) {
        adapter.repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    /**
     * Fetch a report schedule strictly scoped to tenantId.
     */
    getById(tenantId, id) {
      requireTenant(tenantId);
      const record = adapter.getScheduleById({ tenantId, id });
      if (!record) {
        throw createDomainError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }
      return record;
    },

    /**
     * List report schedules strictly scoped to tenantId.
     */
    list(tenantId, opts = {}) {
      requireTenant(tenantId);
      return adapter.listSchedules({
        tenantId,
        status: opts.status ?? null,
        limit: opts.limit ?? 50,
        offset: opts.offset ?? 0,
      });
    },

    /**
     * Update a report schedule with optimistic locking (expectedVersion).
     */
    update({
      tenantId,
      actorId = 'system',
      id,
      expectedVersion,
      title,
      status,
      payload,
    }) {
      requireTenant(tenantId);
      const start = performance.now();
      const { record, audit } = adapter.updateSchedule({
        tenantId,
        id,
        expectedVersion,
        title,
        status,
        payload,
        actorId,
      });
      const latencyMs = Number((performance.now() - start).toFixed(3));
      adapter.repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return {
        ...record,
        cloudEvent: audit.envelope,
        eventHash: audit.eventHash,
      };
    },

    /**
     * Remove a report schedule strictly scoped to tenantId.
     */
    remove(tenantId, id, actorId = 'system') {
      requireTenant(tenantId);
      const start = performance.now();
      const result = adapter.deleteSchedule({ tenantId, id, actorId });
      const latencyMs = Number((performance.now() - start).toFixed(3));
      adapter.repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return result;
    },

    /**
     * Mint a short-lived RS256 embedded BI JWT (max ttlSec 900) and persist metadata in SQLite.
     */
    mintEmbedJwt({
      tenantId,
      actorId = 'system',
      dashboardId,
      scopes = ['bi:read'],
      ttlSec = DEFAULT_TTL_SEC,
    }) {
      requireTenant(tenantId);
      if (!dashboardId || typeof dashboardId !== 'string') {
        throw createDomainError(
          'dashboardId is required',
          400,
          'MISSING_DASHBOARD_ID',
        );
      }

      const start = performance.now();
      const parsedTtl = Number(ttlSec);
      const effectiveTtlSec = Number.isFinite(parsedTtl)
        ? Math.min(Math.max(Math.floor(parsedTtl), 1), MAX_TTL_SEC)
        : DEFAULT_TTL_SEC;

      const iat = Math.floor(Date.now() / 1000);
      const exp = iat + effectiveTtlSec;
      const expiresAt = new Date(exp * 1000).toISOString();
      const jti = crypto.randomUUID();
      const tokenRowId = crypto.randomUUID();
      const normalizedScopes = Array.isArray(scopes)
        ? scopes
        : [String(scopes)];

      const claims = {
        iss: 'gods-eye-r32-f23',
        sub: actorId,
        tenantId,
        dashboardId,
        scopes: normalizedScopes,
        jti,
        iat,
        exp,
        contract: CONTRACT,
        contractId: CONTRACT_ID,
      };

      const token = signRs256Jwt({
        claims,
        privateKeyPem: adapter.keys.privateKeyPem,
      });

      adapter.insertEmbedToken({
        id: tokenRowId,
        tenantId,
        dashboardId,
        actorId,
        jti,
        scopes: normalizedScopes,
        expiresAt,
      });

      const audit = adapter.appendAudit({
        tenantId,
        entityId: jti,
        actorId,
        action: 'embed_jwt_minted',
        data: {
          jti,
          dashboardId,
          scopes: normalizedScopes,
          alg: 'RS256',
          ttlSec: effectiveTtlSec,
          expiresAt,
        },
      });

      const latencyMs = Number((performance.now() - start).toFixed(3));
      adapter.repo.recordUsage({
        tenantId,
        actorId,
        action: 'mintEmbedJwt',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        token,
        jti,
        expiresAt,
        alg: 'RS256',
        cloudEvent: audit.envelope,
      };
    },

    /**
     * Verify RS256 signature, expiration, tenant isolation (403 on cross-tenant), and DB revocation (401).
     */
    verifyEmbedJwt({ tenantId, token }) {
      requireTenant(tenantId);
      const start = performance.now();
      const { claims } = verifyRs256Jwt(token, adapter.keys.publicKeyPem);

      const nowSec = Math.floor(Date.now() / 1000);
      if (typeof claims.exp !== 'number' || claims.exp <= nowSec) {
        throw createDomainError('Embed JWT has expired', 401, 'TOKEN_EXPIRED');
      }

      if (claims.tenantId !== tenantId) {
        throw createDomainError(
          'Cross-tenant embed JWT access denied',
          403,
          'TENANT_MISMATCH',
        );
      }

      const tokenRow = adapter.getEmbedTokenByJti({
        tenantId,
        jti: String(claims.jti || ''),
      });
      if (!tokenRow) {
        throw createDomainError(
          'Embed token metadata not found',
          401,
          'TOKEN_NOT_FOUND',
        );
      }
      if (tokenRow.revoked !== 0) {
        throw createDomainError(
          'Embed token has been revoked',
          401,
          'TOKEN_REVOKED',
        );
      }

      const latencyMs = Number((performance.now() - start).toFixed(3));
      adapter.repo.recordUsage({
        tenantId,
        actorId: String(claims.sub || 'embed-viewer'),
        action: 'verifyEmbedJwt',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return { valid: true, claims };
    },

    /**
     * Revoke an embedded BI JWT by marking revoked = 1 in SQLite.
     */
    revokeEmbedToken({ tenantId, jti, actorId = 'system' }) {
      requireTenant(tenantId);
      if (!jti || typeof jti !== 'string') {
        throw createDomainError('jti is required', 400, 'MISSING_JTI');
      }

      const existing = adapter.getEmbedTokenByJti({ tenantId, jti });
      if (!existing) {
        throw createDomainError(
          `Embed token not found: ${jti}`,
          404,
          'TOKEN_NOT_FOUND',
        );
      }

      const updated = adapter.revokeEmbedTokenRow({ tenantId, jti });
      if (!updated) {
        throw createDomainError(
          `Failed to revoke embed token: ${jti}`,
          404,
          'TOKEN_NOT_FOUND',
        );
      }

      const audit = adapter.appendAudit({
        tenantId,
        entityId: jti,
        actorId,
        action: 'embed_jwt_revoked',
        data: { jti, dashboardId: existing.dashboardId, revoked: true },
      });

      adapter.repo.recordUsage({
        tenantId,
        actorId,
        action: 'revokeEmbedToken',
        units: 1,
        latencyMs: 0,
        fallbackUsed: false,
      });

      return {
        revoked: true,
        jti,
        tenantId,
        cloudEvent: audit.envelope,
      };
    },

    /**
     * Render an executive dashboard widget with P95 latency SLA (<250ms),
     * sliding-window circuit breaker (5 fails/30s), [SES-2] fallback, and CloudEvents 1.0 envelope.
     */
    renderWidget({
      tenantId,
      actorId = 'system',
      dashboardId,
      widgetType = 'kpi',
      metrics = [],
      simulateFailure = false,
    }) {
      requireTenant(tenantId);
      if (!dashboardId || typeof dashboardId !== 'string') {
        throw createDomainError(
          'dashboardId is required',
          400,
          'MISSING_DASHBOARD_ID',
        );
      }

      const start = performance.now();
      const cbResult = circuitBreaker.execute(
        () => {
          if (simulateFailure) {
            throw new Error('Simulated BI widget render failure');
          }
          return computeWidgetPayload({
            tenantId,
            dashboardId,
            widgetType,
            metrics,
          });
        },
        ({ reason }) => ({
          tenantId,
          dashboardId,
          widgetType,
          degraded: true,
          fallbackStrategy: '[SES-2]',
          fallbackReason: reason,
          seriesCount: 0,
          summary: { count: 0, sum: 0, avg: 0, min: 0, max: 0 },
          metrics: [],
          renderedAt: new Date().toISOString(),
        }),
      );

      const latencyMs = Number((performance.now() - start).toFixed(3));
      const slaCompliant = latencyMs < SLA_P95_MS;

      const stats = getOrInitTenantTelemetry(tenantId);
      stats.renders += 1;
      if (cbResult.fallbackUsed) stats.fallbackCount += 1;
      if (slaCompliant) stats.slaCompliantCount += 1;
      stats.latencies.push(latencyMs);
      if (stats.latencies.length > 500) stats.latencies.shift();

      adapter.repo.recordUsage({
        tenantId,
        actorId,
        action: 'renderWidget',
        units: 1,
        latencyMs,
        fallbackUsed: cbResult.fallbackUsed,
      });

      const cloudEvent = buildF23CloudEvent({
        subject: `${dashboardId}:widget_rendered`,
        tenantId,
        data: {
          dashboardId,
          widgetType,
          latencyMs,
          slaTargetMs: SLA_P95_MS,
          slaCompliant,
          fallbackUsed: cbResult.fallbackUsed,
          circuitState: cbResult.circuitState,
        },
      });

      return {
        dashboardId,
        widgetType,
        data: cbResult.data,
        latencyMs,
        slaTargetMs: SLA_P95_MS,
        slaCompliant,
        fallbackUsed: cbResult.fallbackUsed,
        circuitState: cbResult.circuitState,
        cloudEvent,
      };
    },

    /**
     * Retrieve tenant-scoped telemetry including usage ledger, token stats, P95 latency, and circuit state.
     */
    getTelemetry(tenantId) {
      requireTenant(tenantId);
      const usage = adapter.repo.getUsageSummary({ tenantId });
      const tokens = adapter.getTokenStats({ tenantId });
      const stats = renderTelemetry.get(tenantId) || {
        renders: 0,
        fallbackCount: 0,
        slaCompliantCount: 0,
        latencies: [],
      };
      const p95LatencyMs = computeP95(stats.latencies);
      const slaComplianceRate =
        stats.renders > 0
          ? Number((stats.slaCompliantCount / stats.renders).toFixed(4))
          : 1;

      return {
        featureId: FEATURE_ID,
        contract: CONTRACT,
        contractId: CONTRACT_ID,
        eventType: EVENT_TYPE,
        tenantId,
        usage,
        tokens,
        widgets: {
          renders: stats.renders,
          fallbackCount: stats.fallbackCount,
          p95LatencyMs,
          slaTargetMs: SLA_P95_MS,
          slaCompliantCount: stats.slaCompliantCount,
          slaComplianceRate,
        },
        circuitBreaker: circuitBreaker.getStats(),
      };
    },
  };
}
