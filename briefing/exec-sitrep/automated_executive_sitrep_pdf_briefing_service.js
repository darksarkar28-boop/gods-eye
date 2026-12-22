import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  createF58Adapter,
  F58_CONTRACT,
  F58_EVENT_TYPE,
} from './automated_executive_sitrep_pdf_briefing_adapter.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_WINDOW_MS = 30_000;
const ALLOWED_CLASSIFICATION_MARKS = new Set([
  'UNCLASSIFIED',
  'TLP_GREEN',
  'TLP_AMBER',
  'RESTRICTED',
]);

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
    source: '/gods-eye/briefing/exec-sitrep/r32-f58',
    type,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * R32-F58 Domain Service: Automated Executive SitRep PDF/Briefing.
 * Generates classified, citation-gated executive briefing editions with
 * deterministic PDF metadata, Cesium snapshot references, sliding-window
 * circuit breaker + [SES-2] fallback, and HMAC-SHA256 signing.
 */
export function createF58Service({ db, hmacKey } = {}) {
  if (!db) {
    throw new Error('createF58Service requires a SQLite database instance');
  }
  const adapter = createF58Adapter(db);
  const signingKey =
    hmacKey ||
    process.env.GODS_EYE_TELEMETRY_SECRET ||
    crypto
      .createHash('sha256')
      .update('r32-f58-exec-sitrep-hmac-v1')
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

  function signEdition(payload) {
    return crypto
      .createHmac('sha256', signingKey)
      .update(JSON.stringify(payload))
      .digest('hex');
  }

  function verifyEditionSignature(payload, sigHex) {
    const expected = Buffer.from(signEdition(payload), 'hex');
    const actual = Buffer.from(String(sigHex || ''), 'hex');
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
  }

  return {
    featureId: 'R32-F58',
    contract: F58_CONTRACT,
    eventType: F58_EVENT_TYPE,
    verifyEditionSignature,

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
        cloudEvent: buildCloudEvent(tenantId, F58_EVENT_TYPE, record.id, {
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

    list(tenantId, opts = {}) {
      return adapter.list({ tenantId, ...opts });
    },

    update(tenantId, actorId, id, input = {}, opts = {}) {
      const started = performance.now();
      const updated = adapter.update({
        tenantId,
        actorId,
        id,
        title: input.title,
        status: input.status,
        payload: input.payload,
        expectedVersion: opts.expectedVersion,
      });
      if (!updated) return null;
      const record = updated.record || updated;
      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
      return {
        ...record,
        record,
        latencyMs,
      };
    },

    remove(tenantId, id, actorId) {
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

    generateSitrep(tenantId, actorId, input = {}) {
      const started = performance.now();
      const sitrepId = String(input.sitrepId || '').trim();
      const aoiName = String(input.aoiName || '').trim();
      if (!sitrepId || !aoiName) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          'sitrepId and aoiName are required',
        );
      }

      const rawClassification =
        input.classificationMark ?? input.classification_mark ?? 'UNCLASSIFIED';
      const classificationMark = String(rawClassification).trim().toUpperCase();
      if (!ALLOWED_CLASSIFICATION_MARKS.has(classificationMark)) {
        throw createHttpError(
          400,
          'VALIDATION_ERROR',
          `Invalid classification_mark: ${classificationMark}. Allowed: ${[...ALLOWED_CLASSIFICATION_MARKS].join(', ')}`,
        );
      }

      const parent = adapter.get({ tenantId, id: sitrepId });
      if (!parent) {
        throw createHttpError(
          404,
          'NOT_FOUND',
          `R32-F58 SitRep record not found: ${sitrepId}`,
        );
      }

      const now = Date.now();
      let degradedFallback = false;
      let fallbackReason = null;
      if (input.simulateUpstreamFailure || isCircuitOpen(now)) {
        if (input.simulateUpstreamFailure) {
          recordCircuitFailure(now);
        }
        degradedFallback = true;
        fallbackReason =
          '[SES-2] deterministic local SitRep briefing template fallback';
      }

      const events = Array.isArray(input.events) ? input.events : [];
      const claims = Array.isArray(input.claims) ? input.claims : [];

      const validEventIds = new Set();
      for (const evt of events) {
        const eid =
          evt && typeof evt === 'object'
            ? String(evt.eventId || '').trim()
            : '';
        if (eid) validEventIds.add(eid);
      }

      const verifiedClaims = [];
      const citedEventIdSet = new Set();
      let uncitedClaimsBlocked = 0;

      for (const claim of claims) {
        const claimEventId =
          claim && typeof claim === 'object'
            ? String(claim.eventId || claim.citedEventId || '').trim()
            : '';
        if (claimEventId && validEventIds.has(claimEventId)) {
          verifiedClaims.push(claim);
          citedEventIdSet.add(claimEventId);
        } else {
          uncitedClaimsBlocked += 1;
        }
      }

      const citedEventIds = [...citedEventIdSet];
      const classificationBanner = `// ${classificationMark} // ${aoiName.toUpperCase()} //`;
      const snapshotHash = sha256Json({
        sitrepId,
        aoiName,
        citedEventIds,
      }).slice(0, 16);
      const cesiumSnapshotRef = String(
        input.cesiumSnapshotRef || `cesium://aoi/${snapshotHash}`,
      ).trim();

      const briefingBody = {
        classificationBanner,
        classificationMark,
        sitrepId,
        aoiName,
        cesiumSnapshotRef,
        verifiedClaims,
        citedEventIds,
        uncitedClaimsBlocked,
        degradedFallback,
      };
      const pdfContentBytes = Buffer.byteLength(
        JSON.stringify(briefingBody),
        'utf8',
      );
      const pdfByteSize = Math.max(1024, pdfContentBytes + 2048);

      const generationMs = Number((performance.now() - started).toFixed(3));

      const edition = adapter.insertEdition({
        tenantId,
        sitrepId,
        aoiName,
        classificationMark,
        citedEventIds,
        uncitedClaimsBlocked,
        cesiumSnapshotRef,
        pdfByteSize,
        generationMs,
      });

      const signature = signEdition({
        id: edition.id,
        sitrepId,
        aoiName,
        classificationMark,
        citedEventIds,
        uncitedClaimsBlocked,
      });

      const latencyMs = Number((performance.now() - started).toFixed(3));
      adapter.recordUsageLedger({
        tenantId,
        actorId,
        action: 'generate',
        units: 1,
        latencyMs,
        fallbackUsed: degradedFallback,
      });

      return {
        ...edition,
        classificationBanner,
        verifiedClaims,
        degradedFallback,
        fallbackReason,
        signature,
        latencyMs,
        cloudEvent: buildCloudEvent(tenantId, F58_EVENT_TYPE, edition.id, {
          sitrepId,
          aoiName,
          classificationMark,
          citedEventIds,
          uncitedClaimsBlocked,
          cesiumSnapshotRef,
          pdfByteSize,
          generationMs,
        }),
      };
    },

    listEditions(tenantId, sitrepId, limit = 50) {
      return adapter.listEditions(tenantId, sitrepId, limit);
    },

    getTelemetry(tenantId) {
      const now = Date.now();
      const totalEditions = adapter.countEditions(tenantId);
      return {
        featureId: 'R32-F58',
        contract: F58_CONTRACT,
        tenantId,
        totalEditions,
        circuitOpen: isCircuitOpen(now),
        recentFailures: circuitState.failureTimestamps.length,
        allowedClassificationMarks: [...ALLOWED_CLASSIFICATION_MARKS],
        citationGateEnforced: true,
        checksum: sha256Json({
          featureId: 'R32-F58',
          tenantId,
          totalEditions,
        }),
      };
    },
  };
}
