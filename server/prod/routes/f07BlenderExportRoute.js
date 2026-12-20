export const F07_BASE_PATH =
  '/api/v2/gods_eye/blender-r09-4k-broadcast-reel-export';

/**
 * Dedicated HTTP route handler for R32-F07 (Blender & R09 4K Broadcast Reel Export).
 * Supports CRUD, /:id/dispatch (durable idempotent webhook delivery),
 * /:id/deliveries, /:id/script.py (Blender bpy export), /verify-webhook,
 * /:id/stream SSE progress, and /telemetry.
 */
export function createF07RouteHandler({
  service,
  sendJson,
  sendSse,
  readJsonBody,
}) {
  return async function handleF07(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F07_BASE_PATH &&
      !pathname.startsWith(`${F07_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F07_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, await service.getTelemetry({ tenantId }));
      return true;
    }

    if (method === 'POST' && rest === '/verify-webhook') {
      const body = await readJsonBody(req);
      const signatureHeader =
        body?.signatureHeader || req.headers?.['x-gods-eye-signature'] || '';
      sendJson(
        res,
        200,
        await service.verifyWebhook({
          payload: body?.payload ?? '',
          signatureHeader: String(signatureHeader),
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

    const dispatchMatch = rest.match(/^\/([^/]+)\/dispatch$/);
    if (method === 'POST' && dispatchMatch) {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey ||
        null;
      const simulateTargetFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        body?.simulateTargetFailure === true;
      const result = await service.dispatchWebhook({
        tenantId,
        actorId,
        id: decodeURIComponent(dispatchMatch[1]),
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
        targetUrl: body?.targetUrl,
        simulateTargetFailure,
      });
      sendJson(res, result.idempotentReplay ? 200 : 201, result);
      return true;
    }

    const deliveriesMatch = rest.match(/^\/([^/]+)\/deliveries$/);
    if (method === 'GET' && deliveriesMatch) {
      sendJson(
        res,
        200,
        await service.listDeliveries({
          tenantId,
          id: decodeURIComponent(deliveriesMatch[1]),
        }),
      );
      return true;
    }

    const scriptMatch = rest.match(/^\/([^/]+)\/script\.py$/);
    if (method === 'GET' && scriptMatch) {
      const generated = await service.generateScript({
        tenantId,
        id: decodeURIComponent(scriptMatch[1]),
      });
      if (parsedUrl.searchParams.get('format') === 'json') {
        sendJson(res, 200, generated);
      } else {
        res.writeHead(200, {
          'content-type': 'text/x-python; charset=utf-8',
          'cache-control': 'no-store',
          'x-script-sha256': generated.sha256,
        });
        res.end(generated.script);
      }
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
            message: `R32-F07 entity not found: ${id}`,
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
