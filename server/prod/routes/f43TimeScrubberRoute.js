export const F43_BASE_PATH =
  '/api/v2/gods_eye/4d-multi-domain-time-scrubber-engine';

/**
 * Creates the HTTP route handler for R32-F43 4D Multi-Domain Time-Scrubber Engine.
 */
export function createF43RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF43(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (!pathname.startsWith(F43_BASE_PATH)) {
      return false;
    }

    const tenantId = principal.tenantId;
    const actorId = principal.actorId;
    const relPath = pathname.slice(F43_BASE_PATH.length) || '/';
    const searchParams = parsedUrl?.searchParams || new URLSearchParams();

    try {
      // GET /telemetry
      if (method === 'GET' && relPath === '/telemetry') {
        const data = service.getTelemetry(tenantId);
        sendJson(res, 200, data);
        return true;
      }

      // POST /keyframes
      if (method === 'POST' && relPath === '/keyframes') {
        const body = await readJsonBody(req);
        const result = service.indexKeyframe(tenantId, actorId, body);
        sendJson(res, result.degraded ? 202 : 201, result);
        return true;
      }

      // GET /:id/window
      const windowMatch = relPath.match(/^\/([^/]+)\/window$/);
      if (method === 'GET' && windowMatch) {
        const id = decodeURIComponent(windowMatch[1]);
        const result = service.queryWindow(tenantId, id, {
          startMs: searchParams.get('startMs'),
          endMs: searchParams.get('endMs'),
          domain: searchParams.get('domain'),
          limit: searchParams.get('limit'),
        });
        sendJson(res, 200, result);
        return true;
      }

      // GET /
      if (method === 'GET' && (relPath === '/' || relPath === '')) {
        const status = searchParams.get('status') || undefined;
        const limit = searchParams.get('limit')
          ? Number(searchParams.get('limit'))
          : undefined;
        const offset = searchParams.get('offset')
          ? Number(searchParams.get('offset'))
          : undefined;
        const items = service.list(tenantId, { status, limit, offset });
        sendJson(res, 200, { items });
        return true;
      }

      // POST /
      if (method === 'POST' && (relPath === '/' || relPath === '')) {
        const body = await readJsonBody(req);
        const idempotencyKey =
          req.headers?.['idempotency-key'] ||
          req.headers?.['x-idempotency-key'] ||
          body?.idempotencyKey;
        const created = service.create(tenantId, actorId, {
          title: body?.title,
          status: body?.status,
          payload: body?.payload,
          idempotencyKey,
        });
        sendJson(res, 201, created);
        return true;
      }

      // /:id routes
      const idMatch = relPath.match(/^\/([^/]+)$/);
      if (idMatch) {
        const id = decodeURIComponent(idMatch[1]);

        if (method === 'GET') {
          const item = service.getById(tenantId, id);
          if (!item) {
            sendJson(res, 404, { error: 'Not found', id });
            return true;
          }
          sendJson(res, 200, item);
          return true;
        }

        if (method === 'PATCH' || method === 'PUT') {
          const body = await readJsonBody(req);
          const updated = service.update(tenantId, id, actorId, {
            expectedVersion: body?.expectedVersion,
            title: body?.title,
            status: body?.status,
            payload: body?.payload,
          });
          if (!updated) {
            sendJson(res, 404, { error: 'Not found', id });
            return true;
          }
          sendJson(res, 200, updated);
          return true;
        }

        if (method === 'DELETE') {
          const deleted = service.delete(tenantId, id, actorId);
          if (!deleted) {
            sendJson(res, 404, { error: 'Not found', id });
            return true;
          }
          sendJson(res, 200, deleted);
          return true;
        }
      }

      sendJson(res, 404, { error: 'Route not found', path: pathname });
      return true;
    } catch (err) {
      const statusCode = err?.statusCode || 500;
      sendJson(res, statusCode, {
        error: err.message || 'Internal server error',
      });
      return true;
    }
  };
}
