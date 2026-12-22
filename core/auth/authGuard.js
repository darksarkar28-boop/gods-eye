import crypto from 'node:crypto';

const SPOOFABLE_HEADERS = Object.freeze([
  'x-tenant-id',
  'x-actor-id',
  'x-actor-roles',
  'x-actor-permissions',
]);

const MIN_SECRET_LENGTH = 32;

/**
 * Compute lowercase SHA-256 hex digest using Node crypto.
 * @param {string | Buffer} input
 * @returns {string}
 */
export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * Constant-time string comparison using crypto.timingSafeEqual.
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Validate and return signing secret from environment or explicit config.
 * Never falls back to a hardcoded default secret.
 * @param {string | undefined} rawSecret
 * @returns {string}
 */
export function requireSigningSecret(
  rawSecret = process.env.GODS_EYE_AUTH_SECRET,
) {
  if (
    typeof rawSecret !== 'string' ||
    rawSecret.trim().length < MIN_SECRET_LENGTH
  ) {
    throw new Error(
      `GODS_EYE_AUTH_SECRET must be configured with at least ${MIN_SECRET_LENGTH} characters`,
    );
  }
  return rawSecret.trim();
}

/**
 * Sign a structured principal payload into an HMAC-SHA256 token: `<b64url>.<sigB64url>`.
 * @param {{ tenantId: string, actorId: string, roles: string[], permissions?: string[], exp?: number }} claims
 * @param {string} secret
 * @returns {string}
 */
export function signPrincipalToken(claims, secret) {
  const validSecret = requireSigningSecret(secret);
  const nowSec = Math.floor(Date.now() / 1000);
  const body = {
    tenantId: String(claims.tenantId || '').trim(),
    actorId: String(claims.actorId || '').trim(),
    roles: Array.isArray(claims.roles) ? claims.roles.map(String) : [],
    permissions: Array.isArray(claims.permissions)
      ? claims.permissions.map(String)
      : [],
    iat: nowSec,
    exp: typeof claims.exp === 'number' ? claims.exp : nowSec + 3600,
  };
  if (!body.tenantId || !body.actorId) {
    throw new Error('Token claims require non-empty tenantId and actorId');
  }
  const encoded = Buffer.from(JSON.stringify(body), 'utf8').toString(
    'base64url',
  );
  const sig = crypto
    .createHmac('sha256', validSecret)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

/**
 * Verify an HMAC-SHA256 signed token. Returns claims or null on any failure.
 * @param {string} token
 * @param {string} secret
 * @param {number} [nowMs]
 */
export function verifyPrincipalToken(token, secret, nowMs = Date.now()) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) return null;
  let validSecret;
  try {
    validSecret = requireSigningSecret(secret);
  } catch {
    return null;
  }
  const expectedSig = crypto
    .createHmac('sha256', validSecret)
    .update(encoded)
    .digest('base64url');
  if (!safeEqual(providedSig, expectedSig)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, 'base64url').toString('utf8'),
    );
    if (
      !parsed ||
      typeof parsed.tenantId !== 'string' ||
      !parsed.tenantId.trim() ||
      typeof parsed.actorId !== 'string' ||
      !parsed.actorId.trim() ||
      !Array.isArray(parsed.roles) ||
      !parsed.roles.every((v) => typeof v === 'string') ||
      !Array.isArray(parsed.permissions) ||
      !parsed.permissions.every((v) => typeof v === 'string')
    ) {
      return null;
    }
    const nowSec = Math.floor(nowMs / 1000);
    if (!Number.isSafeInteger(parsed.exp) || parsed.exp <= nowSec) {
      return null;
    }
    return Object.freeze({
      tenantId: parsed.tenantId.trim(),
      actorId: parsed.actorId.trim(),
      roles: Object.freeze(parsed.roles.map(String)),
      permissions: Object.freeze(
        Array.isArray(parsed.permissions) ? parsed.permissions.map(String) : [],
      ),
      authMethod: 'bearer_hmac',
    });
  } catch {
    return null;
  }
}

function normalizeHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    out[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
  }
  return out;
}

function parseCookies(cookieHeader) {
  const result = Object.create(null);
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) return result;
  for (const pair of cookieHeader.split(';')) {
    const idx = pair.indexOf('=');
    if (idx <= 0) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (key === 'gods_eye_session') {
      if (Object.hasOwn(result, key)) return {};
      try {
        result[key] = decodeURIComponent(val);
      } catch {
        return {};
      }
    }
  }
  return result;
}

/**
 * Centralized fail-closed server-side auth, tenant isolation & RBAC guard.
 *
 * Security invariants:
 * 1. Never trusts raw spoofable identity/role headers (`x-tenant-id`, `x-actor-id`,
 *    `x-actor-roles`, `x-actor-permissions`).
 * 2. Authenticates strictly via verified HMAC-SHA256 Bearer token, signed session cookie,
 *    or SHA-256 DB API key lookup (`findApiKeyByHash`).
 * 3. Rejects any request containing conflicting or unauthenticated spoofed identity headers.
 * 4. Always emits `Cache-Control: no-store`.
 *
 * @param {object} options
 * @param {string} [options.signingSecret]
 * @param {(keyHash: string) => (Promise<object|null> | object | null)} [options.findApiKeyByHash]
 * @param {() => number} [options.now]
 */
export function createAuthGuard(options = {}) {
  const getSecret = () =>
    options.signingSecret ?? process.env.GODS_EYE_AUTH_SECRET;
  const findApiKeyByHash = options.findApiKeyByHash ?? null;
  const now = options.now ?? (() => Date.now());

  /**
   * Authenticate a request and optionally enforce RBAC roles and tenant matching.
   * @param {object} req
   * @param {{ requiredRoles?: string[], resourceTenantId?: string }} [policy]
   */
  async function authenticate(req, policy = {}) {
    const headers = normalizeHeaders(req?.headers);
    const hasSpoofableHeader = SPOOFABLE_HEADERS.some(
      (h) => headers[h] !== undefined && String(headers[h]).trim() !== '',
    );

    let principal = null;
    const authHeader = headers.authorization;
    const apiKeyHeader = headers['x-api-key'];
    const cookies = parseCookies(headers.cookie);

    if (
      typeof authHeader === 'string' &&
      authHeader.toLowerCase().startsWith('bearer ')
    ) {
      const token = authHeader.slice(7).trim();
      principal = verifyPrincipalToken(token, getSecret(), now());
    } else if (
      !authHeader &&
      typeof apiKeyHeader === 'string' &&
      apiKeyHeader.trim()
    ) {
      if (typeof findApiKeyByHash === 'function') {
        const keyHash = sha256Hex(apiKeyHeader.trim());
        const record = await findApiKeyByHash(keyHash);
        if (
          record &&
          record.revokedAt == null &&
          record.revoked_at == null &&
          (record.expiresAt == null || Date.parse(record.expiresAt) > now()) &&
          (record.expires_at == null ||
            Date.parse(record.expires_at) > now()) &&
          typeof (record.tenantId ?? record.tenant_id) === 'string' &&
          typeof (record.actorId ?? record.actor_id) === 'string'
        ) {
          const claimList = (claim, json) => {
            try {
              const values = claim ?? JSON.parse(json ?? '[]');
              return Array.isArray(values) &&
                values.every((v) => typeof v === 'string')
                ? values
                : null;
            } catch {
              return null;
            }
          };
          const roles = claimList(record.roles, record.roles_json);
          const permissions = claimList(
            record.permissions,
            record.permissions_json,
          );
          if (
            roles &&
            permissions &&
            (record.tenantId ?? record.tenant_id).trim() &&
            (record.actorId ?? record.actor_id).trim()
          )
            principal = Object.freeze({
              tenantId: String(record.tenantId ?? record.tenant_id).trim(),
              actorId: String(record.actorId ?? record.actor_id).trim(),
              roles: Object.freeze(roles),
              permissions: Object.freeze(permissions),
              authMethod: 'api_key_sha256',
            });
        }
      }
    } else if (!authHeader && !apiKeyHeader && cookies.gods_eye_session) {
      const verified = verifyPrincipalToken(
        cookies.gods_eye_session,
        getSecret(),
        now(),
      );
      if (verified) {
        principal = Object.freeze({
          ...verified,
          authMethod: 'session_cookie',
        });
      }
    }

    const securityHeaders = {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    if (!principal) {
      return {
        ok: false,
        status: 401,
        error: hasSpoofableHeader
          ? 'unauthenticated_spoofed_identity_headers_rejected'
          : 'unauthenticated',
        headers: securityHeaders,
      };
    }

    // Fail closed if caller attempts to override verified principal via raw headers.
    if (
      headers['x-tenant-id'] &&
      headers['x-tenant-id'].trim() !== principal.tenantId
    ) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden_tenant_header_mismatch',
        headers: securityHeaders,
      };
    }
    if (
      headers['x-actor-id'] &&
      headers['x-actor-id'].trim() !== principal.actorId
    ) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden_actor_header_mismatch',
        headers: securityHeaders,
      };
    }
    if (headers['x-actor-roles'] || headers['x-actor-permissions']) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden_spoofable_role_header',
        headers: securityHeaders,
      };
    }

    if (
      policy.resourceTenantId &&
      policy.resourceTenantId !== principal.tenantId
    ) {
      return {
        ok: false,
        status: 403,
        error: 'forbidden_cross_tenant_access',
        headers: securityHeaders,
      };
    }

    if (
      Array.isArray(policy.requiredRoles) &&
      policy.requiredRoles.length > 0
    ) {
      if (!principal.roles || principal.roles.length === 0) {
        return {
          ok: false,
          status: 403,
          error: 'forbidden_empty_roles',
          headers: securityHeaders,
        };
      }
      const allowed = policy.requiredRoles.some((r) =>
        principal.roles.includes(r),
      );
      if (!allowed) {
        return {
          ok: false,
          status: 403,
          error: 'forbidden_insufficient_role',
          headers: securityHeaders,
        };
      }
    }

    return {
      ok: true,
      status: 200,
      principal,
      headers: securityHeaders,
    };
  }

  return { authenticate };
}

export { SPOOFABLE_HEADERS };
