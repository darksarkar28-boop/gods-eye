export const F30_BASE_PATH =
  '/api/v2/gods_eye/r34-neural-ocr-r43-attachment-ingestion';

/**
 * Dedicated HTTP route handler for R32-F30 (R34 Neural OCR & R43 Attachment Ingestion).
 * Supports CRUD on OCR jobs, /extract (POST), /attachments (POST), /:id/pages (GET),
 * /:id/attachments (GET), and /telemetry (GET).
 */
export function createF30RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF30(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F30_BASE_PATH &&
      !pathname.startsWith(`${F30_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F30_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/extract') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.runOcrPipeline(tenantId, actorId, {
        ...(body || {}),
        simulateFailure,
      });
      sendJson(res, 201, result);
      return true;
    }

    if (method === 'POST' && rest === '/attachments') {
      const body = await readJsonBody(req);
      const result = service.ingestAttachment(tenantId, actorId, body || {});
      sendJson(res, 201, result);
      return true;
    }

    const pagesMatch = rest.match(/^\/([^/]+)\/pages$/);
    if (method === 'GET' && pagesMatch) {
      const id = decodeURIComponent(pagesMatch[1]);
      sendJson(res, 200, { items: service.listPages(tenantId, id) });
      return true;
    }

    const attachmentsMatch = rest.match(/^\/([^/]+)\/attachments$/);
    if (method === 'GET' && attachmentsMatch) {
      const id = decodeURIComponent(attachmentsMatch[1]);
      sendJson(res, 200, { items: service.listAttachments(tenantId, id) });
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
            message: `R32-F30 OCR job not found: ${id}`,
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
            message: `R32-F30 OCR job not found: ${id}`,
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
            message: `R32-F30 OCR job not found: ${id}`,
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
