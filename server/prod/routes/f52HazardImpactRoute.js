export const F52_BASE_PATH =
  '/api/v2/gods_eye/wildfires-seismic-cyclone-asset-impact';

/**
 * Dedicated HTTP route handler for R32-F52
 * (Wildfires, Seismic & Cyclone Asset-Impact).
 */
export function createF52RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF52(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F52_BASE_PATH &&
      !pathname.startsWith(`${F52_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F52_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/assess') {
      const body = (await readJsonBody(req)) || {};
      const result = service.assessImpact(tenantId, actorId, body);
      sendJson(res, 201, result);
      return true;
    }

    const assessMatch = rest.match(/^\/([^/]+)\/assessments$/);
    if (method === 'GET' && assessMatch) {
      const id = decodeURIComponent(assessMatch[1]);
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listAssessments(tenantId, id, limit),
      });
      return true;
    }

    if (method === 'GET' && (rest === '' || rest === '/')) {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const status = parsedUrl.searchParams.get('status') || undefined;
      sendJson(res, 200, {
        items: service.list(tenantId, { limit, offset, status }),
      });
      return true;
    }

    if (method === 'POST' && (rest === '' || rest === '/')) {
      const body = (await readJsonBody(req)) || {};
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey;
      const created = service.create(tenantId, actorId, body, {
        idempotencyKey,
      });
      sendJson(res, created.idempotentReplay ? 200 : 201, created);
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
            message: `R32-F52 hazard record not found: ${id}`,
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
            message: `R32-F52 hazard record not found: ${id}`,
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
            message: `R32-F52 hazard record not found: ${id}`,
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
