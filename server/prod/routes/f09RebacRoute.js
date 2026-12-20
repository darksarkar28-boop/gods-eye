export const F09_BASE_PATH =
  '/api/v2/gods_eye/r22-authzed-rebac-tenant-isolation';

/**
 * Dedicated HTTP route handler for R32-F09 (R22 Authzed ReBAC & Tenant Isolation).
 * Supports CRUD, /tuples (POST/DELETE/GET persisted SQLite ReBAC tuples),
 * /check (live transitive ReBAC permission evaluation with IDOR fail-closed),
 * /outbox (GET) & /outbox/replay (POST transactional outbox replay), and /telemetry.
 */
export function createF09RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF09(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F09_BASE_PATH &&
      !pathname.startsWith(`${F09_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F09_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, await service.getTelemetry({ tenantId }));
      return true;
    }

    if (rest === '/tuples') {
      if (method === 'GET') {
        sendJson(
          res,
          200,
          await service.listTuples({
            tenantId,
            resourceType: parsedUrl.searchParams.get('resourceType') || null,
            resourceId: parsedUrl.searchParams.get('resourceId') || null,
          }),
        );
        return true;
      }
      if (method === 'POST') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          201,
          await service.writeTuple({ tenantId, actorId, input: body }),
        );
        return true;
      }
      if (method === 'DELETE') {
        const body = await readJsonBody(req);
        sendJson(
          res,
          200,
          await service.deleteTuple({ tenantId, actorId, input: body }),
        );
        return true;
      }
    }

    if (method === 'POST' && rest === '/check') {
      const body = await readJsonBody(req);
      const result = await service.checkPermission({
        tenantId,
        resourceType: body?.resourceType,
        resourceId: body?.resourceId,
        permission: body?.permission || body?.relation,
        subjectType: body?.subjectType || 'user',
        subjectId: body?.subjectId,
      });
      sendJson(res, result.crossTenantViolation ? 403 : 200, result);
      return true;
    }

    if (method === 'GET' && rest === '/outbox') {
      sendJson(
        res,
        200,
        await service.listOutbox({
          tenantId,
          status: parsedUrl.searchParams.get('status') || null,
        }),
      );
      return true;
    }

    if (method === 'POST' && rest === '/outbox/replay') {
      const body = await readJsonBody(req);
      sendJson(
        res,
        200,
        await service.replayOutbox({
          tenantId,
          actorId,
          limit: Number(body?.limit || 50),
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
            message: `R32-F09 entity not found: ${id}`,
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
