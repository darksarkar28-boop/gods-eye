import {
  createAuthGuard,
  requireSigningSecret,
} from '../../core/auth/authGuard.js';
import {
  createApiKeyLookup,
  openProdDatabase,
} from '../../core/db/sqliteClient.js';

export function sendJson(res, statusCode, body, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

export function rejectRequest(statusCode, code) {
  throw Object.assign(new Error(code), { statusCode, code });
}

export async function readJsonBody(req, maxBytes = 512 * 1024) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || ''))
    rejectRequest(415, 'JSON_REQUIRED');
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBytes) {
      req.resume();
      rejectRequest(413, 'PAYLOAD_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  let parsed;
  try {
    parsed = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    );
  } catch {
    rejectRequest(400, 'INVALID_JSON');
  }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object')
    rejectRequest(400, 'OBJECT_REQUIRED');
  return parsed;
}

// One fixed window per verified tenant across routes and database connections.
export function consumeRequest(db, tenant, now = Date.now()) {
  return db
    .prepare(
      `INSERT INTO tenant_limits VALUES(?,?,1)
 ON CONFLICT(tenant_id) DO UPDATE SET
 requests=CASE WHEN ends<=? THEN 1 ELSE min(requests+1,61) END,
 ends=CASE WHEN ends<=? THEN excluded.ends ELSE ends END
 RETURNING requests,ends`,
    )
    .get(tenant, now + 60000, now, now);
}

export function createIsolatedFeatureRouter({
  db,
  dbPath = ':memory:',
  signingSecret,
  basePath,
  routeHandler,
  requiredRoles = [],
} = {}) {
  const secret = requireSigningSecret(signingSecret);
  const owned = db ? null : openProdDatabase(dbPath);
  const activeDb = db || owned.db;
  const guard = createAuthGuard({
    signingSecret: secret,
    findApiKeyByHash: createApiKeyLookup(activeDb),
  });
  return {
    db: activeDb,
    async handleRequest(req, res) {
      try {
        const parsedUrl = new URL(req.url || '/', 'http://localhost');
        const { pathname } = parsedUrl;
        if (pathname !== basePath && !pathname.startsWith(basePath + '/'))
          return false;
        const method = req.method.toUpperCase();
        const auth = await guard.authenticate(req, { requiredRoles });
        if (!auth.ok) rejectRequest(auth.status, auth.error);
        const { principal } = auth;
        const origin = req.headers.origin;
        if (
          origin ||
          (principal.authMethod === 'session_cookie' &&
            !['GET', 'HEAD'].includes(method))
        ) {
          const expected =
            (req.socket.encrypted ? 'https://' : 'http://') + req.headers.host;
          if (
            origin !== expected ||
            req.headers['sec-fetch-site'] === 'cross-site'
          )
            rejectRequest(403, 'ORIGIN_DENIED');
        }
        const limit = consumeRequest(activeDb, principal.tenantId);
        if (limit.requests > 60) {
          sendJson(
            res,
            429,
            { error: 'RATE_LIMITED' },
            {
              'retry-after': String(
                Math.max(1, Math.ceil((limit.ends - Date.now()) / 1000)),
              ),
            },
          );
          return true;
        }
        if (
          !(await routeHandler(req, res, {
            pathname,
            parsedUrl,
            method,
            principal,
          }))
        )
          sendJson(res, 404, { error: 'NOT_FOUND' });
      } catch (error) {
        const status = error.statusCode;
        if (!res.headersSent) {
          if (Number.isInteger(status) && status >= 400 && status < 500)
            sendJson(res, status, { error: error.code || 'REQUEST_REJECTED' });
          else if (error.errcode === 5)
            sendJson(
              res,
              503,
              { error: 'DATABASE_BUSY' },
              { 'retry-after': '3' },
            );
          else sendJson(res, 500, { error: 'INTERNAL_ERROR' });
        }
      }
      return true;
    },
    close() {
      owned?.close();
    },
  };
}
