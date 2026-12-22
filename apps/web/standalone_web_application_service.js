import crypto from 'node:crypto';
import { buildCloudEvent } from '../../core/db/sqliteClient.js';
import {
  F38_CONTRACT,
  F38_EVENT_TYPE,
  F38_TABLE,
  createF38Adapter,
} from './standalone_web_application_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const CIRCUIT_COOLDOWN_MS = 30_000;

export const F38_ROUTE_MANIFEST = Object.freeze([
  {
    path: '/globe',
    id: 'globe',
    label: 'Live Globe',
    chunk: 'routes/globe',
    requiresAuth: true,
    wcagStatus: 'aa-pass',
  },
  {
    path: '/rooms/:id',
    id: 'rooms',
    label: 'Collaborative Rooms',
    chunk: 'routes/rooms',
    requiresAuth: true,
    wcagStatus: 'aa-pass',
  },
  {
    path: '/alerts',
    id: 'alerts',
    label: 'Alerts & Geofences',
    chunk: 'routes/alerts',
    requiresAuth: true,
    wcagStatus: 'aa-pass',
  },
  {
    path: '/sql',
    id: 'sql',
    label: 'SQL Workbench',
    chunk: 'routes/sql',
    requiresAuth: true,
    wcagStatus: 'aa-pass',
  },
  {
    path: '/exports',
    id: 'exports',
    label: 'Exports & Reports',
    chunk: 'routes/exports',
    requiresAuth: true,
    wcagStatus: 'aa-pass',
  },
]);

export const F38_COMMAND_PALETTE = Object.freeze({
  shortcut: 'Mod+K',
  shortcuts: ['Cmd+K', 'Ctrl+K'],
  ariaLabel: 'Global command palette',
  actions: [
    {
      id: 'nav.globe',
      title: 'Go to Live Globe',
      routePath: '/globe',
      category: 'navigation',
    },
    {
      id: 'nav.rooms',
      title: 'Open War Room',
      routePath: '/rooms/:id',
      category: 'navigation',
    },
    {
      id: 'nav.alerts',
      title: 'Manage Alerts & Geofences',
      routePath: '/alerts',
      category: 'navigation',
    },
    {
      id: 'nav.sql',
      title: 'Open SQL Workbench',
      routePath: '/sql',
      category: 'navigation',
    },
    {
      id: 'nav.exports',
      title: 'View Exports & Reports',
      routePath: '/exports',
      category: 'navigation',
    },
    {
      id: 'workspace.switch_tenant',
      title: 'Switch Workspace / Tenant',
      routePath: '/globe',
      category: 'workspace',
    },
  ],
});

export const F38_ONBOARDING_CHECKLIST = Object.freeze([
  {
    stepKey: 'connect_feed',
    title: 'Connect a live telemetry feed',
    routePath: '/globe',
    estimatedSeconds: 25,
    order: 1,
  },
  {
    stepKey: 'configure_geofence',
    title: 'Configure your first geofence alert',
    routePath: '/alerts',
    estimatedSeconds: 25,
    order: 2,
  },
  {
    stepKey: 'invite_teammate',
    title: 'Invite a teammate to a room',
    routePath: '/rooms/:id',
    estimatedSeconds: 20,
    order: 3,
  },
  {
    stepKey: 'create_api_key',
    title: 'Create a scoped API key',
    routePath: '/sql',
    estimatedSeconds: 20,
    order: 4,
  },
  {
    stepKey: 'verify_export',
    title: 'Verify a snapshot export',
    routePath: '/exports',
    estimatedSeconds: 20,
    order: 5,
  },
]);

const ONBOARDING_STEP_MAP = new Map(
  F38_ONBOARDING_CHECKLIST.map((item) => [item.stepKey, item]),
);

const CWV_BUDGET = Object.freeze({
  lcpMs: 1200,
  cls: 0.05,
  inpMs: 100,
});

function createSlidingWindowCircuitBreaker({
  failureThreshold = CIRCUIT_FAILURE_THRESHOLD,
  windowMs = CIRCUIT_WINDOW_MS,
  cooldownMs = CIRCUIT_COOLDOWN_MS,
} = {}) {
  let failureTimestamps = [];
  let openUntil = 0;

  function prune(nowMs) {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts > cutoff);
  }

  function getState(nowMs = Date.now()) {
    if (openUntil > nowMs) return 'OPEN';
    if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
    prune(nowMs);
    return failureTimestamps.length > 0 ? 'DEGRADED' : 'CLOSED';
  }

  function getSnapshot(nowMs = Date.now()) {
    prune(nowMs);
    return {
      state: getState(nowMs),
      recentFailures: failureTimestamps.length,
      failureThreshold,
      windowMs,
      cooldownMs,
      openUntil: openUntil > nowMs ? new Date(openUntil).toISOString() : null,
    };
  }

  async function execute(primaryFn, fallbackFn, nowMs = Date.now()) {
    if (openUntil > nowMs) {
      const data = await fallbackFn({ reason: 'circuit_open' });
      return {
        data,
        fallbackUsed: true,
        circuitState: 'OPEN',
        banner:
          '[SES-2] Degraded mode active: workspace bootstrap is serving deterministic local shell metadata while upstream recovery completes.',
      };
    }

    try {
      const data = await primaryFn();
      failureTimestamps = [];
      openUntil = 0;
      return {
        data,
        fallbackUsed: false,
        circuitState: 'CLOSED',
        banner: null,
      };
    } catch (err) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openUntil = nowMs + cooldownMs;
      }
      const nextState = openUntil > nowMs ? 'OPEN' : 'DEGRADED';
      const data = await fallbackFn({
        reason: err?.message || 'bootstrap_error',
      });
      return {
        data,
        fallbackUsed: true,
        circuitState: nextState,
        banner:
          '[SES-2] Degraded mode active: workspace bootstrap fell back to cached shell configuration.',
      };
    }
  }

  function reset() {
    failureTimestamps = [];
    openUntil = 0;
  }

  return {
    getState,
    getSnapshot,
    execute,
    reset,
  };
}

function buildOnboardingSummary(persistedSteps) {
  const byKey = new Map(persistedSteps.map((s) => [s.stepKey, s]));
  const items = F38_ONBOARDING_CHECKLIST.map((def) => {
    const saved = byKey.get(def.stepKey);
    return {
      stepKey: def.stepKey,
      title: def.title,
      routePath: saved?.routePath || def.routePath,
      order: def.order,
      estimatedSeconds: def.estimatedSeconds,
      completed: Boolean(saved?.completed),
      prefs: saved?.prefs || {},
      wcagStatus: saved?.wcagStatus || 'aa-pass',
      checksum: saved?.checksum || null,
      updatedAt: saved?.updatedAt || null,
    };
  });
  const completedCount = items.filter((item) => item.completed).length;
  const totalCount = items.length;
  const targetSeconds = items.reduce(
    (sum, item) => sum + item.estimatedSeconds,
    0,
  );
  return {
    items,
    completedCount,
    totalCount,
    percentComplete:
      totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0,
    targetDurationSeconds: targetSeconds,
    withinTwoMinutes: targetSeconds <= 120,
  };
}

function createBadRequestError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.code = 'BAD_REQUEST';
  return err;
}

/**
 * Create the domain service for R32-F38 (Standalone Web Application).
 *
 * @param {{ db: import('node:sqlite').DatabaseSync }} params
 */
export function createF38Service({ db }) {
  const adapter = createF38Adapter(db);
  const circuitBreaker = createSlidingWindowCircuitBreaker();

  function create(tenantId, actorId, input = {}, { idempotencyKey } = {}) {
    const startMs = performance.now();
    const effectiveKey = idempotencyKey || input?.idempotencyKey;
    if (effectiveKey) {
      const cached = adapter.getIdempotent({
        tenantId,
        idempotencyKey: effectiveKey,
      });
      if (cached) {
        return cached;
      }
    }

    const sessionId = input?.id || `sess_${crypto.randomUUID()}`;
    const title =
      typeof input?.title === 'string' && input.title.trim()
        ? input.title.trim()
        : `Workspace Session ${sessionId.slice(0, 12)}`;
    const status =
      typeof input?.status === 'string' && input.status.trim()
        ? input.status.trim()
        : 'active';

    const payload = {
      routeManifest: F38_ROUTE_MANIFEST.map((r) => r.path),
      activeRoute: input?.activeRoute || '/globe',
      theme: input?.theme || 'system',
      locale: input?.locale || 'en-US',
      wcagStatus: 'aa-pass',
      coreWebVitalsBudget: { ...CWV_BUDGET },
      siblingServicesRequired: false,
      workspaceSwitcher: {
        activeTenantId: tenantId,
        availableTenants: Array.isArray(input?.availableTenants)
          ? input.availableTenants
          : [tenantId],
      },
      commandPaletteShortcut: F38_COMMAND_PALETTE.shortcut,
      metadata:
        input?.metadata && typeof input.metadata === 'object'
          ? input.metadata
          : {},
    };

    const { record, audit } = adapter.create({
      tenantId,
      id: sessionId,
      title,
      status,
      payload,
      actorId,
    });

    const response = {
      ...record,
      contract: F38_CONTRACT,
      eventType: F38_EVENT_TYPE,
      auditEvent: audit.envelope,
      auditHash: audit.eventHash,
    };

    if (effectiveKey) {
      adapter.saveIdempotent({
        tenantId,
        idempotencyKey: effectiveKey,
        response,
      });
    }

    adapter.recordUsage({
      tenantId,
      actorId,
      action: 'session.create',
      units: 1,
      latencyMs: performance.now() - startMs,
      fallbackUsed: false,
    });

    return response;
  }

  function get(tenantId, id) {
    return adapter.getById({ tenantId, id });
  }

  function list(tenantId, { limit = 50, offset = 0, status = null } = {}) {
    return adapter.list({ tenantId, limit, offset, status });
  }

  function update(tenantId, actorId, id, patch = {}, { expectedVersion } = {}) {
    const startMs = performance.now();
    const existing = adapter.getById({ tenantId, id });
    if (!existing) return null;

    const mergedPayload = {
      ...existing.payload,
      ...(patch?.payload && typeof patch.payload === 'object'
        ? patch.payload
        : {}),
      ...(patch?.activeRoute ? { activeRoute: patch.activeRoute } : {}),
      ...(patch?.theme ? { theme: patch.theme } : {}),
      ...(patch?.locale ? { locale: patch.locale } : {}),
      ...(patch?.metadata && typeof patch.metadata === 'object'
        ? {
            metadata: {
              ...(existing.payload?.metadata || {}),
              ...patch.metadata,
            },
          }
        : {}),
      wcagStatus: 'aa-pass',
      siblingServicesRequired: false,
    };

    const effectiveVersion =
      expectedVersion !== undefined
        ? Number(expectedVersion)
        : patch?.expectedVersion !== undefined
          ? Number(patch.expectedVersion)
          : undefined;

    const { record, audit } = adapter.update({
      tenantId,
      id,
      expectedVersion: effectiveVersion,
      title: patch?.title !== undefined ? patch.title : existing.title,
      status: patch?.status !== undefined ? patch.status : existing.status,
      payload: mergedPayload,
      actorId,
    });

    adapter.recordUsage({
      tenantId,
      actorId,
      action: 'session.update',
      units: 1,
      latencyMs: performance.now() - startMs,
      fallbackUsed: false,
    });

    return {
      ...record,
      contract: F38_CONTRACT,
      eventType: F38_EVENT_TYPE,
      auditEvent: audit.envelope,
      auditHash: audit.eventHash,
    };
  }

  function remove(tenantId, id, actorId) {
    const existing = adapter.getById({ tenantId, id });
    if (!existing) return null;

    const { deletedCount } = adapter.deleteStepsForSession({
      tenantId,
      sessionId: id,
    });
    const deleted = adapter.delete({ tenantId, id, actorId });
    return {
      ...deleted,
      deletedOnboardingSteps: deletedCount,
    };
  }

  function updateOnboardingStep(tenantId, actorId, input = {}) {
    const startMs = performance.now();
    const sessionId =
      typeof input?.sessionId === 'string' && input.sessionId.trim()
        ? input.sessionId.trim()
        : null;
    const stepKey =
      typeof input?.stepKey === 'string' && input.stepKey.trim()
        ? input.stepKey.trim()
        : null;

    if (!sessionId) {
      throw createBadRequestError('sessionId is required');
    }
    if (!stepKey) {
      throw createBadRequestError('stepKey is required');
    }

    const definition = ONBOARDING_STEP_MAP.get(stepKey);
    const routePath =
      (typeof input?.routePath === 'string' && input.routePath.trim()) ||
      definition?.routePath ||
      '/globe';
    const wcagStatus =
      (typeof input?.wcagStatus === 'string' && input.wcagStatus.trim()) ||
      'aa-pass';
    const completed =
      input?.completed !== undefined ? Boolean(input.completed) : true;
    const prefs =
      input?.prefs &&
      typeof input.prefs === 'object' &&
      !Array.isArray(input.prefs)
        ? input.prefs
        : {};

    const step = adapter.upsertStep({
      tenantId,
      sessionId,
      stepKey,
      routePath,
      completed,
      prefs,
      wcagStatus,
    });

    const allSteps = adapter.listSteps({ tenantId, sessionId, limit: 50 });
    const summary = buildOnboardingSummary(allSteps);
    const cloudEvent = buildCloudEvent({
      type: F38_EVENT_TYPE,
      source: '/gods-eye/r32-f38',
      subject: `${sessionId}:onboarding:${stepKey}`,
      tenantId,
      data: {
        sessionId,
        stepKey,
        routePath,
        completed,
        wcagStatus,
        checksum: step.checksum,
        completedCount: summary.completedCount,
        totalCount: summary.totalCount,
      },
    });

    adapter.recordUsage({
      tenantId,
      actorId,
      action: 'onboarding.upsert',
      units: 1,
      latencyMs: performance.now() - startMs,
      fallbackUsed: false,
    });

    return {
      step,
      onboarding: summary,
      cloudEvent,
      contract: F38_CONTRACT,
    };
  }

  function listOnboardingSteps(tenantId, sessionId) {
    const steps = adapter.listSteps({ tenantId, sessionId, limit: 50 });
    return {
      sessionId,
      steps,
      onboarding: buildOnboardingSummary(steps),
    };
  }

  async function bootstrapSession(tenantId, actorId, options = {}) {
    const startMs = performance.now();
    const simulateFailure = Boolean(options?.simulateFailure);
    const requestedSessionId =
      typeof options?.sessionId === 'string' && options.sessionId.trim()
        ? options.sessionId.trim()
        : null;

    const result = await circuitBreaker.execute(
      async () => {
        if (simulateFailure) {
          throw new Error('Simulated workspace bootstrap upstream failure');
        }
        let session = requestedSessionId
          ? adapter.getById({ tenantId, id: requestedSessionId })
          : null;
        if (!session) {
          const listed = adapter.list({ tenantId, limit: 1 });
          session = listed.items[0] || null;
        }
        const steps = adapter.listSteps({
          tenantId,
          sessionId: session?.id || requestedSessionId || null,
          limit: 50,
        });
        return {
          session,
          onboarding: buildOnboardingSummary(steps),
          degradedMode: false,
        };
      },
      async ({ reason }) => ({
        session: null,
        onboarding: buildOnboardingSummary([]),
        degradedMode: true,
        degradedReason: reason,
      }),
    );

    const payload = {
      contract: F38_CONTRACT,
      eventType: F38_EVENT_TYPE,
      tableName: F38_TABLE,
      actorId,
      tenantId,
      session: result.data.session,
      routeManifest: F38_ROUTE_MANIFEST,
      commandPalette: F38_COMMAND_PALETTE,
      workspaceSwitcher: {
        activeTenantId: tenantId,
        availableTenants: Array.isArray(options?.availableTenants)
          ? options.availableTenants
          : [tenantId],
        switchingEnabled: true,
      },
      onboarding: result.data.onboarding,
      featureFlags: {
        standaloneWebShell: true,
        commandPaletteV2: true,
        guidedOnboarding: true,
        degradedModeBanner: result.fallbackUsed,
      },
      wcagStatus: 'aa-pass',
      coreWebVitalsBudget: { ...CWV_BUDGET },
      standalone: {
        siblingServicesRequired: false,
        mode: result.fallbackUsed ? 'degraded-local-shell' : 'standalone-live',
      },
      degradedMode: result.fallbackUsed,
      banner: result.banner,
      circuitBreaker: circuitBreaker.getSnapshot(),
      ...(result.data.degradedReason
        ? { degradedReason: result.data.degradedReason }
        : {}),
    };

    const checksum = adapter.digestPayload(payload);
    const cloudEvent = buildCloudEvent({
      type: F38_EVENT_TYPE,
      source: '/gods-eye/r32-f38',
      subject: `session:bootstrap:${tenantId}`,
      tenantId,
      data: {
        sessionId: result.data.session?.id || null,
        degradedMode: result.fallbackUsed,
        circuitState: result.circuitState,
        wcagStatus: 'aa-pass',
        siblingServicesRequired: false,
        checksum,
      },
    });

    adapter.recordUsage({
      tenantId,
      actorId,
      action: 'session.bootstrap',
      units: 1,
      latencyMs: performance.now() - startMs,
      fallbackUsed: result.fallbackUsed,
    });

    return {
      ...payload,
      checksum,
      cloudEvent,
    };
  }

  function getTelemetry(tenantId) {
    const sessions = adapter.list({ tenantId, limit: 1 });
    const usage = adapter.getUsageSummary({ tenantId });
    const totalOnboardingSteps = adapter.countSteps({ tenantId });
    const completedOnboardingSteps = adapter.countSteps({
      tenantId,
      completedOnly: true,
    });
    const cb = circuitBreaker.getSnapshot();

    return {
      featureId: 'R32-F38',
      contract: F38_CONTRACT,
      eventType: F38_EVENT_TYPE,
      tableName: F38_TABLE,
      tenantId,
      sessionCount: sessions.total,
      onboarding: {
        totalSteps: totalOnboardingSteps,
        completedSteps: completedOnboardingSteps,
        targetDurationSeconds: 110,
      },
      wcagStatus: 'aa-pass',
      coreWebVitalsBudget: { ...CWV_BUDGET },
      siblingServicesRequired: false,
      circuitBreaker: cb,
      degradedMode: cb.state === 'OPEN',
      banner:
        cb.state === 'OPEN'
          ? '[SES-2] Degraded mode active: circuit breaker is open.'
          : null,
      usage,
    };
  }

  return {
    create,
    get,
    list,
    update,
    remove,
    bootstrapSession,
    updateOnboardingStep,
    listOnboardingSteps,
    getTelemetry,
    getCircuitBreakerState: () => circuitBreaker.getSnapshot(),
    resetCircuitBreaker: () => circuitBreaker.reset(),
  };
}
