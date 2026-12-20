export const F21_BASE_PATH =
  '/api/v2/gods_eye/edge-caching-streaming-latency-optimization';

/**
 * Dedicated HTTP route handler for R32-F21 (Edge Caching, Streaming & Latency Optimization).
 * Supports CRUD on benchmark runs, /cache/fetch (singleflight + LRU), /cache (GET/DELETE),
 * /benchmark (40%+ P95 reduction SLA), /:id/stream (SSE), and /telemetry.
 */
export function createF21RouteHandler({
  service,
  sendJson,
  sendSse,
  readJsonBody,
}) {
  return async function handleF21(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F21_BASE_PATH &&
      !pathname.startsWith(`${F21_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F21_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/cache/fetch') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = await service.fetchCoalesced({
        tenantId,
        cacheKey: body?.cacheKey,
        ttlMs: body?.ttlMs ?? 30_000,
        originPayload: body?.originPayload ?? null,
        originDelayMs: body?.originDelayMs ?? 0,
        simulateFailure,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && rest === '/cache') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listCacheEntries(tenantId, { limit }),
      });
      return true;
    }

    const cacheKeyMatch = rest.match(/^\/cache\/([^/]+)$/);
    if (method === 'DELETE' && cacheKeyMatch) {
      const cacheKey = decodeURIComponent(cacheKeyMatch[1]);
      const invalidated = service.invalidateCacheKey(tenantId, cacheKey);
      sendJson(res, 200, { invalidated, cacheKey });
      return true;
    }

    if (method === 'POST' && rest === '/benchmark') {
      const body = await readJsonBody(req);
      const result = service.evaluateBenchmark({
        tenantId,
        baselineLatenciesMs: body?.baselineLatenciesMs,
        optimizedLatenciesMs: body?.optimizedLatenciesMs,
      });
      sendJson(res, 200, result);
      return true;
    }

    const streamMatch = rest.match(/^\/([^/]+)\/stream$/);
    if (method === 'GET' && streamMatch) {
      const id = decodeURIComponent(streamMatch[1]);
      const found = service.getById(tenantId, id);
      if (!found) {
        sendJson(res, 404, {
          error: 'NOT_FOUND',
          message: `R32-F21 benchmark run not found: ${id}`,
        });
        return true;
      }
      sendSse(res, [
        {
          event: 'perf_snapshot',
          data: {
            id,
            record: found,
            telemetry: service.getTelemetry(tenantId),
          },
        },
        { event: 'stream_complete', data: { id, status: found.status } },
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
            message: `R32-F21 benchmark run not found: ${id}`,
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
            message: `R32-F21 benchmark run not found: ${id}`,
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
