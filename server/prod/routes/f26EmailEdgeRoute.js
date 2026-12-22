export const F26_BASE_PATH =
  '/api/v2/gods_eye/r25-branded-email-edge-inbound-reply-pipe';

/**
 * Dedicated HTTP route handler for R32-F26 (R25 Branded Email Edge & Inbound Reply Pipe).
 * Supports CRUD on delivery log records, /domains (POST/GET), /relay/enqueue (POST),
 * /inbound/replies (POST/GET), and /telemetry (GET).
 */
export function createF26RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF26(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F26_BASE_PATH &&
      !pathname.startsWith(`${F26_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F26_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/domains') {
      const body = await readJsonBody(req);
      const configured = service.configureDomain(tenantId, body || {});
      sendJson(res, 201, configured);
      return true;
    }

    if (method === 'GET' && rest === '/domains') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, { items: service.listDomains(tenantId, limit) });
      return true;
    }

    if (method === 'POST' && rest === '/relay/enqueue') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey;
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.enqueueRelay(
        tenantId,
        actorId,
        { ...(body || {}), simulateFailure },
        { idempotencyKey },
      );
      sendJson(res, 201, result);
      return true;
    }

    if (method === 'POST' && rest === '/inbound/replies') {
      const body = await readJsonBody(req);
      const reply = service.ingestInboundReply(tenantId, body || {});
      sendJson(res, 201, reply);
      return true;
    }

    if (method === 'GET' && rest === '/inbound/replies') {
      const threadId = parsedUrl.searchParams.get('threadId') || undefined;
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listInboundReplies(tenantId, { threadId, limit }),
      });
      return true;
    }

    if (method === 'GET' && (rest === '' || rest === '/')) {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const status = parsedUrl.searchParams.get('status') || undefined;
      sendJson(res, 200, {
        items: service.list(tenantId, { limit, status }),
      });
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
            message: `R32-F26 delivery record not found: ${id}`,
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
            message: `R32-F26 delivery record not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, updated);
        return true;
      }

      if (method === 'DELETE') {
        const deleted = service.remove(tenantId, id);
        if (!deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F26 delivery record not found: ${id}`,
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
