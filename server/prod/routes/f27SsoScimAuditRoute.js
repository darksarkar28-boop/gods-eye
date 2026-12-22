export const F27_BASE_PATH =
  '/api/v2/gods_eye/sso-saml-oidc-scim-immutable-audit-log';

/**
 * Dedicated HTTP route handler for R32-F27 (SSO SAML/OIDC, SCIM & Immutable Audit Log).
 * Supports CRUD on SCIM sync records, /sso/providers (POST), /sso/verify (POST),
 * /scim/sync (POST), /rebac/tuples (GET), /audit (POST), /audit/verify (GET), and /telemetry (GET).
 */
export function createF27RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF27(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F27_BASE_PATH &&
      !pathname.startsWith(`${F27_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F27_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/sso/providers') {
      const body = await readJsonBody(req);
      const provider = service.registerSsoProvider(
        tenantId,
        actorId,
        body || {},
      );
      sendJson(res, 201, provider);
      return true;
    }

    if (method === 'POST' && rest === '/sso/verify') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const verified = service.verifySsoAssertion(tenantId, {
        ...(body || {}),
        simulateFailure,
      });
      sendJson(res, 200, verified);
      return true;
    }

    if (method === 'POST' && rest === '/scim/sync') {
      const body = await readJsonBody(req);
      const synced = service.syncScimGroup(tenantId, actorId, body || {});
      sendJson(res, 201, synced);
      return true;
    }

    if (method === 'GET' && rest === '/rebac/tuples') {
      const memberId = parsedUrl.searchParams.get('memberId') || undefined;
      const groupId = parsedUrl.searchParams.get('groupId') || undefined;
      sendJson(res, 200, {
        items: service.listRebacTuples(tenantId, { memberId, groupId }),
      });
      return true;
    }

    if (method === 'POST' && rest === '/audit') {
      const body = await readJsonBody(req);
      const entry = service.appendAuditEntry(tenantId, {
        ...(body || {}),
        actorId: body?.actorId || actorId,
      });
      sendJson(res, 201, entry);
      return true;
    }

    if (method === 'GET' && rest === '/audit/verify') {
      sendJson(res, 200, service.verifyAuditChain(tenantId));
      return true;
    }

    if (method === 'GET' && (rest === '' || rest === '/')) {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const status = parsedUrl.searchParams.get('status') || undefined;
      sendJson(res, 200, {
        items: service.list(tenantId, { limit, status }),
      });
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
            message: `R32-F27 SCIM sync record not found: ${id}`,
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
            message: `R32-F27 SCIM sync record not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, updated);
        return true;
      }

      if (method === 'DELETE') {
        const deleted = service.remove(tenantId, id);
        if (!deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F27 SCIM sync record not found: ${id}`,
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
