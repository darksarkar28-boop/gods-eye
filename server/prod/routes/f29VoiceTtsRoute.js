export const F29_BASE_PATH =
  '/api/v2/gods_eye/r02-multilingual-tts-r10-voice-command-mode';

/**
 * Dedicated HTTP route handler for R32-F29 (R02 Multilingual TTS & R10 Voice Command Mode).
 * Supports CRUD on audio sessions, /tts/synthesize (POST), /voice/command (POST),
 * /:id/stream (GET SSE text/event-stream), and /telemetry (GET).
 */
export function createF29RouteHandler({
  service,
  sendJson,
  sendSse,
  readJsonBody,
}) {
  return async function handleF29(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F29_BASE_PATH &&
      !pathname.startsWith(`${F29_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F29_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, service.getTelemetry(tenantId));
      return true;
    }

    if (method === 'POST' && rest === '/tts/synthesize') {
      const body = await readJsonBody(req);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1' ||
        Boolean(body?.simulateFailure);
      const result = await service.synthesizeTts(tenantId, actorId, {
        ...(body || {}),
        simulateFailure,
      });
      sendJson(res, 201, result);
      return true;
    }

    if (method === 'POST' && rest === '/voice/command') {
      const body = await readJsonBody(req);
      const result = await service.processVoiceCommand(
        tenantId,
        actorId,
        body || {},
      );
      sendJson(res, 201, result);
      return true;
    }

    const streamMatch = rest.match(/^\/([^/]+)\/stream$/);
    if (method === 'GET' && streamMatch) {
      const id = decodeURIComponent(streamMatch[1]);
      const found = service.get(tenantId, id);
      if (!found) {
        sendJson(res, 404, {
          error: 'NOT_FOUND',
          message: `R32-F29 audio session not found: ${id}`,
        });
        return true;
      }
      const events = service.getStreamEvents(tenantId, id);
      sendSse(res, events);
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
            message: `R32-F29 audio session not found: ${id}`,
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
            message: `R32-F29 audio session not found: ${id}`,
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
            message: `R32-F29 audio session not found: ${id}`,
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
