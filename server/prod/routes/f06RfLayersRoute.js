export const F06_BASE_PATH =
  '/api/v2/gods_eye/rf-jamming-satellite-pass-storm-layers';

/**
 * Dedicated HTTP route handler for R32-F06 (RF Jamming, Satellite Pass & Storm Layers).
 * Supports CRUD, cursor pagination, /query federated pushdown, /signals ingestion,
 * /:id/stream SSE progress, and /telemetry.
 */
export function createF06RouteHandler({
  service,
  sendJson,
  sendSse,
  readJsonBody,
}) {
  return async function handleF06(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F06_BASE_PATH &&
      !pathname.startsWith(`${F06_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F06_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, await service.getTelemetry({ tenantId }));
      return true;
    }

    if (method === 'POST' && rest === '/query') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1';
      sendJson(
        res,
        200,
        await service.executeFederatedQuery({
          tenantId,
          actorId,
          input: body,
          simulateFailure,
        }),
      );
      return true;
    }

    if (method === 'POST' && rest === '/signals') {
      const body = await readJsonBody(req);
      sendJson(
        res,
        201,
        await service.ingestSignals({
          tenantId,
          actorId,
          signals: body?.signals,
        }),
      );
      return true;
    }

    if (method === 'GET' && rest === '') {
      sendJson(
        res,
        200,
        await service.list({
          tenantId,
          status: parsedUrl.searchParams.get('status') || null,
          limit: Number(parsedUrl.searchParams.get('limit') || 50),
          offset: Number(parsedUrl.searchParams.get('offset') || 0),
          cursor: parsedUrl.searchParams.get('cursor') || null,
        }),
      );
      return true;
    }

    if (method === 'POST' && rest === '') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        null;
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1';
      const result = await service.create({
        tenantId,
        actorId,
        input: body,
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
        simulateFailure,
      });
      sendJson(res, result.idempotentReplay ? 200 : 201, result);
      return true;
    }

    const streamMatch = rest.match(/^\/([^/]+)\/stream$/);
    if (method === 'GET' && streamMatch) {
      const events = await service.streamProgress({
        tenantId,
        id: decodeURIComponent(streamMatch[1]),
      });
      sendSse(res, events);
      return true;
    }

    const idMatch = rest.match(/^\/([^/]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (method === 'GET') {
        const found = await service.getById({ tenantId, id });
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F06 entity not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, found);
        return true;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const expectedVersion =
          body.expectedVersion !== undefined
            ? Number(body.expectedVersion)
            : req.headers?.['if-match']
              ? Number(String(req.headers['if-match']).replace(/"/g, ''))
              : undefined;
        sendJson(
          res,
          200,
          await service.update({
            tenantId,
            actorId,
            id,
            expectedVersion,
            input: body,
          }),
        );
        return true;
      }
      if (method === 'DELETE') {
        sendJson(res, 200, await service.delete({ tenantId, actorId, id }));
        return true;
      }
    }

    sendJson(res, 405, {
      error: 'METHOD_NOT_ALLOWED',
      message: `Unsupported ${method} on ${pathname}`,
    });
    return true;
  };
}
