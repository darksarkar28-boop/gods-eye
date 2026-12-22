import crypto from 'node:crypto';
import {
  createF64Adapter,
  F64_CONTRACT,
  F64_EVENT_TYPE,
} from './mcp_geospatial_intelligence_tool_server_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const MAX_RESULT_COUNT = 200;

export const MCP_GEOINT_TOOLS = Object.freeze([
  'get_tracks',
  'check_geofence',
  'estimate_eta',
  'generate_sitrep',
  'query_vessels',
  'query_flights',
  'query_satellites',
  'query_sar_passes',
  'query_outages',
  'query_subsea_cables',
  'query_notams',
  'query_cargo_flows',
]);

const ALLOWED_TOOL_SET = new Set(MCP_GEOINT_TOOLS);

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
    source: '/gods-eye/mcp/geoint-server/r32-f64',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F64 Domain Service: MCP Geospatial-Intelligence Tool Server.
 * Exposes 12 typed GEOINT tools with R22 AOI scope enforcement, anti-mass-scrape
 * result count capping (<= 200), sliding-window circuit breaker + [SES-2] fallback,
 * CloudEvents 1.0 emission, and HMAC-SHA256 signing + timingSafeEqual verification.
 */
export function createF64Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF64Service requires a SQLite database instance');
  }
  const adapter = createF64Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f64-mcp-geoint-hmac-v1')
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

  function signInvocation(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyInvocationSignature(payload, sigHex) {
    const expected = Buffer.from(signInvocation(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F64',
    contract: F64_CONTRACT,
    eventType: F64_EVENT_TYPE,
    tools: MCP_GEOINT_TOOLS,
    verifyInvocationSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F64_EVENT_TYPE, record.id, {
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
        cloudEvent: buildCloudEvent(tenantId, F64_EVENT_TYPE, id, {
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

    invokeTool(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const serverId = String(input.serverId || '').trim();
      const toolName = String(input.toolName || '').trim();
      if (!serverId || !toolName) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'serverId and toolName are required',
        );
      }
      if (!ALLOWED_TOOL_SET.has(toolName)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Unknown MCP GEOINT tool: ${toolName}`,
        );
      }

      const aoiScope = String(input.aoiScope || '*').trim() || '*';
      // R22 AOI scope guard
      if (
        Array.isArray(input.allowedAois) &&
        input.allowedAois.length > 0 &&
        aoiScope !== '*' &&
        !input.allowedAois.includes(aoiScope)
      ) {
        throw createHttpError(
          403,
          'AOI_SCOPE_FORBIDDEN',
          `AOI scope '${aoiScope}' is not permitted for this principal`,
        );
      }

      // Anti-mass-scrape cap: enforce resultCount <= 200
      const requestedCount = Number(input.resultCount ?? 0);
      const resultCount = Number.isFinite(requestedCount)
        ? Math.max(0, Math.min(MAX_RESULT_COUNT, Math.round(requestedCount)))
        : 0;

      let degradedFallback = false;
      let fallbackCode = null;
      if (input.simulateUpstreamFailure === true || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure === true) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackCode = 'SES-2';
      }

      const latencyMs = Number((performance.now() - started).toFixed(3));
      const invocation = adapter.insertInvocation({
        tenantId,
        serverId,
        toolName,
        aoiScope,
        aoiAuthorized: true,
        resultCount,
        latencyMs,
      });

      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'invoke_tool',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signedPayload = {
        id: invocation.id,
        tenantId: invocation.tenantId,
        serverId: invocation.serverId,
        toolName: invocation.toolName,
        aoiScope: invocation.aoiScope,
        aoiAuthorized: invocation.aoiAuthorized,
        resultCount: invocation.resultCount,
        checksum: invocation.checksum,
      };
      const signature = signInvocation(signedPayload);

      return {
        ...invocation,
        toolCount: MCP_GEOINT_TOOLS.length,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F64_EVENT_TYPE, invocation.id, {
          serverId: invocation.serverId,
          toolName: invocation.toolName,
          aoiScope: invocation.aoiScope,
          resultCount: invocation.resultCount,
          degradedFallback,
          fallbackCode,
        }),
      };
    },

    listInvocations(tenantId, serverId, limit = 50) {
      return adapter.listInvocations(tenantId, serverId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F64',
        contract: F64_CONTRACT,
        tenantId,
        serversCount: adapter.list({ tenantId, limit: 1000, offset: 0 }).length,
        invocationsCount: adapter.countInvocations(tenantId),
        toolCount: MCP_GEOINT_TOOLS.length,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
