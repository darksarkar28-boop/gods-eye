export const F37_BASE_PATH =
  '/api/v2/gods_eye/cross-org-federated-sharing-data-marketplace';

/**
 * Dedicated HTTP route handler for R32-F37
 * (Cross-Org Federated Sharing & Data Marketplace).
 * Uses authenticated principal strictly from core/auth/authGuard.js.
 */
export function createF37RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF37(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F37_BASE_PATH &&
      !pathname.startsWith(`${F37_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F37_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/negotiate') {
      const body = (await readJsonBody(req)) || {};
      const result = service.negotiateCapabilities(tenantId, actorId, body);
      sendJson(res, result.degraded ? 202 : 200, result);
      return true;
    }

    const hsMatch = rest.match(/^\/([^/]+)\/handshakes$/);
    if (method === 'GET' && hsMatch) {
      const linkId = decodeURIComponent(hsMatch[1]);
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listHandshakes(tenantId, linkId, limit),
      });
      return true;
    }

    if (method === 'GET' && (rest === '' || rest === '/')) {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const status = parsedUrl.searchParams.get('status') || undefined;
      sendJson(res, 200, {
        items: service.list(tenantId, { status, limit, offset }),
      });
      return true;
    }

    if (method === 'POST' && (rest === '' || rest === '/')) {
      const body = (await readJsonBody(req)) || {};
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey;
      const result = service.create(tenantId, actorId, body, {
        idempotencyKey,
      });
      sendJson(res, result.idempotentReplay ? 200 : 201, result);
      return true;
    }

    const idMatch = rest.match(/^\/([^/]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (method === 'GET') {
        const found = service.get(tenantId, id);
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F37 federation link not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, found);
        return true;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = (await readJsonBody(req)) || {};
        const expectedVersion =
          body?.expectedVersion !== undefined
            ? Number(body.expectedVersion)
            : undefined;
        const updated = service.update(tenantId, actorId, id, body, {
          expectedVersion,
        });
        if (!updated) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F37 federation link not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, updated);
        return true;
      }
      if (method === 'DELETE') {
        const deleted = service.remove(tenantId, id, actorId);
        if (!deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F37 federation link not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, { deleted: true, id });
        return true;
      }
    }

    return false;
  };
}
