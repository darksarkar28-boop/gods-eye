import crypto from 'node:crypto';
import { createF77Adapter, F77_CONTRACT, F77_EVENT_TYPE } from './live_embeddable_public_crisis_fleet_widget_adapter.js';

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
    source: '/gods-eye/embed/crisis-widget/r32-f77',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

export function createF77Service({ db, hmacKey } = {}) {
  if (!db) throw new Error('createF77Service requires a SQLite database instance');
  const adapter = createF77Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto.createHash('sha256').update('r32-f77-crisis-widget-hmac-v1').digest('hex');

  const circuitState = { failureTimestamps: [], openUntil: 0 };

  function isCircuitOpen(now) {
    circuitState.failureTimestamps = circuitState.failureTimestamps.filter((ts) => now - ts <= CIRCUIT_WINDOW_MS);
    return now < circuitState.openUntil;
  }

  function recordCircuitFailure(now) {
    circuitState.failureTimestamps.push(now);
    circuitState.failureTimestamps = circuitState.failureTimestamps.filter((ts) => now - ts <= CIRCUIT_WINDOW_MS);
    if (circuitState.failureTimestamps.length >= CIRCUIT_FAILURE_THRESHOLD) {
      circuitState.openUntil = now + CIRCUIT_WINDOW_MS;
    }
  }

  function signEmbed(payload) {
    return crypto.createHmac('sha256', signingKey).update(JSON.stringify(payload)).digest('hex');
  }

  function verifyEmbedSignature(payload, sigHex) {
    const expected = Buffer.from(signEmbed(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F77',
    contract: F77_CONTRACT,
    eventType: F77_EVENT_TYPE,
    verifyEmbedSignature,

    create(tenantId, actorId, input = {}, opts = {}) {
      const idemKey = opts.idempotencyKey || input.idempotencyKey;
      if (idemKey) {
        const cached = adapter.repo.getIdempotent({ tenantId, idempotencyKey: idemKey });
        if (cached) return { ...cached, idempotentReplay: true };
      }
      const title = String(input.title || '').trim();
      if (title.length < 3 || title.length > 160) {
        throw createHttpError(400, 'VALIDATION_ERROR', 'title must be 3-160 characters');
      }
      const sanitizedPayload = { ...(input.payload || {}) };
      delete sanitizedPayload.internalNotes;
      delete sanitizedPayload.analystSecrets;
      const created = adapter.create({
        tenantId,
        actorId,
        title,
        status: input.status || 'active',
        payload: sanitizedPayload,
        idempotencyKey: idemKey,
      });
      if (idemKey) adapter.repo.saveIdempotent({ tenantId, idempotencyKey: idemKey, response: created });
      return created;
    },
    get(tenantId, id) {
      return adapter.get({ tenantId, id });
    },
    list(tenantId, opts = {}) {
      return adapter.list({ tenantId, ...opts });
    },
    update(tenantId, actorId, id, input = {}, opts = {}) {
      const sanitizedPayload = input.payload ? { ...input.payload } : undefined;
      if (sanitizedPayload) {
        delete sanitizedPayload.internalNotes;
        delete sanitizedPayload.analystSecrets;
      }
      return adapter.update({
        tenantId,
        actorId,
        id,
        title: input.title,
        status: input.status,
        payload: sanitizedPayload,
        expectedVersion: opts.expectedVersion ?? input.expectedVersion,
      });
    },
    remove(tenantId, id, actorId) {
      return adapter.remove({ tenantId, id, actorId });
    },
    mintEmbedToken(tenantId, actorId, input = {}) {
      const now = Date.now();
      if (isCircuitOpen(now)) {
        throw createHttpError(503, 'CIRCUIT_OPEN', 'Embed CDN circuit breaker is open');
      }
      if (input.simulateCdnFailure) {
        recordCircuitFailure(now);
        throw createHttpError(502, 'CDN_EDGE_ERROR', 'PMTiles CDN edge unavailable');
      }
      const widgetId = String(input.widgetId || 'default-widget').trim();
      const r22Scope = String(input.r22Scope || 'public:readonly').trim();
      if (!r22Scope.includes('readonly')) {
        throw createHttpError(403, 'EMBED_SCOPE_DENIED', 'Public embed widgets must enforce readonly R22 scope');
      }
      const pmtilesCdnUrl = String(input.pmtilesCdnUrl || 'https://cdn.gods-eye.local/pmtiles/crisis-world.pmtiles');
      const sigPayload = { tenantId, widgetId, r22Scope, pmtilesCdnUrl, notesStripped: true };
      const embedTokenSig = signEmbed(sigPayload);
      const token = adapter.insertToken({
        tenantId,
        widgetId,
        r22Scope,
        pmtilesCdnUrl,
        notesStripped: true,
        embedTokenSig,
      });
      return {
        ...token,
        actorId,
        sanitizedFieldsRemoved: ['internalNotes', 'analystSecrets'],
        cloudEvent: buildCloudEvent(tenantId, F77_EVENT_TYPE, widgetId, token),
      };
    },
    listTokens(tenantId, widgetId, limit = 50) {
      return adapter.listTokens(tenantId, widgetId, limit);
    },
    getTelemetry(tenantId) {
      const records = adapter.list({ tenantId, limit: 1000 });
      return {
        featureId: 'R32-F77',
        tenantId,
        totalRecords: records.length,
        totalTokens: adapter.countTokens(tenantId),
        circuitOpen: isCircuitOpen(Date.now()),
        readonlyEnforced: true,
      };
    },
  };
}
