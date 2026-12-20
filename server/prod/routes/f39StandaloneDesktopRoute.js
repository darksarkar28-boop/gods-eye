export const F39_BASE_PATH = '/api/v2/gods_eye/standalone-desktop-application';

/**
 * Dedicated HTTP route handler for R32-F39 (Standalone Desktop Application).
 * Uses authenticated principal strictly from core/auth/authGuard.js.
 */
export function createF39RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF39(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F39_BASE_PATH &&
      !pathname.startsWith(`${F39_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F39_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, await service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/sync') {
      const body = (await readJsonBody(req)) || {};
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey;
      const result = await service.reconcileDesktopSync(
        tenantId,
        actorId,
        body,
        { idempotencyKey },
      );
      sendJson(res, 200, result);
      return true;
    }

    const conflictMatch = rest.match(/^\/([^/]+)\/conflicts$/);
    if (method === 'GET' && conflictMatch) {
      const deviceId = decodeURIComponent(conflictMatch[1]);
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(
        res,
        200,
        await service.listConflicts(tenantId, deviceId, limit),
      );
      return true;
    }

    if (method === 'GET' && (rest === '' || rest === '/')) {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const status = parsedUrl.searchParams.get('status') || undefined;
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
      const result = await service.create(tenantId, actorId, body, {
        idempotencyKey,
      });
      sendJson(res, result.idempotentReplay ? 200 : 201, result);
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
            message: `R32-F39 desktop sync state not found: ${id}`,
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
            message: `R32-F39 desktop sync state not found: ${id}`,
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
            message: `R32-F39 desktop sync state not found: ${id}`,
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
