export const F11_BASE_PATH =
  '/api/v2/gods_eye/r07-telemetry-error-usage-metering-hook';

/**
 * Dedicated HTTP route handler for R32-F11 (R07 Telemetry, Error & Usage Metering Hook).
 * Supports CRUD for SLO windows, /spans ingestion & listing, /usage immutable ledger,
 * /:id/slo burn-rate evaluation, /:id/stream SSE telemetry, and /telemetry.
 */
export function createF11RouteHandler({
  service,
  sendJson,
  sendSse,
  readJsonBody,
}) {
  return async function handleF11(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F11_BASE_PATH &&
      !pathname.startsWith(`${F11_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F11_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/spans') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.ingestSpan({
        tenantId,
        actorId,
        span: body?.span || body,
        policy: body?.policy || {},
        simulateFailure,
      });
      sendJson(res, result.degradedFallback ? 200 : 201, result);
      return true;
    }

    if (method === 'GET' && rest === '/spans') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const errorsOnly = parsedUrl.searchParams.get('errorsOnly') === '1';
      sendJson(res, 200, {
        items: service.listSpans(tenantId, { limit, errorsOnly }),
      });
      return true;
    }

    if (method === 'POST' && rest === '/usage') {
      const body = await readJsonBody(req);
      const entry = service.recordUsage({
        tenantId,
        actorId,
        meterName: body?.meterName,
        units: body?.units,
        costUsd: body?.costUsd,
        metadata: body?.metadata,
      });
      sendJson(res, 201, entry);
      return true;
    }

    if (method === 'GET' && rest === '/usage') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listUsageLedger(tenantId, { limit }),
      });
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

    const sloMatch = rest.match(/^\/([^/]+)\/slo$/);
    if (method === 'GET' && sloMatch) {
      const id = decodeURIComponent(sloMatch[1]);
      sendJson(res, 200, service.evaluateSlo(tenantId, id));
      return true;
    }

    const streamMatch = rest.match(/^\/([^/]+)\/stream$/);
    if (method === 'GET' && streamMatch) {
      const id = decodeURIComponent(streamMatch[1]);
      const evaluation = service.evaluateSlo(tenantId, id);
      sendSse(res, [
        { event: 'slo_snapshot', data: evaluation },
        {
          event: 'telemetry_complete',
          data: { id, status: evaluation.status },
        },
      ]);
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
            message: `R32-F11 SLO window not found: ${id}`,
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
        const deleted = service.remove(tenantId, id);
        if (!deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F11 SLO window not found: ${id}`,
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
