export const F23_BASE_PATH =
  '/api/v2/gods_eye/r37-embedded-analytics-executive-dashboards';

/**
 * Dedicated HTTP route handler for R32-F23 (R37 Embedded Analytics & Executive Dashboards).
 * Supports CRUD on report schedules, /embed/mint (RS256 JWT), /embed/verify,
 * /embed/revoke, /widgets/render (<250ms P95 SLA), and /telemetry.
 */
export function createF23RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF23(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F23_BASE_PATH &&
      !pathname.startsWith(`${F23_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F23_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/embed/mint') {
      const body = await readJsonBody(req);
      const result = service.mintEmbedJwt({
        tenantId,
        actorId,
        dashboardId: body?.dashboardId,
        scopes: Array.isArray(body?.scopes) ? body.scopes : ['bi:read'],
        ttlSec: body?.ttlSec ?? 300,
      });
      sendJson(res, 201, result);
      return true;
    }

    if (method === 'POST' && rest === '/embed/verify') {
      const body = await readJsonBody(req);
      const result = service.verifyEmbedJwt({
        tenantId,
        token: body?.token,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && rest === '/embed/revoke') {
      const body = await readJsonBody(req);
      const result = service.revokeEmbedToken({
        tenantId,
        jti: body?.jti,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && rest === '/widgets/render') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.renderWidget({
        tenantId,
        actorId,
        dashboardId: body?.dashboardId,
        widgetType: body?.widgetType || 'kpi',
        metrics: Array.isArray(body?.metrics) ? body.metrics : [],
        simulateFailure,
      });
      sendJson(res, 200, result);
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
            message: `R32-F23 report schedule not found: ${id}`,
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
            message: `R32-F23 report schedule not found: ${id}`,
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
