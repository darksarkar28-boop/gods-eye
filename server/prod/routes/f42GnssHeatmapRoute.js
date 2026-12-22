export const F42_BASE_PATH =
  '/api/v2/gods_eye/gps-gnss-spoofing-jamming-heatmap';

/**
 * Dedicated HTTP route handler for R32-F42
 * (GPS/GNSS Spoofing & Jamming Heatmap).
 * Uses authenticated principal strictly from core/auth/authGuard.js.
 */
export function createF42RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF42(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F42_BASE_PATH &&
      !pathname.startsWith(`${F42_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F42_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, await service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/samples') {
      const body = (await readJsonBody(req)) || {};
      const result = await service.ingestSample(tenantId, actorId, body);
      sendJson(res, result?.degraded ? 200 : 201, result);
      return true;
    }

    const samplesMatch = rest.match(/^\/([^/]+)\/samples$/);
    if (method === 'GET' && samplesMatch) {
      const id = decodeURIComponent(samplesMatch[1]);
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: await service.listSamples(tenantId, id, limit),
      });
      return true;
    }

    if (method === 'GET' && (rest === '' || rest === '/')) {
      const status = parsedUrl.searchParams.get('status') || undefined;
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      sendJson(
        res,
        200,
        await service.list(tenantId, { status, limit, offset }),
      );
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
            message: `R32-F42 GNSS spoofing cell not found: ${id}`,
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
            message: `R32-F42 GNSS spoofing cell not found: ${id}`,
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
            message: `R32-F42 GNSS spoofing cell not found: ${id}`,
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
