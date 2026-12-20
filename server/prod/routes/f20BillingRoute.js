export const F20_BASE_PATH =
  '/api/v2/gods_eye/stripe-usage-metering-self-serve-billing';

/**
 * Dedicated HTTP route handler for R32-F20 (Stripe/Usage Metering & Self-Serve Billing).
 * Supports CRUD on billing entitlements, /meters, /usage, /entitlements/check,
 * /invoices (POST/GET), /webhooks/stripe (HMAC-SHA256 verification), and /telemetry.
 */
export function createF20RouteHandler({
  service,
  webhookSecret,
  sendJson,
  readJsonBody,
}) {
  return async function handleF20(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F20_BASE_PATH &&
      !pathname.startsWith(`${F20_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F20_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, {
        featureId: 'R32-F20',
        contract: service.contract,
        invoicesCount: service.listInvoices(tenantId, { limit: 100 }).length,
      });
      return true;
    }

    if (method === 'POST' && rest === '/meters') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey;
      const result = service.recordMeterEvent({
        tenantId,
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : '',
        meterName: body?.meterName,
        quantity: body?.quantity,
        unitPriceUsd: body?.unitPriceUsd,
        windowBucket:
          body?.windowBucket || new Date().toISOString().slice(0, 7),
      });
      sendJson(res, result.idempotentHit ? 200 : 201, result);
      return true;
    }

    if (method === 'GET' && rest === '/usage') {
      const windowBucket =
        parsedUrl.searchParams.get('windowBucket') ||
        new Date().toISOString().slice(0, 7);
      const summary = service.aggregateUsageWindow({
        tenantId,
        windowBucket,
      });
      sendJson(res, 200, summary);
      return true;
    }

    if (method === 'POST' && rest === '/entitlements/check') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = await service.checkEntitlement({
        tenantId,
        meterName: body?.meterName,
        requestedUnits: body?.requestedUnits ?? 1,
        windowBucket: body?.windowBucket || null,
        simulateFailure,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && rest === '/invoices') {
      const body = await readJsonBody(req);
      const invoice = service.generateInvoice({
        tenantId,
        periodStart: body?.periodStart,
        periodEnd: body?.periodEnd,
        windowBucket:
          body?.windowBucket || new Date().toISOString().slice(0, 7),
        stripeEventSig: body?.stripeEventSig || null,
        status: body?.status || 'draft',
      });
      sendJson(res, 201, invoice);
      return true;
    }

    if (method === 'GET' && rest === '/invoices') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listInvoices(tenantId, { limit }),
      });
      return true;
    }

    if (method === 'POST' && rest === '/webhooks/stripe') {
      const body = await readJsonBody(req);
      const rawPayload =
        typeof body?.rawPayload === 'string'
          ? body.rawPayload
          : JSON.stringify(body?.payload ?? body ?? {});
      const signatureHeader =
        req.headers?.['stripe-signature'] || body?.signatureHeader || '';
      const verification = service.verifyStripeWebhookSignature(
        rawPayload,
        String(signatureHeader),
        webhookSecret,
      );
      if (!verification.valid) {
        sendJson(res, 401, {
          error: 'INVALID_STRIPE_SIGNATURE',
          reason: verification.reason,
        });
        return true;
      }
      sendJson(res, 200, {
        verified: true,
        timestamp: verification.timestamp,
      });
      return true;
    }

    if (method === 'GET' && rest === '') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const listed = service.listEntitlements({ tenantId, limit, offset });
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
      const result = service.createEntitlement({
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
        const found = service.getEntitlement({ tenantId, id });
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F20 billing entitlement not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, found);
        return true;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = service.updateEntitlement({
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
        const deleted = service.deleteEntitlement({ tenantId, id, actorId });
        if (!deleted?.deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F20 billing entitlement not found: ${id}`,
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
