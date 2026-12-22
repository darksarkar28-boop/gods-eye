export const F19_BASE_PATH =
  '/api/v2/gods_eye/zero-friction-importer-interactive-templates';

/**
 * Dedicated HTTP route handler for R32-F19 (Zero-Friction Importer & Interactive Templates).
 * Supports CRUD on onboarding progress records, /templates, /imports (POST/GET/:id),
 * /:id/advance state machine transitions, and /telemetry.
 */
export function createF19RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF19(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F19_BASE_PATH &&
      !pathname.startsWith(`${F19_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F19_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'GET' && rest === '/templates') {
      sendJson(res, 200, {
        items: service.listTemplates(),
      });
      return true;
    }

    if (method === 'POST' && rest === '/imports') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.importDataset({
        tenantId,
        actorId,
        sourceFormat: body?.sourceFormat,
        rawContent: body?.rawContent,
        templateId: body?.templateId || null,
        simulateFailure,
      });
      sendJson(res, result.degradedFallback ? 200 : 201, result);
      return true;
    }

    if (method === 'GET' && rest === '/imports') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listImports(tenantId, { limit }),
      });
      return true;
    }

    const importMatch = rest.match(/^\/imports\/([^/]+)$/);
    if (method === 'GET' && importMatch) {
      const id = decodeURIComponent(importMatch[1]);
      const found = service.getImportById(tenantId, id);
      if (!found) {
        sendJson(res, 404, {
          error: 'NOT_FOUND',
          message: `Imported dataset not found: ${id}`,
        });
        return true;
      }
      sendJson(res, 200, found);
      return true;
    }

    const advanceMatch = rest.match(/^\/([^/]+)\/advance$/);
    if (method === 'POST' && advanceMatch) {
      const id = decodeURIComponent(advanceMatch[1]);
      const body = await readJsonBody(req);
      const result = service.advanceOnboardingStep({
        tenantId,
        actorId,
        id,
        nextStep: body?.nextStep,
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
            message: `R32-F19 onboarding record not found: ${id}`,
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
            message: `R32-F19 onboarding record not found: ${id}`,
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
