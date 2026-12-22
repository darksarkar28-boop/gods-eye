export const F14_BASE_PATH =
  '/api/v2/gods_eye/r24-hybrid-lexical-vector-search-adapter';

/**
 * Dedicated HTTP route handler for R32-F14 (R24 Hybrid Lexical-Vector Search Adapter).
 * Supports CRUD for sync checkpoints, /documents indexing/listing/deletion,
 * /search (BM25 + int8 quantized ANN Reciprocal Rank Fusion with R22 bitmask), and /telemetry.
 */
export function createF14RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF14(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F14_BASE_PATH &&
      !pathname.startsWith(`${F14_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F14_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, {
        featureId: 'R32-F14',
        contract: service.contract,
        health: service.getHealth(),
      });
      return true;
    }

    if (method === 'POST' && rest === '/documents') {
      const body = await readJsonBody(req);
      const doc = service.indexDocument({
        tenantId,
        docKey: body?.docKey,
        title: body?.title,
        body: body?.body,
        tags: body?.tags,
        vector: body?.vector,
        r22Bitmask: body?.r22Bitmask,
      });
      sendJson(res, 201, doc);
      return true;
    }

    if (method === 'GET' && rest === '/documents') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listDocuments(tenantId, { limit }),
      });
      return true;
    }

    const docMatch = rest.match(/^\/documents\/([^/]+)$/);
    if (method === 'DELETE' && docMatch) {
      const docKey = decodeURIComponent(docMatch[1]);
      const deleted = service.deleteDocument(tenantId, docKey);
      if (!deleted) {
        sendJson(res, 404, {
          error: 'NOT_FOUND',
          message: `Search document not found: ${docKey}`,
        });
        return true;
      }
      sendJson(res, 200, { deleted: true, docKey });
      return true;
    }

    if (method === 'POST' && rest === '/search') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = service.hybridSearch({
        tenantId,
        query: body?.query || '',
        vector: body?.vector,
        r22Mask: body?.r22Mask ?? 7,
        limit: Number(body?.limit || 10),
        simulateFailure,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && rest === '') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const listed = service.listCheckpoints(tenantId, { limit, offset });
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
      const result = service.createCheckpoint({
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
        const found = service.getCheckpointById(tenantId, id);
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F14 checkpoint not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, found);
        return true;
      }
      if (method === 'PATCH' || method === 'PUT') {
        const body = await readJsonBody(req);
        const updated = service.updateCheckpoint({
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
            message: `R32-F14 checkpoint not found: ${id}`,
          });
          return true;
        }
        sendJson(res, 200, updated.record || updated);
        return true;
      }
      if (method === 'DELETE') {
        const removed = service.removeCheckpoint(tenantId, id, actorId);
        if (!removed || removed.deleted === false) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F14 checkpoint not found: ${id}`,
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
