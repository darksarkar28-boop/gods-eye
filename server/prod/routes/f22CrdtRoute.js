export const F22_BASE_PATH =
  '/api/v2/gods_eye/r11-crdt-multiplayer-co-editing-presence';

/**
 * Dedicated HTTP route handler for R32-F22 (R11 CRDT Multiplayer Co-Editing & Presence).
 * Supports CRUD on CRDT snapshots, /deltas (POST), /sync (POST), /presence (POST/GET),
 * /:id/stream (SSE presence & delta broadcast), and /telemetry.
 */
export function createF22RouteHandler({
  service,
  sendJson,
  sendSse,
  readJsonBody,
}) {
  return async function handleF22(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F22_BASE_PATH &&
      !pathname.startsWith(`${F22_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F22_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/deltas') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.applyDelta({
        tenantId,
        actorId,
        docId: body?.docId,
        clientId: body?.clientId,
        clock: body?.clock,
        operations: body?.operations,
        simulateFailure,
      });
      sendJson(res, result.degradedFallback ? 200 : 201, result);
      return true;
    }

    if (method === 'POST' && rest === '/sync') {
      const body = await readJsonBody(req);
      const result = service.syncStateVector({
        tenantId,
        docId: body?.docId,
        stateVector: body?.stateVector || {},
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && rest === '/presence') {
      const body = await readJsonBody(req);
      const result = service.updatePresence({
        tenantId,
        actorId,
        docId: body?.docId,
        clientId: body?.clientId,
        cursor: body?.cursor || {},
        status: body?.status || 'online',
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && rest === '/presence') {
      const docId = parsedUrl.searchParams.get('docId') || '';
      sendJson(res, 200, {
        items: service.listPresence(tenantId, docId),
      });
      return true;
    }

    const streamMatch = rest.match(/^\/([^/]+)\/stream$/);
    if (method === 'GET' && streamMatch) {
      const docId = decodeURIComponent(streamMatch[1]);
      const sync = service.syncStateVector({
        tenantId,
        docId,
        stateVector: {},
      });
      const presence = service.listPresence(tenantId, docId);
      sendSse(res, [
        { event: 'crdt_state', data: sync },
        { event: 'presence_snapshot', data: { docId, editors: presence } },
      ]);
      return true;
    }

    if (method === 'GET' && rest === '') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      sendJson(res, 200, {
        items: service.list(tenantId, { limit, offset }),
      });
      return true;
    }

    if (method === 'POST' && rest === '') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey ||
        null;
      const result = service.create({
        tenantId,
        actorId,
        title: body?.title,
        status: body?.status,
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
        payload: body?.payload || body,
      });
      sendJson(res, result.idempotentHit ? 200 : 201, result);
      return true;
    }

    const idMatch = rest.match(/^\/([^/]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (method === 'GET') {
        const found = service.getById(tenantId, id);
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F22 CRDT snapshot not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, found);
        return true;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = service.update({
          tenantId,
          actorId,
          id,
          expectedVersion: body?.expectedVersion,
          title: body?.title,
          status: body?.status,
          payload: body?.payload,
        });
        sendJson(res, 200, updated);
        return true;
      }
      if (method === 'DELETE') {
        const deleted = service.remove(tenantId, id, actorId);
        if (!deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F22 CRDT snapshot not found: ${id}`,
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
