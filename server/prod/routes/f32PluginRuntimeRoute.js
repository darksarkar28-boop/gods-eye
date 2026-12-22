export const F32_BASE_PATH =
  '/api/v2/gods_eye/sandboxed-plugin-marketplace-hook-runtime';

/**
 * Dedicated HTTP route handler for R32-F32 (Sandboxed Plugin & Marketplace Hook Runtime).
 * Supports CRUD on installed extensions, /install (POST), /execute (POST),
 * /:id/executions (GET), and /telemetry (GET).
 */
export function createF32RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF32(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F32_BASE_PATH &&
      !pathname.startsWith(`${F32_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F32_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/install') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey;
      const installed = service.installExtension(
        tenantId,
        actorId,
        body || {},
        {
          idempotencyKey,
        },
      );
      sendJson(res, 201, installed);
      return true;
    }

    if (method === 'POST' && rest === '/execute') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = await service.executeHook(tenantId, actorId, {
        ...(body || {}),
        simulateFailure,
      });
      sendJson(res, 200, result);
      return true;
    }

    const execMatch = rest.match(/^\/([^/]+)\/executions$/);
    if (method === 'GET' && execMatch) {
      const id = decodeURIComponent(execMatch[1]);
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listExecutions(tenantId, id, limit),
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
            message: `R32-F32 extension not found: ${id}`,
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
            message: `R32-F32 extension not found: ${id}`,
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
            message: `R32-F32 extension not found: ${id}`,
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
