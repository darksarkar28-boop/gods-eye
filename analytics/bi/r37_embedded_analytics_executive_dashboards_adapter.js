import crypto from 'node:crypto';
import {
  buildCloudEvent,
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const FEATURE_ID = 'R32-F23';
export const CONTRACT = 'OWN-15';
export const CONTRACT_ID = 'contracts.bi.embed.jwt.v1';
export const EVENT_TYPE =
  'com.aether.r32.r37_embedded_analytics_executive_dashboards.v1';
export const PRIMARY_TABLE = 'gods_eye_report_schedules_f23';
export const TOKENS_TABLE = 'gods_eye_f23_embed_tokens';
export const MAX_TTL_SEC = 900;
export const DEFAULT_TTL_SEC = 300;
export const SLA_P95_MS = 250;
export const CB_FAILURE_THRESHOLD = 5;
export const CB_WINDOW_MS = 30_000;
export const CB_COOLDOWN_MS = 30_000;

/**
 * Create an HTTP-annotated domain error.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 */
export function createDomainError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Encode a Buffer or UTF-8 string as base64url without padding.
 * @param {Buffer|string} input
 * @returns {string}
 */
export function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input)
    ? input
    : Buffer.from(String(input), 'utf8');
  return buf.toString('base64url');
}

/**
 * Decode a base64url string into a Buffer.
 * @param {string} input
 * @returns {Buffer}
 */
export function base64UrlDecode(input) {
  if (typeof input !== 'string' || input.length === 0) {
    throw createDomainError('Invalid base64url segment', 401, 'INVALID_TOKEN');
  }
  return Buffer.from(input, 'base64url');
}

/**
 * Resolve or generate a real 2048-bit RSA keypair for RS256 JWT signing/verification.
 * @param {{ privateKeyPem?: string, publicKeyPem?: string }} [keyOptions]
 * @returns {{ privateKeyPem: string, publicKeyPem: string }}
 */
export function resolveRsaKeyPair({ privateKeyPem, publicKeyPem } = {}) {
  if (privateKeyPem && publicKeyPem) {
    return { privateKeyPem, publicKeyPem };
  }
  if (privateKeyPem && !publicKeyPem) {
    const derivedPublic = crypto
      .createPublicKey(privateKeyPem)
      .export({ type: 'spki', format: 'pem' })
      .toString();
    return { privateKeyPem, publicKeyPem: derivedPublic };
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { privateKeyPem: privateKey, publicKeyPem: publicKey };
}

/**
 * Sign a compact RS256 JWT using node:crypto RSA-SHA256.
 * @param {{ claims: Record<string, unknown>, privateKeyPem: string, kid?: string }} params
 * @returns {string}
 */
export function signRs256Jwt({ claims, privateKeyPem, kid = 'f23-rs256-1' }) {
  const header = { alg: 'RS256', typ: 'JWT', kid };
  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signature = crypto.sign(
    'RSA-SHA256',
    Buffer.from(signingInput, 'utf8'),
    privateKeyPem,
  );
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * Verify a compact RS256 JWT signature and decode header/claims.
 * @param {string} token
 * @param {string} publicKeyPem
 * @returns {{ header: Record<string, unknown>, claims: Record<string, unknown> }}
 */
export function verifyRs256Jwt(token, publicKeyPem) {
  if (typeof token !== 'string' || token.trim().length === 0) {
    throw createDomainError('Missing JWT token', 401, 'MISSING_TOKEN');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw createDomainError('Malformed JWT token', 401, 'MALFORMED_TOKEN');
  }
  const [encodedHeader, encodedPayload, encodedSignature] = parts;

  let header;
  let claims;
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader).toString('utf8'));
    claims = JSON.parse(base64UrlDecode(encodedPayload).toString('utf8'));
  } catch {
    throw createDomainError(
      'Invalid JWT encoding',
      401,
      'INVALID_TOKEN_ENCODING',
    );
  }

  if (!header || header.alg !== 'RS256') {
    throw createDomainError(
      `Unsupported JWT algorithm: ${String(header?.alg)}`,
      401,
      'INVALID_ALG',
    );
  }

  const signingInput = `${encodedHeader}.${encodedPayload}`;
  const signatureBuf = base64UrlDecode(encodedSignature);
  const verified = crypto.verify(
    'RSA-SHA256',
    Buffer.from(signingInput, 'utf8'),
    publicKeyPem,
    signatureBuf,
  );

  if (!verified) {
    throw createDomainError(
      'Invalid RS256 JWT signature',
      401,
      'INVALID_SIGNATURE',
    );
  }

  return { header, claims };
}

/**
 * Build a CloudEvents 1.0 structured envelope for R32-F23.
 * @param {{ subject: string, tenantId: string, data: Record<string, unknown> }} params
 */
export function buildF23CloudEvent({ subject, tenantId, data }) {
  return buildCloudEvent({
    type: EVENT_TYPE,
    source: `/gods-eye/${FEATURE_ID.toLowerCase()}`,
    subject,
    tenantId,
    data: {
      contract: CONTRACT,
      contractId: CONTRACT_ID,
      ...data,
    },
  });
}

/**
 * Sliding-window circuit breaker (5 failures in 30s) with deterministic [SES-2] fallback.
 * @param {{ failureThreshold?: number, windowMs?: number, cooldownMs?: number }} [options]
 */
export function createSlidingWindowCircuitBreaker({
  failureThreshold = CB_FAILURE_THRESHOLD,
  windowMs = CB_WINDOW_MS,
  cooldownMs = CB_COOLDOWN_MS,
} = {}) {
  const failureTimestamps = [];
  let openUntil = 0;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
      failureTimestamps.shift();
    }
  };

  const getState = (nowMs = Date.now()) => {
    prune(nowMs);
    if (openUntil > nowMs) return 'OPEN';
    if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
    if (failureTimestamps.length > 0) return 'DEGRADED';
    return 'CLOSED';
  };

  return {
    getState,
    getStats(nowMs = Date.now()) {
      prune(nowMs);
      return {
        state: getState(nowMs),
        failuresInWindow: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openUntil: openUntil > nowMs ? new Date(openUntil).toISOString() : null,
      };
    },
    execute(primaryFn, fallbackFn, nowMs = Date.now()) {
      prune(nowMs);
      if (openUntil > nowMs) {
        const data = fallbackFn({ reason: 'circuit_open' });
        return { data, fallbackUsed: true, circuitState: 'OPEN' };
      }
      try {
        const data = primaryFn();
        failureTimestamps.length = 0;
        openUntil = 0;
        return { data, fallbackUsed: false, circuitState: 'CLOSED' };
      } catch (err) {
        failureTimestamps.push(nowMs);
        prune(nowMs);
        if (failureTimestamps.length >= failureThreshold) {
          openUntil = nowMs + cooldownMs;
        }
        const data = fallbackFn({
          reason: err?.message || 'widget_render_error',
        });
        return {
          data,
          fallbackUsed: true,
          circuitState: openUntil > nowMs ? 'OPEN' : 'DEGRADED',
        };
      }
    },
    reset() {
      failureTimestamps.length = 0;
      openUntil = 0;
    },
  };
}

/**
 * Deterministic BI widget renderer computation.
 * @param {{ tenantId: string, dashboardId: string, widgetType: string, metrics: unknown[] }} params
 */
export function computeWidgetPayload({
  tenantId,
  dashboardId,
  widgetType = 'kpi',
  metrics = [],
}) {
  const normalizedMetrics = Array.isArray(metrics) ? metrics : [];
  const numericValues = normalizedMetrics
    .map((m) => (typeof m === 'number' ? m : Number(m?.value)))
    .filter((v) => Number.isFinite(v));
  const sum = numericValues.reduce((acc, v) => acc + v, 0);
  const avg = numericValues.length > 0 ? sum / numericValues.length : 0;
  const max = numericValues.length > 0 ? Math.max(...numericValues) : 0;
  const min = numericValues.length > 0 ? Math.min(...numericValues) : 0;

  return {
    tenantId,
    dashboardId,
    widgetType,
    degraded: false,
    seriesCount: normalizedMetrics.length,
    summary: {
      count: numericValues.length,
      sum: Number(sum.toFixed(4)),
      avg: Number(avg.toFixed(4)),
      min: Number(min.toFixed(4)),
      max: Number(max.toFixed(4)),
    },
    metrics: normalizedMetrics,
    renderedAt: new Date().toISOString(),
  };
}

/**
 * Compute 95th percentile latency from an array of durations in milliseconds.
 * @param {number[]} samples
 * @returns {number}
 */
export function computeP95(samples) {
  if (!Array.isArray(samples) || samples.length === 0) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(sorted.length * 0.95) - 1),
  );
  return Number(sorted[idx].toFixed(3));
}

/**
 * Create the Layer 1 SQLite & crypto adapter for R32-F23.
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ privateKeyPem?: string, publicKeyPem?: string }} [keyOptions]
 */
export function createF23Adapter(db, keyOptions = {}) {
  const keys = resolveRsaKeyPair(keyOptions);
  const repo = createSqliteRepository({
    db,
    tableName: PRIMARY_TABLE,
    featureId: FEATURE_ID,
    eventType: EVENT_TYPE,
  });

  const hydrateScheduleRow = (row) => {
    if (!row) return null;
    const payload = JSON.parse(row.payload_json || '{}');
    return {
      id: row.id,
      tenantId: row.tenant_id,
      title: row.title,
      status: row.status,
      version: row.version,
      payload,
      checksum: sha256Json({
        id: row.id,
        tenantId: row.tenant_id,
        title: row.title,
        status: row.status,
        version: row.version,
        payload,
      }),
      createdBy: row.created_by,
      updatedBy: row.updated_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

  const appendAudit = ({ tenantId, entityId, actorId, action, data }) => {
    const prev = db
      .prepare(
        `SELECT event_hash FROM gods_eye_audit_events
         WHERE tenant_id = ? AND feature_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(tenantId, FEATURE_ID);
    const prevHash = prev ? prev.event_hash : '0'.repeat(64);
    const envelope = buildF23CloudEvent({
      subject: `${entityId}:${action}`,
      tenantId,
      data,
    });
    const eventHash = sha256Json({ prevHash, envelope });
    db.prepare(
      `INSERT INTO gods_eye_audit_events
        (id, tenant_id, feature_id, entity_id, event_type, actor_id, envelope_json, prev_hash, event_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      envelope.id,
      tenantId,
      FEATURE_ID,
      entityId,
      EVENT_TYPE,
      actorId,
      JSON.stringify(envelope),
      prevHash,
      eventHash,
      envelope.time,
    );
    return { envelope, prevHash, eventHash };
  };

  return {
    repo,
    keys,
    appendAudit,

    insertSchedule({ tenantId, id, title, status, payload, actorId }) {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO ${PRIMARY_TABLE}
          (id, tenant_id, title, status, payload_json, version, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`,
      ).run(
        id,
        tenantId,
        title,
        status,
        JSON.stringify(payload),
        actorId,
        actorId,
        now,
        now,
      );
      const row = db
        .prepare(
          `SELECT * FROM ${PRIMARY_TABLE} WHERE id = ? AND tenant_id = ?`,
        )
        .get(id, tenantId);
      const record = hydrateScheduleRow(row);
      const audit = appendAudit({
        tenantId,
        entityId: id,
        actorId,
        action: 'created',
        data: {
          id,
          title: record.title,
          status: record.status,
          version: record.version,
          checksum: record.checksum,
        },
      });
      return { record, audit };
    },

    getScheduleById({ tenantId, id }) {
      const row = db
        .prepare(
          `SELECT * FROM ${PRIMARY_TABLE} WHERE id = ? AND tenant_id = ?`,
        )
        .get(id, tenantId);
      return hydrateScheduleRow(row);
    },

    listSchedules({ tenantId, status = null, limit = 50, offset = 0 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const safeOffset = Math.max(Number(offset) || 0, 0);
      const where = status
        ? 'WHERE tenant_id = ? AND status = ?'
        : 'WHERE tenant_id = ?';
      const args = status ? [tenantId, status] : [tenantId];
      const rows = db
        .prepare(
          `SELECT * FROM ${PRIMARY_TABLE} ${where}
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...args, safeLimit, safeOffset);
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${PRIMARY_TABLE} ${where}`)
        .get(...args);
      return {
        items: rows.map(hydrateScheduleRow),
        total: Number(totalRow?.cnt || 0),
        limit: safeLimit,
        offset: safeOffset,
      };
    },

    updateSchedule({
      tenantId,
      id,
      expectedVersion,
      title,
      status,
      payload,
      actorId,
    }) {
      const existing = this.getScheduleById({ tenantId, id });
      if (!existing) {
        throw createDomainError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }
      if (
        expectedVersion !== undefined &&
        Number(expectedVersion) !== existing.version
      ) {
        throw createDomainError(
          `Optimistic lock conflict: expected version ${expectedVersion}, current is ${existing.version}`,
          409,
          'VERSION_CONFLICT',
        );
      }
      const nextTitle = title !== undefined ? title : existing.title;
      const nextStatus = status !== undefined ? status : existing.status;
      const nextPayload = payload !== undefined ? payload : existing.payload;
      const nextVersion = existing.version + 1;
      const now = new Date().toISOString();

      const res = db
        .prepare(
          `UPDATE ${PRIMARY_TABLE}
           SET title = ?, status = ?, payload_json = ?, version = ?, updated_by = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND version = ?`,
        )
        .run(
          nextTitle,
          nextStatus,
          JSON.stringify(nextPayload),
          nextVersion,
          actorId,
          now,
          id,
          tenantId,
          existing.version,
        );
      if (res.changes === 0) {
        throw createDomainError(
          'Concurrent modification detected',
          409,
          'VERSION_CONFLICT',
        );
      }

      const record = this.getScheduleById({ tenantId, id });
      const audit = appendAudit({
        tenantId,
        entityId: id,
        actorId,
        action: 'updated',
        data: {
          id,
          title: record.title,
          status: record.status,
          version: record.version,
          checksum: record.checksum,
        },
      });
      return { record, audit };
    },

    deleteSchedule({ tenantId, id, actorId }) {
      return repo.delete({ tenantId, id, actorId });
    },

    insertEmbedToken({
      id,
      tenantId,
      dashboardId,
      actorId,
      jti,
      scopes,
      expiresAt,
    }) {
      const now = new Date().toISOString();
      db.prepare(
        `INSERT INTO ${TOKENS_TABLE}
          (id, tenant_id, dashboard_id, actor_id, jti, scopes_json, expires_at, revoked, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      ).run(
        id,
        tenantId,
        dashboardId,
        actorId,
        jti,
        JSON.stringify(scopes),
        expiresAt,
        now,
      );
      return {
        id,
        tenantId,
        dashboardId,
        actorId,
        jti,
        scopes,
        expiresAt,
        revoked: 0,
        createdAt: now,
      };
    },

    getEmbedTokenByJti({ tenantId, jti }) {
      const row = db
        .prepare(
          `SELECT * FROM ${TOKENS_TABLE} WHERE tenant_id = ? AND jti = ?`,
        )
        .get(tenantId, jti);
      if (!row) return null;
      return {
        id: row.id,
        tenantId: row.tenant_id,
        dashboardId: row.dashboard_id,
        actorId: row.actor_id,
        jti: row.jti,
        scopes: JSON.parse(row.scopes_json || '[]'),
        expiresAt: row.expires_at,
        revoked: Number(row.revoked),
        createdAt: row.created_at,
      };
    },

    revokeEmbedTokenRow({ tenantId, jti }) {
      const res = db
        .prepare(
          `UPDATE ${TOKENS_TABLE} SET revoked = 1 WHERE tenant_id = ? AND jti = ?`,
        )
        .run(tenantId, jti);
      return res.changes > 0;
    },

    getTokenStats({ tenantId }) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN revoked = 1 THEN 1 ELSE 0 END), 0) AS revoked_count,
                  COALESCE(SUM(CASE WHEN revoked = 0 THEN 1 ELSE 0 END), 0) AS active_count
           FROM ${TOKENS_TABLE}
           WHERE tenant_id = ?`,
        )
        .get(tenantId);
      return {
        totalTokens: Number(row?.total || 0),
        activeTokens: Number(row?.active_count || 0),
        revokedTokens: Number(row?.revoked_count || 0),
      };
    },
  };
}
