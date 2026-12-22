export const F08_BASE_PATH =
  '/api/v2/gods_eye/tak-cot-offline-pmtiles-defense-pack';

/**
 * Dedicated HTTP route handler for R32-F08 (TAK/CoT & Offline PMTiles Defense Pack).
 * Supports CRUD, /:id/execute (real node:vm sandboxed isolate with CPU/RAM quotas),
 * /:id/cot.xml (CoT 2.0 XML export), /pmtiles/verify (PMTiles v3 binary header check),
 * /:id/stream SSE progress, and /telemetry.
 */
export function createF08RouteHandler({
  service,
  sendJson,
  sendSse,
  readJsonBody,
}) {
  return async function handleF08(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F08_BASE_PATH &&
      !pathname.startsWith(`${F08_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F08_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, await service.getTelemetry({ tenantId }));
      return true;
    }

    if (method === 'POST' && rest === '/pmtiles/verify') {
      const body = await readJsonBody(req);
      sendJson(
        res,
        200,
        await service.verifyPmtiles({
          headerBase64: body?.headerBase64,
          expectedSha256: body?.expectedSha256,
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

    const executeMatch = rest.match(/^\/([^/]+)\/execute$/);
    if (method === 'POST' && executeMatch) {
      const body = await readJsonBody(req);
      sendJson(
        res,
        200,
        await service.executeIsolate({
          tenantId,
          actorId,
          id: decodeURIComponent(executeMatch[1]),
          code: body?.code,
          contextData: body?.contextData,
        }),
      );
      return true;
    }

    const cotXmlMatch = rest.match(/^\/([^/]+)\/cot\.xml$/);
    if (method === 'GET' && cotXmlMatch) {
      const exported = await service.exportCotXml({
        tenantId,
        id: decodeURIComponent(cotXmlMatch[1]),
      });
      if (parsedUrl.searchParams.get('format') === 'json') {
        sendJson(res, 200, exported);
      } else {
        res.writeHead(200, {
          'content-type': 'application/xml; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(exported.xml);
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
            message: `R32-F08 entity not found: ${id}`,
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
