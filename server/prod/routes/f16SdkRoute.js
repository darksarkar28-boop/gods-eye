export const F16_BASE_PATH =
  '/api/v2/gods_eye/frozen-v1-0-openapi-grpc-typed-client-sdks';

/**
 * Dedicated HTTP route handler for R32-F16 (Frozen v1.0 OpenAPI/gRPC + Typed Client SDKs).
 * Supports CRUD on API key grants, /sdk/generate, /artifacts, /artifacts/:id,
 * /grants/verify, and /telemetry.
 */
export function createF16RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF16(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F16_BASE_PATH &&
      !pathname.startsWith(`${F16_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F16_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/sdk/generate') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.generateSdkBundle({
        tenantId,
        actorId,
        specVersion: body?.specVersion || '1.0.0',
        language: body?.language || 'typescript',
        endpoints: Array.isArray(body?.endpoints) ? body.endpoints : [],
        simulateFailure,
      });
      sendJson(res, result.degradedFallback ? 200 : 201, result);
      return true;
    }

    if (method === 'GET' && rest === '/artifacts') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listArtifacts(tenantId, { limit }),
      });
      return true;
    }

    const artifactMatch = rest.match(/^\/artifacts\/([^/]+)$/);
    if (method === 'GET' && artifactMatch) {
      const id = decodeURIComponent(artifactMatch[1]);
      const found = service.getArtifactById(tenantId, id);
      if (!found) {
        sendJson(res, 404, {
          error: 'NOT_FOUND',
          message: `SDK artifact not found: ${id}`,
        });
        return true;
      }
      sendJson(res, 200, found);
      return true;
    }

    if (method === 'POST' && rest === '/grants/verify') {
      const body = await readJsonBody(req);
      const verified = service.verifyGrantToken(body?.grantToken, tenantId);
      sendJson(res, 200, verified);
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
            message: `R32-F16 API key grant not found: ${id}`,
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
            message: `R32-F16 API key grant not found: ${id}`,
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
