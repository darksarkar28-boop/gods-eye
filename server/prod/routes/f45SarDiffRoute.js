/**
 * R32-F45: Sentinel-1/2 & SAR Change-Detection — HTTP Route Handler
 * Base Path: /api/v2/gods_eye/sentinel-1-2-sar-change-detection
 */

export const F45_BASE_PATH =
  '/api/v2/gods_eye/sentinel-1-2-sar-change-detection';

/**
 * Create the HTTP route handler for F45 endpoints.
 * @param {{ service: object, sendJson: Function, readJsonBody: Function }} options
 */
export function createF45RouteHandler({ service, sendJson, readJsonBody }) {
  async function handleF45(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (!pathname.startsWith(F45_BASE_PATH)) {
      return false;
    }

    const tenantId = principal.tenantId;
    const actorId = principal.actorId;
    const subPath = pathname.slice(F45_BASE_PATH.length) || '/';

    try {
      // GET /telemetry
      if (method === 'GET' && subPath === '/telemetry') {
        const telemetry = service.getTelemetry(tenantId);
        sendJson(res, 200, telemetry);
        return true;
      }

      // POST /analyze
      if (method === 'POST' && subPath === '/analyze') {
        const body = await readJsonBody(req);
        const result = service.analyzeChange(tenantId, actorId, body);
        sendJson(res, 200, result);
        return true;
      }

      // GET /:id/diffs
      const diffsMatch = subPath.match(/^\/([^/]+)\/diffs$/);
      if (method === 'GET' && diffsMatch) {
        const id = decodeURIComponent(diffsMatch[1]);
        const limit = parsedUrl?.searchParams?.get('limit');
        const diffs = service.listDiffs(
          tenantId,
          id,
          limit ? Number(limit) : 50,
        );
        sendJson(res, 200, {
          detectionId: id,
          items: diffs,
          count: diffs.length,
        });
        return true;
      }

      // GET /
      if (method === 'GET' && (subPath === '/' || subPath === '')) {
        const status = parsedUrl?.searchParams?.get('status') || undefined;
        const limit = parsedUrl?.searchParams?.get('limit');
        const offset = parsedUrl?.searchParams?.get('offset');
        const result = service.list(tenantId, {
          status,
          limit: limit ? Number(limit) : 50,
          offset: offset ? Number(offset) : 0,
        });
        sendJson(res, 200, result);
        return true;
      }

      // POST /
      if (method === 'POST' && (subPath === '/' || subPath === '')) {
        const body = await readJsonBody(req);
        const result = service.create(tenantId, actorId, body);
        sendJson(res, 201, result);
        return true;
      }

      // /:id routes
      const idMatch = subPath.match(/^\/([^/]+)$/);
      if (idMatch) {
        const id = decodeURIComponent(idMatch[1]);

        if (method === 'GET') {
          const result = service.getById(tenantId, id, actorId);
          sendJson(res, 200, result);
          return true;
        }

        if (method === 'PATCH' || method === 'PUT') {
          const body = await readJsonBody(req);
          const result = service.update(tenantId, id, actorId, body);
          sendJson(res, 200, result);
          return true;
        }

        if (method === 'DELETE') {
          const result = service.delete(tenantId, id, actorId);
          sendJson(res, 200, result);
          return true;
        }
      }

      sendJson(res, 405, {
        error: 'METHOD_NOT_ALLOWED',
        path: pathname,
        method,
      });
      return true;
    } catch (err) {
      const statusCode = err?.statusCode || 500;
      sendJson(res, statusCode, {
        error: err?.code || 'INTERNAL_ERROR',
        message: err?.message || 'Unexpected error',
      });
      return true;
    }
  }

  return handleF45;
}
