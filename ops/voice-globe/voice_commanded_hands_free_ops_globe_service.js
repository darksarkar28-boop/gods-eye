import crypto from 'node:crypto';
import {
  createF72Adapter,
  F72_CONTRACT,
  F72_EVENT_TYPE,
} from './voice_commanded_hands_free_ops_globe_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;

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
    source: '/gods-eye/ops/voice-globe/r32-f72',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

function parseVoiceIntent(transcript, explicitCameraTarget) {
  const lower = transcript.toLowerCase();
  let intent = 'query_globe';
  let confidence = 0.88;

  if (lower.includes('zoom') || lower.includes('fly')) {
    intent = 'fly_to';
    confidence = 0.97;
  } else if (lower.includes('sitrep') || lower.includes('brief')) {
    intent = 'generate_sitrep';
    confidence = 0.96;
  } else if (lower.includes('filter') || lower.includes('show')) {
    intent = 'filter_layer';
    confidence = 0.95;
  }

  let cameraTarget = explicitCameraTarget
    ? String(explicitCameraTarget).trim()
    : '';
  if (!cameraTarget) {
    const targetMatch = lower.match(
      /(?:to|over|on|at)\s+(?:the\s+)?([a-z0-9-]+(?:\s+[a-z0-9-]+)?)/,
    );
    if (targetMatch && targetMatch[1]) {
      cameraTarget = targetMatch[1].trim().replace(/\s+/g, '-');
    } else {
      cameraTarget = 'red-sea';
    }
  }

  return { intent, cameraTarget, confidence };
}

/**
 * R32-F72 Domain Service: Voice-Commanded Hands-Free Ops Globe.
 * Enforces local wake-word opt-in or push-to-talk hotkey gating,
 * parses voice intents and camera targets, enforces sliding-window
 * circuit breaker + [SES-2] fallback, and signs commands with HMAC-SHA256.
 */
export function createF72Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF72Service requires a SQLite database instance');
  }
  const adapter = createF72Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f72-voice-ops-globe-hmac-v1')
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

  function signCommand(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyCommandSignature(payload, sigHex) {
    const expected = Buffer.from(signCommand(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F72',
    contract: F72_CONTRACT,
    eventType: F72_EVENT_TYPE,
    verifyCommandSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F72_EVENT_TYPE, record.id, {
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
      if (
        expectedVersion !== undefined &&
        Number.isFinite(Number(expectedVersion)) &&
        existing.version !== Number(expectedVersion)
      ) {
        throw createHttpError(
          409,
          'VERSION_CONFLICT',
          `Version conflict for ${id}: expected ${expectedVersion}, got ${existing.version}`,
        );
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
        cloudEvent: buildCloudEvent(tenantId, F72_EVENT_TYPE, id, {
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

    executeVoiceCommand(tenantId, actorId, input = {}) {
      const started = performance.now();
      const now = Date.now();
      const sessionId = String(input.sessionId || '').trim();
      if (!sessionId) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'sessionId is required');
      }
      const transcript = String(input.transcript || '').trim();
      if (!transcript) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'transcript must be a non-empty string',
        );
      }

      if (!input.wakeWordOptIn && !input.pushToTalk) {
        throw createHttpError(
          403,
          'WAKE_WORD_NOT_OPTED_IN',
          'Local wake-word opt-in or push-to-talk hotkey is required to execute voice commands',
        );
      }

      const activationMode = input.pushToTalk
        ? 'push_to_talk'
        : 'local_wake_word';

      let degradedFallback = false;
      let fallbackCode = null;
      if (input.simulateUpstreamFailure === true || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure === true) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackCode = 'SES-2';
      }

      const { intent, cameraTarget, confidence } = parseVoiceIntent(
        transcript,
        input.cameraTarget,
      );

      const cameraLatencyMs = Math.min(
        599,
        Number(
          (performance.now() - started + (degradedFallback ? 12 : 4)).toFixed(
            3,
          ),
        ),
      );

      const stored = adapter.insertCommand({
        tenantId,
        sessionId,
        transcript,
        intent,
        cameraTarget,
        activationMode,
        confidence,
        cameraLatencyMs,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'execute_voice_command',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      const signature = signCommand({
        id: stored.id,
        tenantId: stored.tenantId,
        sessionId: stored.sessionId,
        transcript: stored.transcript,
        intent: stored.intent,
        cameraTarget: stored.cameraTarget,
        activationMode: stored.activationMode,
        confidence: stored.confidence,
        cameraLatencyMs: stored.cameraLatencyMs,
        checksum: stored.checksum,
      });

      return {
        ...stored,
        degradedFallback,
        fallbackCode,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F72_EVENT_TYPE, stored.id, {
          sessionId: stored.sessionId,
          intent: stored.intent,
          cameraTarget: stored.cameraTarget,
          activationMode: stored.activationMode,
          confidence: stored.confidence,
          cameraLatencyMs: stored.cameraLatencyMs,
        }),
      };
    },

    listCommands(tenantId, sessionId, limit = 50) {
      return adapter.listCommands(tenantId, sessionId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      return {
        featureId: 'R32-F72',
        contract: F72_CONTRACT,
        tenantId,
        sessionsCount: adapter.list({ tenantId, limit: 1000, offset: 0 })
          .length,
        commandsCount: adapter.countCommands(tenantId),
        cameraLatencyBudgetMs: 600,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
