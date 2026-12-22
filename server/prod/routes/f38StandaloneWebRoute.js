export const F38_BASE_PATH = '/api/v2/gods_eye/standalone-web-application';
export const F38_BOOTSTRAP_ALIAS_PATH = '/api/v2/session/bootstrap';

function sendRouteError(sendJson, res, err) {
  const statusCode = Number(err?.statusCode) || 500;
  sendJson(res, statusCode, {
    error:
      err?.code || (statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR'),
    message: err?.message || 'Unexpected error handling R32-F38 request',
  });
}

/**
 * Dedicated HTTP route handler for R32-F38 (Standalone Web Application).
 * Supports bootstrap alias (/api/v2/session/bootstrap), canonical /bootstrap,
 * /telemetry, /onboarding, /:id/onboarding, and full session CRUD.
 */
export function createF38RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF38(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    const isBootstrapAlias = pathname === F38_BOOTSTRAP_ALIAS_PATH;
    const isCanonical =
      pathname === F38_BASE_PATH || pathname.startsWith(`${F38_BASE_PATH}/`);

    if (!isBootstrapAlias && !isCanonical) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = isBootstrapAlias
      ? '/bootstrap'
      : pathname.slice(F38_BASE_PATH.length);

    try {
      if (method === 'GET' && rest === '/bootstrap') {
        const sessionId = parsedUrl.searchParams.get('sessionId') || undefined;
        const simulateFailure =
          parsedUrl.searchParams.get('simulateFailure') === '1' ||
          parsedUrl.searchParams.get('simulateFailure') === 'true';
        const result = await service.bootstrapSession(tenantId, actorId, {
          sessionId,
          simulateFailure,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (method === 'GET' && rest === '/telemetry') {
        sendJson(res, 200, service.getTelemetry(tenantId));
        return true;
      }

      if (method === 'POST' && rest === '/onboarding') {
        const body = await readJsonBody(req);
        const result = service.updateOnboardingStep(
          tenantId,
          actorId,
          body || {},
        );
        sendJson(res, 200, result);
        return true;
      }

      const onboardingMatch = rest.match(/^\/([^/]+)\/onboarding$/);
      if (method === 'GET' && onboardingMatch) {
        const id = decodeURIComponent(onboardingMatch[1]);
        const result = service.listOnboardingSteps(tenantId, id);
        sendJson(res, 200, result);
        return true;
      }

      if (method === 'GET' && (rest === '' || rest === '/')) {
        const limit = Number(parsedUrl.searchParams.get('limit') || 50);
        const offset = Number(parsedUrl.searchParams.get('offset') || 0);
        const status = parsedUrl.searchParams.get('status') || null;
        sendJson(res, 200, service.list(tenantId, { limit, offset, status }));
        return true;
      }

      if (method === 'POST' && (rest === '' || rest === '/')) {
        const body = await readJsonBody(req);
        const idempotencyKey =
          req.headers?.['idempotency-key'] ||
          req.headers?.['Idempotency-Key'] ||
          body?.idempotencyKey;
        const created = service.create(tenantId, actorId, body || {}, {
          idempotencyKey,
        });
        sendJson(res, 201, created);
        return true;
      }

      const idMatch = rest.match(/^\/([^/]+)$/);
      if (idMatch) {
        const id = decodeURIComponent(idMatch[1]);
        if (method === 'GET') {
          const found = service.get(tenantId, id);
          if (!found) {
            sendJson(res, 404, {
              error: 'NOT_FOUND',
              message: `R32-F38 workspace session not found: ${id}`,
            });
            return true;
          }
          sendJson(res, 200, found);
          return true;
        }
        if (method === 'PATCH' || method === 'PUT') {
          const body = await readJsonBody(req);
          const expectedVersion =
            body?.expectedVersion !== undefined
              ? Number(body.expectedVersion)
              : undefined;
          const updated = service.update(tenantId, actorId, id, body || {}, {
            expectedVersion,
          });
          if (!updated) {
            sendJson(res, 404, {
              error: 'NOT_FOUND',
              message: `R32-F38 workspace session not found: ${id}`,
            });
            return true;
          }
          sendJson(res, 200, updated);
          return true;
        }
        if (method === 'DELETE') {
          const deleted = service.remove(tenantId, id, actorId);
          if (!deleted) {
            sendJson(res, 404, {
              error: 'NOT_FOUND',
              message: `R32-F38 workspace session not found: ${id}`,
            });
            return true;
          }
          sendJson(res, 200, deleted);
          return true;
        }
      }

      return false;
    } catch (err) {
      sendRouteError(sendJson, res, err);
      return true;
    }
  };
}
