export const F13_BASE_PATH =
  '/api/v2/gods_eye/r03-cloudevents-durable-workflow-bridge';

/**
 * Dedicated HTTP route handler for R32-F13 (R03 CloudEvents & Durable Workflow Bridge).
 * Supports CRUD on bridges, /enqueue (Kahn DAG validation + signed CloudEvents 1.0),
 * /poll (durable transactional outbox drain), /runs, /verify, /:id/stream SSE, and /telemetry.
 */
export function createF13RouteHandler({
  service,
  sendJson,
  sendSse,
  readJsonBody,
}) {
  return async function handleF13(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F13_BASE_PATH &&
      !pathname.startsWith(`${F13_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F13_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, {
        featureId: 'R32-F13',
        contract: service.contract,
        circuit: service.getCircuitState(),
        runsCount: service.listRuns(tenantId, { limit: 100 }).length,
      });
      return true;
    }

    if (method === 'POST' && rest === '/enqueue') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey ||
        null;
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.enqueueWorkflowEvent({
        tenantId,
        actorId,
        bridgeId: body?.bridgeId || 'default-bridge',
        workflowName: body?.workflowName,
        dag: body?.dag,
        eventType: body?.eventType,
        data: body?.data || {},
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : undefined,
        simulateFailure,
      });
      sendJson(
        res,
        result.idempotentHit || result.degradedFallback ? 200 : 201,
        result,
      );
      return true;
    }

    if (method === 'POST' && rest === '/poll') {
      const body = await readJsonBody(req);
      const result = service.pollOutbox({
        tenantId,
        limit: Number(body?.limit || 20),
        failIds: Array.isArray(body?.failIds) ? body.failIds : [],
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && rest === '/runs') {
      const status = parsedUrl.searchParams.get('status') || undefined;
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listRuns(tenantId, { status, limit }),
      });
      return true;
    }

    if (method === 'POST' && rest === '/verify') {
      const body = await readJsonBody(req);
      const valid = service.verifyEvent(body?.envelope, body?.signatureHex);
      sendJson(res, 200, { valid });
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
        dag: body?.dag,
        payload: body?.payload || {},
      });
      sendJson(res, result?.idempotentHit ? 200 : 201, result);
      return true;
    }

    const streamMatch = rest.match(/^\/([^/]+)\/stream$/);
    if (method === 'GET' && streamMatch) {
      const id = decodeURIComponent(streamMatch[1]);
      const bridge = service.getById(tenantId, id);
      if (!bridge) {
        sendJson(res, 404, {
          error: 'NOT_FOUND',
          message: `R32-F13 bridge not found: ${id}`,
        });
        return true;
      }
      const runs = service.listRuns(tenantId, { limit: 10 });
      sendSse(res, [
        {
          event: 'bridge_status',
          data: { id: bridge.id, status: bridge.status },
        },
        { event: 'outbox_runs', data: { count: runs.length } },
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
            message: `R32-F13 bridge not found: ${id}`,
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
          dag: body?.dag,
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
            message: `R32-F13 bridge not found: ${id}`,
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
            message: `R32-F13 bridge not found: ${id}`,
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
