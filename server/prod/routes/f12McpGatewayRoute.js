export const F12_BASE_PATH =
  '/api/v2/gods_eye/typed-mcp-server-tool-schema-contract';

/**
 * Dedicated HTTP route handler for R32-F12 (Typed MCP Server & Tool-Schema Contract).
 * Supports CRUD for invocation records, /tools registry, /capabilities/issue,
 * /invoke (strict JSON-Schema + R22 capability + approval state machine),
 * /approvals, /approvals/:id/decide, and /telemetry.
 */
export function createF12RouteHandler({
  service,
  invocationsRepo,
  sendJson,
  readJsonBody,
}) {
  return async function handleF12(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F12_BASE_PATH &&
      !pathname.startsWith(`${F12_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F12_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, {
        featureId: 'R32-F12',
        contract: service.contract,
        circuit: service.getCircuitBreakerSnapshot(),
        toolsCount: service.listTools(tenantId).length,
        approvalsCount: service.listApprovals(tenantId).length,
      });
      return true;
    }

    if (method === 'POST' && rest === '/tools') {
      const body = await readJsonBody(req);
      const tool = service.registerTool({
        tenantId,
        actorId,
        toolName: body?.toolName,
        toolVersion: body?.toolVersion,
        schema: body?.schema,
        requiredCapability: body?.requiredCapability,
        requiresApproval: Boolean(body?.requiresApproval),
      });
      sendJson(res, 201, tool);
      return true;
    }

    if (method === 'GET' && rest === '/tools') {
      sendJson(res, 200, { items: service.listTools(tenantId) });
      return true;
    }

    if (method === 'POST' && rest === '/capabilities/issue') {
      const body = await readJsonBody(req);
      const issued = service.issueCapabilityToken({
        tenantId,
        actorId,
        capabilities: Array.isArray(body?.capabilities)
          ? body.capabilities
          : [],
        ttlSeconds: Number(body?.ttlSeconds || 300),
      });
      sendJson(
        res,
        201,
        typeof issued === 'string' ? { token: issued } : issued,
      );
      return true;
    }

    if (method === 'POST' && rest === '/invoke') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey ||
        null;
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.invokeTool({
        tenantId,
        actorId,
        toolName: body?.toolName,
        params: body?.params || {},
        capabilityToken:
          body?.capabilityToken || req.headers?.['x-capability-token'] || '',
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
        simulateFailure,
      });
      sendJson(res, result.status === 'pending_approval' ? 202 : 200, result);
      return true;
    }

    if (method === 'GET' && rest === '/approvals') {
      const status = parsedUrl.searchParams.get('status') || null;
      sendJson(res, 200, {
        items: service.listApprovals(tenantId, { status }),
      });
      return true;
    }

    const decideMatch = rest.match(/^\/approvals\/([^/]+)\/decide$/);
    if (method === 'POST' && decideMatch) {
      const approvalId = decodeURIComponent(decideMatch[1]);
      const body = await readJsonBody(req);
      const result = service.decideApproval({
        tenantId,
        actorId,
        approvalId,
        decision: body?.decision,
        reason: body?.reason || '',
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && rest === '') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const listed = invocationsRepo.list({ tenantId, limit, offset });
      sendJson(res, 200, { items: listed.items, total: listed.total });
      return true;
    }

    if (method === 'POST' && rest === '') {
      const body = await readJsonBody(req);
      const title = String(body?.title || '').trim();
      if (!title) {
        sendJson(res, 400, {
          error: 'VALIDATION_ERROR',
          message: 'title is required',
        });
        return true;
      }
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey ||
        null;
      if (idempotencyKey) {
        const cached = invocationsRepo.getIdempotent({
          tenantId,
          idempotencyKey: String(idempotencyKey),
        });
        if (cached) {
          sendJson(res, 200, { ...cached, idempotentHit: true });
          return true;
        }
      }
      const created = invocationsRepo.create({
        tenantId,
        actorId,
        title,
        status: body?.status || 'active',
        payload: body?.payload || { contract: service.contract },
      });
      const response = { record: created.record, idempotentHit: false };
      if (idempotencyKey) {
        invocationsRepo.saveIdempotent({
          tenantId,
          idempotencyKey: String(idempotencyKey),
          response,
        });
      }
      sendJson(res, 201, response);
      return true;
    }

    const idMatch = rest.match(/^\/([^/]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (method === 'GET') {
        const found = invocationsRepo.getById({ tenantId, id });
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F12 invocation not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, found);
        return true;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = invocationsRepo.update({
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
            message: `R32-F12 invocation not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, updated.record || updated);
        return true;
      }
      if (method === 'DELETE') {
        const removed = invocationsRepo.delete({ tenantId, id, actorId });
        if (!removed || !removed.deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F12 invocation not found: ${id}`,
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
