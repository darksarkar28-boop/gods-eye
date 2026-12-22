import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  buildCloudEvent,
  createCircuitBreaker,
  sha256Json,
} from '../../core/db/sqliteClient.js';
import {
  F12_CONTRACT,
  F12_EVENT_TYPE,
  F12_TABLE,
  createF12Adapter,
} from './typed_mcp_server_tool_schema_contract_adapter.js';

const PROXY_SLA_MS = 8;
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;

function createServiceError(statusCode, code, message, details = undefined) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.status = statusCode;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
    err.errors = details;
  }
  return err;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function matchesJsonType(value, expectedType) {
  switch (expectedType) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainObject(value);
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]),
    );
  }
  return false;
}

function validateNode(schema, value, path, errors) {
  if (!isPlainObject(schema)) {
    errors.push({
      path,
      keyword: 'schema',
      message: 'Schema definition must be a plain object',
    });
    return;
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type)
      ? schema.type
      : [schema.type];
    const typeMatched = allowedTypes.some((t) => matchesJsonType(value, t));
    if (!typeMatched) {
      errors.push({
        path,
        keyword: 'type',
        message: `Expected ${allowedTypes.join(' | ')} at ${path}`,
      });
      return;
    }
  }

  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some((candidate) =>
      deepEqual(value, candidate),
    );
    if (!matched) {
      errors.push({
        path,
        keyword: 'enum',
        message: `Value at ${path} must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`,
      });
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push({
        path,
        keyword: 'minimum',
        message: `Value at ${path} (${value}) is less than minimum ${schema.minimum}`,
      });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push({
        path,
        keyword: 'maximum',
        message: `Value at ${path} (${value}) exceeds maximum ${schema.maximum}`,
      });
    }
  }

  if (typeof value === 'string') {
    if (
      typeof schema.minLength === 'number' &&
      value.length < schema.minLength
    ) {
      errors.push({
        path,
        keyword: 'minLength',
        message: `String at ${path} length (${value.length}) is less than minLength ${schema.minLength}`,
      });
    }
    if (
      typeof schema.maxLength === 'number' &&
      value.length > schema.maxLength
    ) {
      errors.push({
        path,
        keyword: 'maxLength',
        message: `String at ${path} length (${value.length}) exceeds maxLength ${schema.maxLength}`,
      });
    }
  }

  if (Array.isArray(value) && isPlainObject(schema.items)) {
    for (let i = 0; i < value.length; i += 1) {
      validateNode(schema.items, value[i], `${path}[${i}]`, errors);
    }
  }

  if (isPlainObject(value)) {
    const properties = isPlainObject(schema.properties)
      ? schema.properties
      : {};

    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (
          !Object.prototype.hasOwnProperty.call(value, reqKey) ||
          value[reqKey] === undefined
        ) {
          errors.push({
            path: path === '$' ? `$.${reqKey}` : `${path}.${reqKey}`,
            keyword: 'required',
            message: `Missing required property '${reqKey}'`,
          });
        }
      }
    }

    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(properties, key)) {
          errors.push({
            path: path === '$' ? `$.${key}` : `${path}.${key}`,
            keyword: 'additionalProperties',
            message: `Additional property '${key}' is not allowed`,
          });
        }
      }
    }

    for (const [propName, propSchema] of Object.entries(properties)) {
      if (
        Object.prototype.hasOwnProperty.call(value, propName) &&
        value[propName] !== undefined
      ) {
        const nextPath = path === '$' ? `$.${propName}` : `${path}.${propName}`;
        validateNode(propSchema, value[propName], nextPath, errors);
      }
    }
  }
}

/**
 * Strict JSON-Schema parameter validator.
 * Checks `required`, `properties` types (`string`, `number`, `integer`, `boolean`,
 * `array`, `object`), `enum`, `minimum`/`maximum`, `minLength`/`maxLength`,
 * and `additionalProperties === false`.
 *
 * @param {object} schema
 * @param {unknown} params
 * @returns {{ valid: boolean, errors: Array<{ path: string, keyword: string, message: string }> }}
 */
export function validateJsonSchemaParams(schema, params) {
  const errors = [];
  if (!isPlainObject(schema)) {
    return {
      valid: false,
      errors: [
        {
          path: '$',
          keyword: 'schema',
          message: 'Tool schema must be a plain object',
        },
      ],
    };
  }

  const effectiveSchema =
    schema.type === undefined ? { ...schema, type: 'object' } : schema;
  validateNode(effectiveSchema, params, '$', errors);
  return {
    valid: errors.length === 0,
    errors,
  };
}

function assertSigningSecret(signingSecret) {
  if (typeof signingSecret !== 'string' || signingSecret.trim().length === 0) {
    throw createServiceError(
      500,
      'MCP_SIGNING_SECRET_REQUIRED',
      'signingSecret is required and must be a non-empty string',
    );
  }
  return signingSecret;
}

function timingSafeEqualString(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Issue an R22 HMAC-SHA256 signed capability token.
 * Fail-closed if `signingSecret` is missing.
 *
 * @param {{ tenantId: string, actorId: string, capabilities: string[], ttlSeconds?: number }} claims
 * @param {string} signingSecret
 * @returns {string}
 */
export function issueCapabilityToken(
  { tenantId, actorId, capabilities, ttlSeconds = 300 } = {},
  signingSecret,
) {
  const secret = assertSigningSecret(signingSecret);
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    throw createServiceError(
      400,
      'MCP_INVALID_TOKEN_CLAIMS',
      'tenantId must be a non-empty string',
    );
  }
  if (typeof actorId !== 'string' || !actorId.trim()) {
    throw createServiceError(
      400,
      'MCP_INVALID_TOKEN_CLAIMS',
      'actorId must be a non-empty string',
    );
  }
  if (
    !Array.isArray(capabilities) ||
    capabilities.some((c) => typeof c !== 'string' || !c.trim())
  ) {
    throw createServiceError(
      400,
      'MCP_INVALID_TOKEN_CLAIMS',
      'capabilities must be an array of non-empty strings',
    );
  }
  if (typeof ttlSeconds !== 'number' || !Number.isFinite(ttlSeconds)) {
    throw createServiceError(
      400,
      'MCP_INVALID_TOKEN_CLAIMS',
      'ttlSeconds must be a finite number',
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    v: 'r22.v1',
    jti: crypto.randomUUID(),
    tenantId: tenantId.trim(),
    actorId: actorId.trim(),
    capabilities: capabilities.map((c) => c.trim()),
    iat: nowSec,
    exp: nowSec + Math.floor(ttlSeconds),
  };

  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString(
    'base64url',
  );
  const signature = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${signature}`;
}

/**
 * Verify an R22 HMAC-SHA256 capability token using constant-time comparison.
 * Throws structured HTTP errors:
 * - 401 `MCP_CAPABILITY_INVALID` (missing/malformed/bad signature)
 * - 401 `MCP_CAPABILITY_EXPIRED` (expired token)
 * - 403 `MCP_TENANT_MISMATCH` (tenant mismatch)
 * - 403 `MCP_CAPABILITY_DENIED` (missing required capability)
 *
 * @param {string} token
 * @param {{ tenantId?: string, requiredCapability?: string }} [policy]
 * @param {string} signingSecret
 */
export function verifyCapabilityToken(
  token,
  { tenantId, requiredCapability } = {},
  signingSecret,
) {
  const secret = assertSigningSecret(signingSecret);
  if (typeof token !== 'string' || !token.includes('.')) {
    throw createServiceError(
      401,
      'MCP_CAPABILITY_INVALID',
      'Missing or malformed capability token',
    );
  }

  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw createServiceError(
      401,
      'MCP_CAPABILITY_INVALID',
      'Malformed capability token structure',
    );
  }

  const [encoded, providedSig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(encoded)
    .digest('base64url');

  if (!timingSafeEqualString(providedSig, expectedSig)) {
    throw createServiceError(
      401,
      'MCP_CAPABILITY_INVALID',
      'Invalid capability token signature',
    );
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
  } catch {
    throw createServiceError(
      401,
      'MCP_CAPABILITY_INVALID',
      'Corrupted capability token payload',
    );
  }

  if (
    !isPlainObject(payload) ||
    typeof payload.tenantId !== 'string' ||
    !payload.tenantId.trim() ||
    typeof payload.actorId !== 'string' ||
    !payload.actorId.trim() ||
    !Array.isArray(payload.capabilities) ||
    typeof payload.exp !== 'number'
  ) {
    throw createServiceError(
      401,
      'MCP_CAPABILITY_INVALID',
      'Incomplete capability token claims',
    );
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.exp <= nowSec) {
    throw createServiceError(
      401,
      'MCP_CAPABILITY_EXPIRED',
      'Capability token has expired',
    );
  }

  if (tenantId && payload.tenantId !== tenantId) {
    throw createServiceError(
      403,
      'MCP_TENANT_MISMATCH',
      `Capability token tenant '${payload.tenantId}' does not match requested tenant '${tenantId}'`,
    );
  }

  if (
    requiredCapability &&
    !payload.capabilities.includes(requiredCapability) &&
    !payload.capabilities.includes('*')
  ) {
    throw createServiceError(
      403,
      'MCP_CAPABILITY_DENIED',
      `Capability '${requiredCapability}' is not granted by token`,
    );
  }

  return {
    valid: true,
    jti: payload.jti,
    tenantId: payload.tenantId,
    actorId: payload.actorId,
    capabilities: [...payload.capabilities],
    iat: payload.iat,
    exp: payload.exp,
  };
}

function createSlidingWindowBreaker({
  failureThreshold = BREAKER_FAILURE_THRESHOLD,
  windowMs = BREAKER_WINDOW_MS,
  now = () => Date.now(),
} = {}) {
  const baseBreaker = createCircuitBreaker({
    failureThreshold,
    cooldownMs: windowMs,
    windowMs,
  });

  if (
    baseBreaker &&
    typeof baseBreaker.recordSuccess === 'function' &&
    typeof baseBreaker.recordFailure === 'function' &&
    typeof baseBreaker.isOpen === 'function' &&
    typeof baseBreaker.snapshot === 'function'
  ) {
    return baseBreaker;
  }

  let failureTimestamps = [];
  let openedAt = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts > cutoff);
    if (openedAt > 0 && nowMs - openedAt >= windowMs) {
      openedAt = 0;
    }
  };

  return {
    recordSuccess() {
      failureTimestamps = [];
      openedAt = 0;
    },
    recordFailure(nowMs = now()) {
      prune(nowMs);
      failureTimestamps.push(nowMs);
      if (failureTimestamps.length >= failureThreshold) {
        openedAt = nowMs;
      }
      return this.snapshot(nowMs);
    },
    isOpen(nowMs = now()) {
      prune(nowMs);
      return openedAt > 0 && nowMs - openedAt < windowMs;
    },
    snapshot(nowMs = now()) {
      prune(nowMs);
      const open = openedAt > 0 && nowMs - openedAt < windowMs;
      return {
        state: open ? 'OPEN' : 'CLOSED',
        isOpen: open,
        failuresInWindow: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openedAt: open ? new Date(openedAt).toISOString() : null,
        retryAfterMs: open ? Math.max(0, windowMs - (nowMs - openedAt)) : 0,
      };
    },
    reset() {
      failureTimestamps = [];
      openedAt = 0;
      if (typeof baseBreaker?.reset === 'function') {
        baseBreaker.reset();
      }
    },
  };
}

function executeDeterministicTool({
  tenantId,
  actorId,
  toolName,
  toolVersion,
  params,
  invocationId,
}) {
  const executedAt = new Date().toISOString();
  const resultDigest = sha256Json({
    tenantId,
    toolName,
    toolVersion,
    params,
  });
  return {
    ok: true,
    contract: F12_CONTRACT,
    invocationId,
    tenantId,
    toolName,
    toolVersion,
    executedBy: actorId,
    params,
    resultDigest,
    executedAt,
  };
}

/**
 * Create the Layer 2 service for R32-F12 (Typed MCP Server & Tool-Schema Contract).
 *
 * Fail-closed: `options.signingSecret` is strictly required with no hardcoded fallback.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ signingSecret: string, failureThreshold?: number, windowMs?: number, now?: () => number }} options
 */
export function createF12Service(db, options = {}) {
  const signingSecret = assertSigningSecret(options?.signingSecret);
  const adapter = createF12Adapter(db);
  const breaker = createSlidingWindowBreaker({
    failureThreshold: options?.failureThreshold ?? BREAKER_FAILURE_THRESHOLD,
    windowMs: options?.windowMs ?? BREAKER_WINDOW_MS,
    now: options?.now ?? (() => Date.now()),
  });

  return {
    contract: F12_CONTRACT,
    eventType: F12_EVENT_TYPE,
    tableName: F12_TABLE,

    issueCapabilityToken(claims) {
      return issueCapabilityToken(claims, signingSecret);
    },

    verifyCapabilityToken(token, policy) {
      return verifyCapabilityToken(token, policy, signingSecret);
    },

    registerTool({
      tenantId,
      actorId,
      createdBy,
      toolName,
      toolVersion = '1.0.0',
      schema,
      requiredCapability,
      requiresApproval = false,
    } = {}) {
      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw createServiceError(
          400,
          'MCP_INVALID_TOOL_DEFINITION',
          'tenantId is required',
        );
      }
      if (typeof toolName !== 'string' || !toolName.trim()) {
        throw createServiceError(
          400,
          'MCP_INVALID_TOOL_DEFINITION',
          'toolName is required',
        );
      }
      if (!isPlainObject(schema)) {
        throw createServiceError(
          400,
          'MCP_INVALID_TOOL_DEFINITION',
          'schema must be a valid JSON Schema object',
        );
      }
      if (
        typeof requiredCapability !== 'string' ||
        !requiredCapability.trim()
      ) {
        throw createServiceError(
          400,
          'MCP_INVALID_TOOL_DEFINITION',
          'requiredCapability is required',
        );
      }

      return adapter.upsertTool({
        tenantId: tenantId.trim(),
        toolName: toolName.trim(),
        toolVersion: String(toolVersion || '1.0.0').trim(),
        schema,
        requiredCapability: requiredCapability.trim(),
        requiresApproval: Boolean(requiresApproval),
        createdBy: String(actorId || createdBy || 'system').trim(),
      });
    },

    listTools(tenantIdOrOptions) {
      const tenantId =
        typeof tenantIdOrOptions === 'string'
          ? tenantIdOrOptions
          : tenantIdOrOptions?.tenantId;
      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw createServiceError(
          400,
          'MCP_TENANT_REQUIRED',
          'tenantId is required to list tools',
        );
      }
      return adapter.listTools(tenantId.trim());
    },

    invokeTool({
      tenantId,
      actorId,
      toolName,
      params = {},
      capabilityToken,
      idempotencyKey = null,
      simulateFailure = false,
    } = {}) {
      const startMs = performance.now();

      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw createServiceError(
          400,
          'MCP_TENANT_REQUIRED',
          'tenantId is required',
        );
      }
      if (typeof toolName !== 'string' || !toolName.trim()) {
        throw createServiceError(
          400,
          'MCP_TOOL_NAME_REQUIRED',
          'toolName is required',
        );
      }

      const normalizedTenant = tenantId.trim();
      const normalizedToolName = toolName.trim();

      const tool = adapter.getToolByName(normalizedTenant, normalizedToolName);
      if (!tool) {
        throw createServiceError(
          404,
          'MCP_TOOL_NOT_FOUND',
          `Tool '${normalizedToolName}' is not registered for tenant '${normalizedTenant}'`,
        );
      }

      const verifiedClaims = verifyCapabilityToken(
        capabilityToken,
        {
          tenantId: normalizedTenant,
          requiredCapability: tool.requiredCapability,
        },
        signingSecret,
      );

      const validation = validateJsonSchemaParams(tool.schema, params);
      if (!validation.valid) {
        throw createServiceError(
          400,
          'MCP_SCHEMA_VALIDATION_FAILED',
          `Parameters failed schema validation for tool '${normalizedToolName}'`,
          validation.errors,
        );
      }

      const effectiveActor = String(
        actorId || verifiedClaims.actorId || 'system',
      ).trim();

      if (idempotencyKey) {
        const existing = adapter.findInvocationByIdempotencyKey(
          normalizedTenant,
          idempotencyKey,
        );
        if (existing) {
          const proxyOverheadMs = Number(
            (performance.now() - startMs).toFixed(3),
          );
          return {
            status: existing.status,
            invocation: existing,
            output: existing.payload?.output ?? null,
            proxyOverheadMs,
            slaCompliant: proxyOverheadMs < PROXY_SLA_MS,
            cloudEvent: existing.payload?.cloudEvent ?? null,
            idempotentReplay: true,
          };
        }
      }

      if (breaker.isOpen()) {
        const proxyOverheadMs = Number(
          (performance.now() - startMs).toFixed(3),
        );
        return {
          status: 'degraded',
          degraded: true,
          fallbackUsed: true,
          fallbackPolicy: '[SES-2]',
          reason: 'circuit_open',
          toolName: tool.toolName,
          output: {
            ok: false,
            degraded: true,
            fallbackPolicy: '[SES-2]',
            toolName: tool.toolName,
            message:
              '[SES-2] Circuit breaker is open; returning deterministic degraded fallback',
          },
          circuitBreaker: breaker.snapshot(),
          proxyOverheadMs,
          slaCompliant: proxyOverheadMs < PROXY_SLA_MS,
        };
      }

      if (simulateFailure) {
        const snap = breaker.recordFailure();
        if (snap.isOpen) {
          const proxyOverheadMs = Number(
            (performance.now() - startMs).toFixed(3),
          );
          return {
            status: 'degraded',
            degraded: true,
            fallbackUsed: true,
            fallbackPolicy: '[SES-2]',
            reason: 'circuit_open',
            toolName: tool.toolName,
            output: {
              ok: false,
              degraded: true,
              fallbackPolicy: '[SES-2]',
              toolName: tool.toolName,
              message:
                '[SES-2] Circuit breaker tripped open after repeated failures; returning deterministic degraded fallback',
            },
            circuitBreaker: snap,
            proxyOverheadMs,
            slaCompliant: proxyOverheadMs < PROXY_SLA_MS,
          };
        }
        throw createServiceError(
          503,
          'MCP_TOOL_EXECUTION_FAILED',
          `Simulated downstream failure executing tool '${tool.toolName}'`,
          { circuitBreaker: snap },
        );
      }

      if (tool.requiresApproval) {
        const approval = adapter.createApproval({
          tenantId: normalizedTenant,
          toolName: tool.toolName,
          requestedBy: effectiveActor,
          params,
        });
        const proxyOverheadMs = Number(
          (performance.now() - startMs).toFixed(3),
        );
        return {
          status: 'pending_approval',
          approvalId: approval.id,
          invocationId: approval.invocationId,
          toolName: tool.toolName,
          proxyOverheadMs,
          slaCompliant: proxyOverheadMs < PROXY_SLA_MS,
        };
      }

      const invocationId = `inv_${crypto.randomUUID()}`;
      const output = executeDeterministicTool({
        tenantId: normalizedTenant,
        actorId: effectiveActor,
        toolName: tool.toolName,
        toolVersion: tool.toolVersion,
        params,
        invocationId,
      });

      breaker.recordSuccess();

      const cloudEvent = buildCloudEvent({
        type: F12_EVENT_TYPE,
        source: '/gods-eye/r32-f12',
        subject: `${invocationId}:executed`,
        tenantId: normalizedTenant,
        data: {
          contract: F12_CONTRACT,
          invocationId,
          toolName: tool.toolName,
          toolVersion: tool.toolVersion,
          actorId: effectiveActor,
          resultDigest: output.resultDigest,
        },
      });

      const { record: invocation } = adapter.createInvocation({
        tenantId: normalizedTenant,
        id: invocationId,
        title: `mcp:${tool.toolName}@${tool.toolVersion}`,
        status: 'executed',
        idempotencyKey,
        actorId: effectiveActor,
        payload: {
          contract: F12_CONTRACT,
          toolName: tool.toolName,
          toolVersion: tool.toolVersion,
          params,
          output,
          cloudEvent,
        },
      });

      const proxyOverheadMs = Number((performance.now() - startMs).toFixed(3));
      return {
        status: 'executed',
        invocation,
        output,
        proxyOverheadMs,
        slaCompliant: proxyOverheadMs < PROXY_SLA_MS,
        cloudEvent,
      };
    },

    decideApproval({
      tenantId,
      actorId,
      approvalId,
      decision,
      reason = '',
    } = {}) {
      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw createServiceError(
          400,
          'MCP_TENANT_REQUIRED',
          'tenantId is required',
        );
      }
      if (typeof approvalId !== 'string' || !approvalId.trim()) {
        throw createServiceError(
          400,
          'MCP_APPROVAL_ID_REQUIRED',
          'approvalId is required',
        );
      }
      if (decision !== 'approved' && decision !== 'rejected') {
        throw createServiceError(
          400,
          'INVALID_APPROVAL_DECISION',
          "decision must be either 'approved' or 'rejected'",
        );
      }

      const normalizedTenant = tenantId.trim();
      const effectiveActor = String(actorId || 'approver').trim();

      const existing = adapter.getApprovalById(
        normalizedTenant,
        approvalId.trim(),
      );
      if (!existing) {
        throw createServiceError(
          404,
          'APPROVAL_NOT_FOUND',
          `Approval '${approvalId}' not found for tenant '${normalizedTenant}'`,
        );
      }
      if (existing.status !== 'pending_approval') {
        throw createServiceError(
          409,
          'INVALID_APPROVAL_TRANSITION',
          `Approval '${approvalId}' cannot transition from '${existing.status}' to '${decision}'`,
        );
      }

      if (decision === 'rejected') {
        const rejectionResult = {
          rejected: true,
          reason: String(reason || ''),
          decidedBy: effectiveActor,
          decidedAt: new Date().toISOString(),
        };
        const approval = adapter.transitionApproval({
          tenantId: normalizedTenant,
          approvalId: existing.id,
          decision: 'rejected',
          decidedBy: effectiveActor,
          decisionReason: String(reason || ''),
          result: rejectionResult,
        });
        return {
          status: 'rejected',
          approval,
        };
      }

      const tool = adapter.getToolByName(normalizedTenant, existing.toolName);
      const toolVersion = tool?.toolVersion || '1.0.0';
      const output = executeDeterministicTool({
        tenantId: normalizedTenant,
        actorId: effectiveActor,
        toolName: existing.toolName,
        toolVersion,
        params: existing.params,
        invocationId: existing.invocationId,
      });

      const cloudEvent = buildCloudEvent({
        type: F12_EVENT_TYPE,
        source: '/gods-eye/r32-f12',
        subject: `${existing.invocationId}:approved_and_executed`,
        tenantId: normalizedTenant,
        data: {
          contract: F12_CONTRACT,
          approvalId: existing.id,
          invocationId: existing.invocationId,
          toolName: existing.toolName,
          toolVersion,
          requestedBy: existing.requestedBy,
          decidedBy: effectiveActor,
          resultDigest: output.resultDigest,
        },
      });

      const approval = adapter.transitionApproval({
        tenantId: normalizedTenant,
        approvalId: existing.id,
        decision: 'approved',
        decidedBy: effectiveActor,
        decisionReason: String(reason || ''),
        result: output,
      });

      const { record: invocation } = adapter.createInvocation({
        tenantId: normalizedTenant,
        id: existing.invocationId,
        title: `mcp:${existing.toolName}@${toolVersion}`,
        status: 'executed',
        actorId: effectiveActor,
        payload: {
          contract: F12_CONTRACT,
          approvalId: existing.id,
          toolName: existing.toolName,
          toolVersion,
          params: existing.params,
          output,
          cloudEvent,
        },
      });

      return {
        status: 'approved',
        approval,
        invocation,
        output,
        cloudEvent,
      };
    },

    listApprovals(tenantIdOrOptions, filterOptions = {}) {
      const tenantId =
        typeof tenantIdOrOptions === 'string'
          ? tenantIdOrOptions
          : tenantIdOrOptions?.tenantId;
      const status =
        typeof tenantIdOrOptions === 'string'
          ? (filterOptions?.status ?? null)
          : (tenantIdOrOptions?.status ?? null);
      if (typeof tenantId !== 'string' || !tenantId.trim()) {
        throw createServiceError(
          400,
          'MCP_TENANT_REQUIRED',
          'tenantId is required to list approvals',
        );
      }
      return adapter.listApprovals(tenantId.trim(), { status });
    },

    getInvocation(tenantId, id) {
      return adapter.getInvocationById(tenantId, id);
    },

    listInvocations(tenantId, opts = {}) {
      return adapter.listInvocations(tenantId, opts);
    },

    getCircuitBreakerSnapshot() {
      return breaker.snapshot();
    },
  };
}
