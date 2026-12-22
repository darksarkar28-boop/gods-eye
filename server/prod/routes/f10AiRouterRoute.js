export const F10_BASE_PATH =
  '/api/v2/gods_eye/r38-unified-ai-router-dlp-guardrails';

/**
 * Dedicated HTTP route handler for R32-F10 (R38 Unified AI Router & DLP Guardrails).
 * Supports CRUD, /route (OWN-04 contracts.ai.router.openai.v1 Pareto routing + DLP),
 * /dlp/scan (standalone PII/secret scan & redaction), /dlp/audit (persisted audit trail),
 * and /telemetry.
 */
export function createF10RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF10(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F10_BASE_PATH &&
      !pathname.startsWith(`${F10_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F10_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, await service.getTelemetry({ tenantId }));
      return true;
    }

    if (method === 'POST' && rest === '/route') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1';
      const result = await service.routeChatCompletion({
        tenantId,
        actorId,
        input: body,
        simulateFailure,
      });
      sendJson(res, 200, result, {
        'x-router-overhead-ms': String(result.routerOverheadMs ?? 0),
      });
      return true;
    }

    if (method === 'POST' && rest === '/dlp/scan') {
      const body = await readJsonBody(req);
      sendJson(
        res,
        200,
        await service.scanDlp({
          tenantId,
          actorId,
          text: body?.text ?? body?.prompt ?? '',
          dlpMode: body?.dlpMode || body?.dlpPolicy || 'redact',
        }),
      );
      return true;
    }

    if (method === 'GET' && rest === '/dlp/audit') {
      sendJson(
        res,
        200,
        await service.listDlpAudit({
          tenantId,
          limit: Number(parsedUrl.searchParams.get('limit') || 50),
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

    const idMatch = rest.match(/^\/([^/]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (method === 'GET') {
        const found = await service.getById({ tenantId, id });
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F10 entity not found: ${id}`,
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
