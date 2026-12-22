export const F15_BASE_PATH =
  '/api/v2/gods_eye/automated-contract-load-regression-ci-suite';

/**
 * Dedicated HTTP route handler for R32-F15 (Automated Contract, Load & Regression CI Suite).
 * Supports CRUD on quality snapshots, /execute (full drift + IDOR fuzz + load SLA run),
 * /runs, /drift, /idor-fuzz, and /telemetry.
 */
export function createF15RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF15(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F15_BASE_PATH &&
      !pathname.startsWith(`${F15_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F15_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, {
        featureId: 'R32-F15',
        contract: service.contract,
        circuit: service.getCircuitBreakerSnapshot(),
        runsCount: service.listRuns(tenantId, { limit: 100 }).length,
      });
      return true;
    }

    if (method === 'POST' && rest === '/execute') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = await service.executeQualityRun({
        tenantId,
        actorId,
        snapshotId: body?.snapshotId || 'default-snapshot',
        runType: body?.runType || 'full',
        baselineSchema: body?.baselineSchema,
        candidateSchema: body?.candidateSchema,
        idorMatrix: body?.idorMatrix,
        latenciesMs: body?.latenciesMs,
        ciRuntimeMinutes: body?.ciRuntimeMinutes,
        simulateFailure,
      });
      sendJson(res, result?.degradedFallback ? 200 : 201, result);
      return true;
    }

    if (method === 'GET' && rest === '/runs') {
      const snapshotId = parsedUrl.searchParams.get('snapshotId') || undefined;
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const listed = service.listRuns(tenantId, { snapshotId, limit });
      sendJson(res, 200, Array.isArray(listed) ? { items: listed } : listed);
      return true;
    }

    if (method === 'POST' && rest === '/drift') {
      const body = await readJsonBody(req);
      const result = service.detectSchemaDrift(
        body?.baselineSchema || {},
        body?.candidateSchema || {},
      );
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && rest === '/idor-fuzz') {
      const body = await readJsonBody(req);
      const result = await service.runIdorFuzzMatrix({
        tenantIds: body?.tenantIds || [tenantId, 'tenant-other'],
        resourceOwners: body?.resourceOwners || [
          { resourceId: 'res-1', ownerTenant: tenantId },
        ],
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && rest === '') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const listed = service.list(tenantId, { limit, offset });
      const items = Array.isArray(listed) ? listed : listed?.items || [];
      sendJson(res, 200, { items });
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
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
        payload: body?.payload || {},
      });
      sendJson(res, result?.idempotentHit ? 200 : 201, result);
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
            message: `R32-F15 quality snapshot not found: ${id}`,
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
        if (updated?.conflict) {
          sendJson(res, 409, {
            error: 'VERSION_CONFLICT',
            message: 'Optimistic lock version mismatch',
          });
          return true;
        }
        if (!updated || updated.notFound) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F15 quality snapshot not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, updated.record || updated);
        return true;
      }
      if (method === 'DELETE') {
        const removed = service.remove(tenantId, id, actorId);
        if (!removed || removed.deleted === false) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F15 quality snapshot not found: ${id}`,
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
