export const F40_BASE_PATH = '/api/v2/gods_eye/final-platform-integration';

/**
 * Dedicated HTTP route handler for R32-F40
 * (Final Platform Integration — P8: Aether Edge & Geo Suite).
 * Uses authenticated principal strictly from core/auth/authGuard.js.
 */
export function createF40RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF40(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F40_BASE_PATH &&
      !pathname.startsWith(`${F40_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F40_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, await service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/execute') {
      const body = (await readJsonBody(req)) || {};
      const result = await service.executePipeline(tenantId, actorId, body);
      sendJson(res, 200, result);
      return true;
    }

    const runsMatch = rest.match(/^\/([^/]+)\/runs$/);
    if (method === 'GET' && runsMatch) {
      const id = decodeURIComponent(runsMatch[1]);
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: await service.listRuns(tenantId, id, limit),
      });
      return true;
    }

    if (method === 'GET' && (rest === '' || rest === '/')) {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      sendJson(res, 200, await service.list(tenantId, { limit, offset }));
      return true;
    }

    if (method === 'POST' && (rest === '' || rest === '/')) {
      const body = (await readJsonBody(req)) || {};
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey;
      const result = await service.create(
        tenantId,
        actorId,
        body,
        idempotencyKey,
      );
      sendJson(res, result?.idempotentReplay ? 200 : 201, result);
      return true;
    }

    const idMatch = rest.match(/^\/([^/]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (method === 'GET') {
        const found = await service.get(tenantId, id);
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F40 integration link not found: ${id}`,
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
        const updated = await service.update(tenantId, actorId, id, body, {
          expectedVersion,
        });
        if (!updated) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F40 integration link not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, updated);
        return true;
      }
      if (method === 'DELETE') {
        const deleted = await service.remove(tenantId, id, actorId);
        if (!deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F40 integration link not found: ${id}`,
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
