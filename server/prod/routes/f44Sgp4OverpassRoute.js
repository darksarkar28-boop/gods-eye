export const F44_BASE_PATH =
  '/api/v2/gods_eye/sgp4-satellite-overpass-conjunction';

export function createF44RouteHandler({ service, sendJson, readJsonBody }) {
  async function handleF44(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (!pathname.startsWith(F44_BASE_PATH)) {
      return false;
    }

    const suffix = pathname.slice(F44_BASE_PATH.length) || '/';
    if (suffix !== '/' && !suffix.startsWith('/')) {
      return false;
    }

    const tenantId = principal?.tenantId;
    const actorId = principal?.actorId;
    if (!tenantId || !actorId) {
      sendJson(res, 401, {
        error: 'Unauthorized: missing principal tenantId or actorId',
      });
      return true;
    }

    const upperMethod = String(method || req.method || 'GET').toUpperCase();
    const searchParams = parsedUrl?.searchParams ?? new URLSearchParams();

    try {
      // GET /telemetry
      if (suffix === '/telemetry' && upperMethod === 'GET') {
        const telemetry = await service.getTelemetry(tenantId);
        sendJson(res, 200, telemetry);
        return true;
      }

      // POST /screen
      if (suffix === '/screen' && upperMethod === 'POST') {
        const body = await readJsonBody(req);
        const result = await service.screenConjunction(tenantId, actorId, body);
        sendJson(res, 201, result);
        return true;
      }

      // GET /:id/conjunctions
      const conjunctionMatch = suffix.match(/^\/([^/]+)\/conjunctions$/);
      if (conjunctionMatch && upperMethod === 'GET') {
        const id = decodeURIComponent(conjunctionMatch[1]);
        const limit = searchParams.get('limit')
          ? Number(searchParams.get('limit'))
          : 50;
        const items = await service.listConjunctions(tenantId, id, limit);
        sendJson(res, 200, { overpassId: id, items });
        return true;
      }

      // GET /
      if (suffix === '/' && upperMethod === 'GET') {
        const status = searchParams.get('status') || undefined;
        const limit = searchParams.get('limit')
          ? Number(searchParams.get('limit'))
          : 50;
        const offset = searchParams.get('offset')
          ? Number(searchParams.get('offset'))
          : 0;
        const items = await service.list(
          tenantId,
          { status, limit, offset },
          actorId,
        );
        sendJson(res, 200, { items });
        return true;
      }

      // POST /
      if (suffix === '/' && upperMethod === 'POST') {
        const body = await readJsonBody(req);
        const created = await service.create(tenantId, actorId, body);
        sendJson(res, 201, created);
        return true;
      }

      // /:id routes
      const idMatch = suffix.match(/^\/([^/]+)$/);
      if (idMatch) {
        const id = decodeURIComponent(idMatch[1]);

        if (upperMethod === 'GET') {
          const item = await service.getById(tenantId, id, actorId);
          if (!item) {
            sendJson(res, 404, { error: 'Not found' });
            return true;
          }
          sendJson(res, 200, item);
          return true;
        }

        if (upperMethod === 'PATCH' || upperMethod === 'PUT') {
          const body = await readJsonBody(req);
          const updated = await service.update(tenantId, id, actorId, body);
          if (!updated) {
            sendJson(res, 404, { error: 'Not found' });
            return true;
          }
          sendJson(res, 200, updated);
          return true;
        }

        if (upperMethod === 'DELETE') {
          const deleted = await service.delete(tenantId, id, actorId);
          if (!deleted) {
            sendJson(res, 404, { error: 'Not found' });
            return true;
          }
          sendJson(res, 200, deleted);
          return true;
        }
      }

      sendJson(res, 404, { error: 'Route not found' });
      return true;
    } catch (err) {
      const statusCode = Number(err?.statusCode) || 500;
      sendJson(res, statusCode, {
        error: err?.message || 'Internal Server Error',
        code: err?.code || 'F44_ERROR',
      });
      return true;
    }
  }

  return handleF44;
}
