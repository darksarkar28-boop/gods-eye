import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import {
  F32_TABLE,
  F32_CONTRACT,
  F32_EVENT_TYPE,
  ALLOWED_CAPABILITIES,
  createF32Adapter,
} from './sandboxed_plugin_marketplace_hook_runtime_adapter.js';
import { sha256Json } from '../../core/db/sqliteClient.js';

export { F32_TABLE, F32_CONTRACT, F32_EVENT_TYPE, ALLOWED_CAPABILITIES };

const ALLOWED_CAPABILITIES_SET = new Set(ALLOWED_CAPABILITIES);
const COLD_START_SLA_MS = 20;
const HOOK_TIMEOUT_MS = 50;
const CB_FAILURE_THRESHOLD = 5;
const CB_WINDOW_MS = 30_000;
const CB_COOLDOWN_MS = 30_000;

const FORBIDDEN_SANDBOX_PATTERNS = [
  /\bprocess\b/,
  /\brequire\b/,
  /\bchild_process\b/,
  /\bglobalThis\s*\.\s*process\b/,
  /\bmodule\s*\.\s*exports\b/,
  /\b__dirname\b/,
  /\b__filename\b/,
  /\bBuffer\b/,
  /\bimport\s*\(/,
  /\bconstructor\s*\.\s*constructor\b/,
];

function createDomainError(message, statusCode, code, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.status = statusCode;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

function createCircuitBreaker({
  failureThreshold = CB_FAILURE_THRESHOLD,
  windowMs = CB_WINDOW_MS,
  cooldownMs = CB_COOLDOWN_MS,
} = {}) {
  let failures = [];
  let openedAt = null;
  let state = 'CLOSED';

  function prune(now) {
    const cutoff = now - windowMs;
    failures = failures.filter((ts) => ts >= cutoff);
  }

  function evaluate(now = Date.now()) {
    prune(now);
    if (state === 'OPEN' && openedAt !== null && now - openedAt >= cooldownMs) {
      state = 'HALF_OPEN';
    }
    return state;
  }

  return {
    canExecute(now = Date.now()) {
      return evaluate(now) !== 'OPEN';
    },
    recordSuccess() {
      failures = [];
      openedAt = null;
      state = 'CLOSED';
    },
    recordFailure(now = Date.now()) {
      prune(now);
      failures.push(now);
      if (state === 'HALF_OPEN' || failures.length >= failureThreshold) {
        state = 'OPEN';
        openedAt = now;
      }
    },
    snapshot(now = Date.now()) {
      const current = evaluate(now);
      return {
        state: current,
        recentFailures: failures.length,
        failureThreshold,
        windowMs,
        openedAt: openedAt === null ? null : new Date(openedAt).toISOString(),
      };
    },
  };
}

function validateCapabilities(capabilities = []) {
  if (!Array.isArray(capabilities)) {
    throw createDomainError(
      'capabilities must be an array',
      400,
      'INVALID_CAPABILITIES',
    );
  }
  const denied = capabilities.filter(
    (cap) => typeof cap !== 'string' || !ALLOWED_CAPABILITIES_SET.has(cap),
  );
  if (denied.length > 0) {
    throw createDomainError(
      `Capability denied: ${denied.join(', ')}`,
      403,
      'CAPABILITY_DENIED',
      { denied, allowed: ALLOWED_CAPABILITIES },
    );
  }
  return [...new Set(capabilities)];
}

function assertSandboxSafeCode(code) {
  if (typeof code !== 'string') {
    throw createDomainError('Hook code must be a string', 400, 'INVALID_CODE');
  }
  for (const pattern of FORBIDDEN_SANDBOX_PATTERNS) {
    if (pattern.test(code)) {
      throw createDomainError(
        `Sandbox security violation: forbidden reference matching ${pattern}`,
        403,
        'SANDBOX_VIOLATION',
      );
    }
  }
}

function cloneResultOutOfVm(value) {
  if (value === undefined) return null;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function extractRecordPayload(record) {
  if (!record) return {};
  if (record.payload && typeof record.payload === 'object') {
    return record.payload;
  }
  if (typeof record.payload_json === 'string') {
    try {
      return JSON.parse(record.payload_json);
    } catch {
      return {};
    }
  }
  return {};
}

function compileHookScript(code) {
  const trimmed = code.trim();
  if (!trimmed) {
    return new vm.Script('({ ok: true, noop: true })', {
      filename: 'f32-hook.vm',
    });
  }
  const needsFunctionWrapper =
    /^\s*(?:const|let|var|return|if|for|while|switch|try|function|throw)\b/.test(
      trimmed,
    ) || /\breturn\b/.test(trimmed);

  const source = needsFunctionWrapper
    ? `(function () { "use strict";\n${trimmed}\n})()`
    : trimmed;

  return new vm.Script(source, { filename: 'f32-hook.vm' });
}

/**
 * Layer 2 domain service for R32-F32
 * (Sandboxed Plugin & Marketplace Hook Runtime).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF32Service(db) {
  const adapter = createF32Adapter(db);
  const breaker = createCircuitBreaker();

  return {
    list(tenantId, opts = {}) {
      return adapter.list({
        tenantId,
        status: opts.status,
        limit: opts.limit,
        offset: opts.offset,
      });
    },

    get(tenantId, id) {
      return adapter.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, opts = {}) {
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (!title) {
        throw createDomainError('title is required', 400, 'VALIDATION_ERROR');
      }

      const idempotencyKey = opts.idempotencyKey || input.idempotencyKey;
      if (idempotencyKey) {
        const existing = adapter.checkIdempotency({
          tenantId,
          idempotencyKey,
        });
        if (existing) {
          return existing.response;
        }
      }

      const { record } = adapter.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: input.payload ?? {},
      });

      if (idempotencyKey) {
        adapter.saveIdempotency({
          tenantId,
          idempotencyKey,
          statusCode: 201,
          response: record,
        });
      }

      return record;
    },

    update(tenantId, actorId, id, patch = {}, opts = {}) {
      const existing = adapter.getById({ tenantId, id });
      if (!existing) {
        return null;
      }

      const expectedVersion =
        opts.expectedVersion ?? patch.expectedVersion ?? undefined;
      const { record, conflict, currentVersion } = adapter.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title: patch.title,
        status: patch.status,
        payload: patch.payload,
      });

      if (conflict) {
        throw createDomainError(
          `Version conflict for extension ${id}`,
          409,
          'VERSION_CONFLICT',
          { expectedVersion, currentVersion },
        );
      }

      return record ?? null;
    },

    remove(tenantId, id, actorId) {
      adapter.deleteExecutionsByExtension({ tenantId, extensionId: id });
      const { deleted } = adapter.delete({ tenantId, id, actorId });
      return Boolean(deleted);
    },

    installExtension(
      tenantId,
      actorId,
      { title, slug, version = '1.0.0', capabilities = [], hookCode = '' } = {},
      opts = {},
    ) {
      const cleanTitle = typeof title === 'string' ? title.trim() : '';
      if (!cleanTitle) {
        throw createDomainError(
          'title is required to install extension',
          400,
          'VALIDATION_ERROR',
        );
      }

      const validatedCapabilities = validateCapabilities(capabilities);
      if (hookCode) {
        assertSandboxSafeCode(hookCode);
      }

      const normalizedSlug =
        typeof slug === 'string' && slug.trim()
          ? slug.trim().toLowerCase()
          : cleanTitle
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, '-')
              .replace(/^-+|-+$/g, '');

      const codeSha256 = sha256Json({ hookCode: String(hookCode || '') });
      const payload = {
        slug: normalizedSlug,
        version: String(version || '1.0.0'),
        capabilities: validatedCapabilities,
        hookCode: String(hookCode || ''),
        codeSha256,
        contract: F32_CONTRACT,
        eventType: F32_EVENT_TYPE,
      };

      const idempotencyKey = opts.idempotencyKey;
      if (idempotencyKey) {
        const existing = adapter.checkIdempotency({
          tenantId,
          idempotencyKey,
        });
        if (existing) {
          return existing.response;
        }
      }

      const { record } = adapter.create({
        tenantId,
        actorId,
        title: cleanTitle,
        status: 'active',
        payload,
      });

      if (idempotencyKey) {
        adapter.saveIdempotency({
          tenantId,
          idempotencyKey,
          statusCode: 201,
          response: record,
        });
      }

      return record;
    },

    executeHook(
      tenantId,
      _actorId,
      {
        extensionId,
        hookName = 'onEvent',
        code,
        context = {},
        simulateFailure = false,
      } = {},
    ) {
      if (!extensionId) {
        throw createDomainError(
          'extensionId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const extension = adapter.getById({ tenantId, id: extensionId });
      if (!extension) {
        throw createDomainError(
          `Extension not found: ${extensionId}`,
          404,
          'EXTENSION_NOT_FOUND',
        );
      }

      const payload = extractRecordPayload(extension);
      const capabilities = validateCapabilities(payload.capabilities || []);

      if (simulateFailure) {
        breaker.recordFailure();
        const result = {
          degraded: true,
          reason: 'SIMULATED_FAILURE',
          fallback: 'noop',
        };
        const execution = adapter.recordExecution({
          tenantId,
          extensionId,
          hookName,
          capabilities,
          result,
          coldStartMs: 0,
          status: 'degraded_fallback',
        });
        return {
          execution,
          result,
          coldStartMs: 0,
          slaMet: true,
          degraded: true,
        };
      }

      if (!breaker.canExecute()) {
        const result = {
          degraded: true,
          reason: 'CIRCUIT_OPEN',
          fallback: 'noop',
        };
        const execution = adapter.recordExecution({
          tenantId,
          extensionId,
          hookName,
          capabilities,
          result,
          coldStartMs: 0,
          status: 'degraded_fallback',
        });
        return {
          execution,
          result,
          coldStartMs: 0,
          slaMet: true,
          degraded: true,
        };
      }

      const sourceCode =
        code !== undefined ? String(code) : String(payload.hookCode || '');
      assertSandboxSafeCode(sourceCode);

      let clonedInput;
      try {
        clonedInput = structuredClone(context ?? {});
      } catch {
        throw createDomainError(
          'Hook context must be structuredClone-compatible',
          400,
          'INVALID_CONTEXT',
        );
      }

      const start = performance.now();
      let rawResult;
      try {
        const sandbox = Object.freeze({
          input: clonedInput,
          capabilities: Object.freeze([...capabilities]),
        });
        const vmContext = vm.createContext(sandbox, {
          name: `f32:${extensionId}:${hookName}`,
          codeGeneration: { strings: false, wasm: false },
        });
        const script = compileHookScript(sourceCode);
        rawResult = script.runInContext(vmContext, {
          timeout: HOOK_TIMEOUT_MS,
          displayErrors: false,
        });
      } catch (err) {
        breaker.recordFailure();
        const isTimeout =
          err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ||
          /timed out/i.test(String(err?.message || ''));
        throw createDomainError(
          isTimeout
            ? `Hook execution exceeded ${HOOK_TIMEOUT_MS}ms timeout`
            : `Hook execution failed: ${err?.message || String(err)}`,
          400,
          isTimeout ? 'HOOK_TIMEOUT' : 'HOOK_EXECUTION_ERROR',
        );
      }

      const coldStartMs = Number((performance.now() - start).toFixed(3));
      const slaMet = coldStartMs < COLD_START_SLA_MS;
      const result = cloneResultOutOfVm(rawResult);

      breaker.recordSuccess();

      const execution = adapter.recordExecution({
        tenantId,
        extensionId,
        hookName,
        capabilities,
        result,
        coldStartMs,
        status: 'ok',
      });

      return {
        execution,
        result,
        coldStartMs,
        slaMet,
        degraded: false,
      };
    },

    listExecutions(tenantId, extensionId, limit = 50) {
      return adapter.listExecutions({ tenantId, extensionId, limit });
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F32',
        contract: F32_CONTRACT,
        circuitBreaker: breaker.snapshot(),
        executionCount: adapter.countExecutions({ tenantId }),
        allowedCapabilities: ALLOWED_CAPABILITIES,
      };
    },
  };
}
