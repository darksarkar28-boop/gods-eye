import {
  createAuthGuard,
  requireSigningSecret,
} from '../../core/auth/authGuard.js';
import {
  createApiKeyLookup,
  createTenantRateLimiter,
  openProdDatabase,
} from '../../core/db/sqliteClient.js';

export function sendJson(res, statusCode, body, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export function readJsonBody(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    if (req.body !== undefined && typeof req.body === 'object') {
      resolve(req.body);
      return;
    }
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        const err = new Error('Request payload exceeds 512KB limit');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed === null || typeof parsed !== 'object') {
          const err = new Error('JSON body must be an object');
          err.statusCode = 400;
          reject(err);
          return;
        }
        resolve(parsed);
      } catch {
        const err = new Error('Malformed JSON request body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

/**
 * Isolated single-feature HTTP router harness backed by real SQLite,
 * fail-closed authGuard (SHA-256 API key + HMAC Bearer), and per-tenant rate limiter.
 */
export function createIsolatedFeatureRouter({
  db,
  dbPath = ':memory:',
  signingSecret,
  basePath,
  routeHandler,
} = {}) {
  const secret = requireSigningSecret(signingSecret);
  const owned = db ? null : openProdDatabase(dbPath);
  const activeDb = db || owned.db;
  const authGuard = createAuthGuard({
    signingSecret: secret,
    findApiKeyByHash: createApiKeyLookup(activeDb),
  });
  const limiter = createTenantRateLimiter({
    maxRequests: 60,
    windowMs: 60_000,
  });

  return {
    db: activeDb,
    async handleRequest(req, res) {
      const parsedUrl = new URL(
        req.url || '/',
        `http://${req.headers?.host || 'localhost'}`,
      );
      const pathname = parsedUrl.pathname;
      if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
        return false;
      }
      const auth = await authGuard.authenticate(req);
      if (!auth.ok) {
        sendJson(res, auth.statusCode || 401, {
          error: auth.code || 'UNAUTHORIZED',
          message: auth.message || 'Authentication required',
        });
        return true;
      }
      const limit = limiter.consume(auth.principal.tenantId);
      if (!limit.allowed) {
        sendJson(
          res,
          429,
          { error: 'RATE_LIMITED', message: 'Per-tenant rate limit exceeded' },
          { 'retry-after': String(limit.retryAfterSec || 1) },
        );
        return true;
      }
      const method = (req.method || 'GET').toUpperCase();
      try {
        const handled = await routeHandler(req, res, {
          pathname,
          parsedUrl,
          method,
          principal: auth.principal,
        });
        if (handled) return true;
        sendJson(res, 404, {
          error: 'NOT_FOUND',
          message: `Route not found: ${method} ${pathname}`,
        });
        return true;
      } catch (err) {
        sendJson(res, err?.statusCode || 500, {
          error: err?.code || 'INTERNAL_ERROR',
          message: err?.message || 'Unexpected server error',
        });
        return true;
      }
    },
    close() {
      if (owned) owned.close();
    },
  };
}
