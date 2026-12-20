export const F18_BASE_PATH =
  '/api/v2/gods_eye/r08-zero-knowledge-e2ee-sensitive-vault-mode';

/**
 * Dedicated HTTP route handler for R32-F18 (R08 Zero-Knowledge E2EE Sensitive Vault Mode).
 * Supports CRUD on security audit ledger entries, /vault/seal, /vault/unseal, /vault,
 * /zanzibar/tuples, /zanzibar/check, and /telemetry.
 */
export function createF18RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF18(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F18_BASE_PATH &&
      !pathname.startsWith(`${F18_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F18_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getStatus());
      return true;
    }

    if (method === 'POST' && rest === '/vault/seal') {
      const body = await readJsonBody(req);
      const sealed = service.sealSecret({
        tenantId,
        actorId,
        vaultKey: body?.vaultKey,
        plaintext: body?.plaintext,
        clientPassphrase: body?.clientPassphrase,
        zanzibarResource: body?.zanzibarResource || '',
      });
      sendJson(res, 201, sealed);
      return true;
    }

    if (method === 'POST' && rest === '/vault/unseal') {
      const body = await readJsonBody(req);
      const unsealed = await service.unsealSecret({
        tenantId,
        actorId,
        vaultKey: body?.vaultKey,
        clientPassphrase: body?.clientPassphrase,
      });
      sendJson(res, 200, unsealed);
      return true;
    }

    if (method === 'GET' && rest === '/vault') {
      sendJson(res, 200, {
        items: service.listVaultSecrets(tenantId),
      });
      return true;
    }

    if (method === 'POST' && rest === '/zanzibar/tuples') {
      const body = await readJsonBody(req);
      const result = service.writeZanzibarTuple({
        tenantId,
        actorId,
        resource: body?.resource,
        relation: body?.relation,
        subject: body?.subject,
      });
      sendJson(res, 201, result);
      return true;
    }

    if (method === 'GET' && rest === '/zanzibar/tuples') {
      sendJson(res, 200, {
        items: service.listZanzibarTuples(tenantId),
      });
      return true;
    }

    if (method === 'POST' && rest === '/zanzibar/check') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const decision = await service.checkZanzibarPermission({
        tenantId,
        actorId,
        resource: body?.resource,
        relation: body?.relation,
        subject: body?.subject,
        targetTenantId: body?.targetTenantId || null,
        simulateFailure,
      });
      sendJson(res, 200, decision);
      return true;
    }

    if (method === 'GET' && rest === '') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const listed = service.listEntries({ tenantId, limit, offset });
      sendJson(res, 200, {
        items: Array.isArray(listed) ? listed : listed.items || [],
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
      const result = service.createEntry({
        tenantId,
        actorId,
        title: body?.title,
        status: body?.status,
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
        payload: body?.payload || body,
      });
      sendJson(res, result.idempotentReplay ? 200 : 201, result);
      return true;
    }

    const idMatch = rest.match(/^\/([^/]+)$/);
    if (idMatch) {
      const id = decodeURIComponent(idMatch[1]);
      if (method === 'GET') {
        const found = service.getEntry({ tenantId, id });
        sendJson(res, 200, found);
        return true;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = service.updateEntry({
          tenantId,
          actorId,
          id,
          expectedVersion: body?.expectedVersion,
          title: body?.title,
          status: body?.status,
          payload: body?.payload,
        });
        sendJson(res, 200, updated.record || updated);
        return true;
      }
      if (method === 'DELETE') {
        const deleted = service.deleteEntry({ tenantId, id, actorId });
        if (!deleted?.deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F18 vault ledger entry not found: ${id}`,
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
