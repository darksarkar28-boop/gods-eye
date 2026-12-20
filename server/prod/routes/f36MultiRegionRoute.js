export const F36_BASE_PATH =
  '/api/v2/gods_eye/active-active-multi-region-geo-replication';

/**
 * Dedicated HTTP route handler for R32-F36
 * (Active-Active Multi-Region Geo-Replication).
 */
export function createF36RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF36(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F36_BASE_PATH &&
      !pathname.startsWith(`${F36_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F36_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/replicate') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.replicateShard(tenantId, actorId, {
        ...(body || {}),
        simulateFailure,
      });
      sendJson(res, 201, result);
      return true;
    }

    const eventsMatch = rest.match(/^\/([^/]+)\/events$/);
    if (method === 'GET' && eventsMatch) {
      const id = decodeURIComponent(eventsMatch[1]);
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listReplicationEvents(tenantId, id, limit),
      });
      return true;
    }

    if (method === 'GET' && (rest === '' || rest === '/')) {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const status = parsedUrl.searchParams.get('status') || undefined;
      sendJson(res, 200, { items: service.list(tenantId, { limit, status }) });
      return true;
    }

    if (method === 'POST' && (rest === '' || rest === '/')) {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey;
      const created = service.create(tenantId, actorId, body || {}, {
        idempotencyKey,
      });
      sendJson(res, 201, created);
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
            message: `R32-F36 shard not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, found);
        return true;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const expectedVersion =
          body?.expectedVersion !== undefined
            ? Number(body.expectedVersion)
            : undefined;
        const updated = service.update(tenantId, actorId, id, body || {}, {
          expectedVersion,
        });
        if (!updated) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F36 shard not found: ${id}`,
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
            message: `R32-F36 shard not found: ${id}`,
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
