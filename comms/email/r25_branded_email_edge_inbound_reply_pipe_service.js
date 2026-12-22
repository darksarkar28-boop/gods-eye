import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF26Adapter,
  F26_CONTRACT,
  F26_EVENT_TYPE,
  F26_TABLE,
} from './r25_branded_email_edge_inbound_reply_pipe_adapter.js';
import { sha256Json } from '../../core/db/sqliteClient.js';

export { F26_CONTRACT, F26_EVENT_TYPE, F26_TABLE };

export const MTA_STS_MODES = Object.freeze(['enforce', 'testing', 'none']);

function serviceError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function isValidEmail(email) {
  return typeof email === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

/**
 * Compute canonical DKIM-Signature header + body hash using real HMAC-SHA256 / SHA-256.
 */
export function signDkimMessage(
  { domain, selector = 'godseye2026', from, to, subject, bodyText },
  signingKey,
) {
  const bodyHash = crypto
    .createHash('sha256')
    .update(String(bodyText || ''), 'utf8')
    .digest('base64');
  const canonicalHeaders = `from:${from}\nto:${to}\nsubject:${subject}\nbh:${bodyHash}`;
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(canonicalHeaders, 'utf8')
    .digest('base64');
  const dkimHeader = `v=1; a=hmac-sha256; d=${domain}; s=${selector}; h=from:to:subject; bh=${bodyHash}; b=${signature}`;
  return { dkimHeader, bodyHash, signature };
}

export function verifyDkimSignature(
  { from, to, subject, bodyText, signature },
  signingKey,
) {
  if (!signature || typeof signature !== 'string') return false;
  const expected = signDkimMessage(
    { domain: 'verify', from, to, subject, bodyText },
    signingKey,
  ).signature;
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Layer 2 domain service for R32-F26 (R25 Branded Email Edge & Inbound Reply Pipe).
 * Implements DKIM/MTA-STS signed relay dispatch (< 120ms enqueue SLA),
 * inbound reply threading with DKIM verification, and sliding-window circuit breaker + [SES-2].
 */
export function createF26Service(db, { signingSecret } = {}) {
  const adapter = createF26Adapter(db);
  const dkimKey =
    signingSecret ||
    process.env.GODS_EYE_SIGNING_SECRET ||
    crypto.randomBytes(32).toString('hex');

  const failureTimestamps = [];
  let openUntilMs = 0;

  const breaker = {
    isOpen(now = Date.now()) {
      return openUntilMs > now;
    },
    recordFailure(now = Date.now()) {
      const cutoff = now - 30_000;
      while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
        failureTimestamps.shift();
      }
      failureTimestamps.push(now);
      if (failureTimestamps.length >= 5) openUntilMs = now + 30_000;
    },
    recordSuccess() {
      failureTimestamps.length = 0;
      openUntilMs = 0;
    },
    snapshot(now = Date.now()) {
      return {
        state: openUntilMs > now ? 'OPEN' : 'CLOSED',
        isOpen: openUntilMs > now,
        failuresInWindow: failureTimestamps.filter((t) => t >= now - 30_000)
          .length,
        failureThreshold: 5,
        windowMs: 30_000,
      };
    },
  };

  return {
    list(tenantId, opts = {}) {
      return adapter.repo.list({ tenantId, ...opts });
    },

    get(tenantId, id) {
      return adapter.repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input, opts = {}) {
      if (!input || typeof input.title !== 'string' || !input.title.trim()) {
        throw serviceError(400, 'VALIDATION_ERROR', 'title is required');
      }
      if (opts?.idempotencyKey) {
        const hit = adapter.repo.checkIdempotency({
          tenantId,
          idempotencyKey: opts.idempotencyKey,
        });
        if (hit) return hit;
      }
      const { record } = adapter.repo.create({
        tenantId,
        actorId,
        title: input.title.trim(),
        status: input.status || 'queued',
        payload: input.payload || {},
      });
      if (opts?.idempotencyKey) {
        adapter.repo.saveIdempotency({
          tenantId,
          idempotencyKey: opts.idempotencyKey,
          statusCode: 201,
          response: record,
        });
      }
      return record;
    },

    update(tenantId, actorId, id, patch, opts = {}) {
      const result = adapter.repo.update({
        tenantId,
        id,
        actorId,
        expectedVersion: opts?.expectedVersion,
        title: patch?.title,
        status: patch?.status,
        payload: patch?.payload,
      });
      if (result?.conflict) {
        throw serviceError(
          409,
          'VERSION_CONFLICT',
          `Version conflict: expected ${opts?.expectedVersion}, current ${result.currentVersion}`,
        );
      }
      return result?.record || null;
    },

    remove(tenantId, id, actorId = 'system') {
      adapter.deleteRepliesForThread(tenantId, id);
      const result = adapter.repo.delete({ tenantId, id, actorId });
      return Boolean(result?.deleted);
    },

    configureDomain(
      tenantId,
      {
        domain,
        selector = 'godseye2026',
        mtaStsMode = 'enforce',
        mtaStsMaxAge = 86400,
      } = {},
    ) {
      if (typeof domain !== 'string' || !domain.includes('.')) {
        throw serviceError(400, 'VALIDATION_ERROR', 'valid domain is required');
      }
      if (!MTA_STS_MODES.includes(mtaStsMode)) {
        throw serviceError(
          400,
          'VALIDATION_ERROR',
          `mtaStsMode must be one of: ${MTA_STS_MODES.join(', ')}`,
        );
      }
      const fingerprint = crypto
        .createHash('sha256')
        .update(`${tenantId}:${domain}:${selector}`, 'utf8')
        .digest('hex')
        .slice(0, 32);
      const mtaStsPolicyText = [
        'version: STSv1',
        `mode: ${mtaStsMode}`,
        `mx: mx.${domain}`,
        `max_age: ${Number(mtaStsMaxAge)}`,
      ].join('\n');

      return adapter.upsertDkimDomain(tenantId, {
        domain: domain.toLowerCase(),
        selector,
        mtaStsMode,
        mtaStsMaxAge: Number(mtaStsMaxAge),
        signingKeyFingerprint: fingerprint,
        dkimPolicy: { mtaStsPolicyText },
      });
    },

    listDomains(tenantId, limit = 50) {
      return adapter.listDkimDomains(tenantId, limit);
    },

    enqueueRelay(
      tenantId,
      actorId,
      {
        from,
        to,
        subject,
        bodyText = '',
        domain,
        simulateFailure = false,
      } = {},
      opts = {},
    ) {
      const start = performance.now();
      if (!isValidEmail(from) || !isValidEmail(to)) {
        throw serviceError(
          400,
          'VALIDATION_ERROR',
          'valid from and to email addresses are required',
        );
      }
      if (typeof subject !== 'string' || !subject.trim()) {
        throw serviceError(400, 'VALIDATION_ERROR', 'subject is required');
      }

      const resolvedDomain = (domain || from.split('@')[1]).toLowerCase();
      const dkimConfig = adapter.getDkimDomain(tenantId, resolvedDomain);
      const selector = dkimConfig?.selector || 'godseye2026';
      const mtaStsMode = dkimConfig?.mtaStsMode || 'enforce';

      if (simulateFailure || breaker.isOpen()) {
        if (simulateFailure) breaker.recordFailure();
        if (breaker.isOpen()) {
          const { record: fallbackRecord } = adapter.repo.create({
            tenantId,
            actorId,
            title: subject.trim(),
            status: 'degraded_spool',
            payload: {
              from,
              to,
              subject: subject.trim(),
              domain: resolvedDomain,
              mtaStsMode,
              degraded: true,
              fallbackReason: 'SES-2 circuit breaker open',
            },
          });
          const enqueueMs = Number((performance.now() - start).toFixed(3));
          return {
            delivery: fallbackRecord,
            dkimHeader: null,
            mtaStsMode,
            enqueueMs,
            slaMet: enqueueMs < 120,
            degraded: true,
          };
        }
        throw serviceError(
          503,
          'RELAY_UNAVAILABLE',
          'Upstream SMTP relay failed',
        );
      }

      breaker.recordSuccess();
      const messageId = `<${crypto.randomBytes(12).toString('hex')}@${resolvedDomain}>`;
      const dkim = signDkimMessage(
        {
          domain: resolvedDomain,
          selector,
          from,
          to,
          subject: subject.trim(),
          bodyText,
        },
        dkimKey,
      );

      const { record: delivery } = adapter.repo.create({
        tenantId,
        actorId,
        title: subject.trim(),
        status: 'enqueued',
        payload: {
          messageId,
          from,
          to,
          domain: resolvedDomain,
          selector,
          mtaStsMode,
          dkimHeader: dkim.dkimHeader,
          dkimSignature: dkim.signature,
          bodyHash: dkim.bodyHash,
          bodyPreview: String(bodyText).slice(0, 140),
        },
      });

      const enqueueMs = Number((performance.now() - start).toFixed(3));
      return {
        delivery,
        messageId,
        dkimHeader: dkim.dkimHeader,
        dkimSignature: dkim.signature,
        mtaStsMode,
        enqueueMs,
        slaMet: enqueueMs < 120,
        degraded: false,
      };
    },

    ingestInboundReply(
      tenantId,
      {
        threadId,
        messageId,
        inReplyTo,
        senderEmail,
        recipientEmail,
        subject,
        bodyText = '',
        dkimSignature,
        mtaStsEnforced = true,
      } = {},
    ) {
      if (!threadId || typeof threadId !== 'string') {
        throw serviceError(400, 'VALIDATION_ERROR', 'threadId is required');
      }
      if (!isValidEmail(senderEmail) || !isValidEmail(recipientEmail)) {
        throw serviceError(
          400,
          'VALIDATION_ERROR',
          'valid senderEmail and recipientEmail are required',
        );
      }
      if (typeof subject !== 'string' || !subject.trim()) {
        throw serviceError(400, 'VALIDATION_ERROR', 'subject is required');
      }

      const dkimVerified = dkimSignature
        ? verifyDkimSignature(
            {
              from: senderEmail,
              to: recipientEmail,
              subject: subject.trim(),
              bodyText,
              signature: dkimSignature,
            },
            dkimKey,
          )
        : false;

      const resolvedMessageId =
        messageId || `<in-${crypto.randomBytes(8).toString('hex')}@inbound>`;

      return adapter.insertInboundReply(tenantId, {
        threadId,
        messageId: resolvedMessageId,
        inReplyTo: inReplyTo || null,
        senderEmail,
        recipientEmail,
        subject: subject.trim(),
        bodyText,
        dkimVerified,
        mtaStsEnforced: Boolean(mtaStsEnforced),
      });
    },

    listInboundReplies(tenantId, opts = {}) {
      return adapter.listInboundReplies(tenantId, opts);
    },

    getTelemetry(tenantId) {
      const counts = adapter.counts(tenantId);
      return {
        featureId: 'R32-F26',
        contract: F26_CONTRACT,
        eventType: F26_EVENT_TYPE,
        circuitBreaker: breaker.snapshot(),
        dkimDomainCount: counts.dkimDomainCount,
        inboundReplyCount: counts.inboundReplyCount,
        slaTargetMs: 120,
        checksum: sha256Json({ tenantId, ...counts }),
      };
    },
  };
}
