export const F17_BASE_PATH =
  '/api/v2/gods_eye/postgres-object-store-partitioning-backup';

/**
 * Dedicated HTTP route handler for R32-F17 (Postgres/Object-Store Partitioning & Backup).
 * Supports CRUD on storage partition catalogs, /partitions/ingest, /partitions/query,
 * /backups, /backups/:id/verify, and /telemetry.
 */
export function createF17RouteHandler({ service, sendJson, readJsonBody }) {
  return async function handleF17(
    req,
    res,
    { pathname, parsedUrl, method, principal },
  ) {
    if (
      pathname !== F17_BASE_PATH &&
      !pathname.startsWith(`${F17_BASE_PATH}/`)
    ) {
      return false;
    }

    const { tenantId, actorId } = principal;
    const rest = pathname.slice(F17_BASE_PATH.length);

    if (method === 'GET' && rest === '/telemetry') {
      sendJson(res, 200, {
        featureId: 'R32-F17',
        contract: service.contract,
        circuit: service.getCircuitState(),
        backupsCount: service.listBackups(tenantId, { limit: 100 }).length,
      });
      return true;
    }

    if (method === 'POST' && rest === '/partitions/ingest') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey ||
        null;
      const result = service.ingestPartitionedRow({
        tenantId,
        actorId,
        timestampIso: body?.timestampIso || new Date().toISOString(),
        payload: body?.payload || {},
        shardCount: body?.shardCount,
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
      });
      sendJson(res, result.idempotentReplay ? 200 : 201, result);
      return true;
    }

    if (method === 'GET' && rest === '/partitions/query') {
      const timeBucket =
        parsedUrl.searchParams.get('timeBucket') ||
        new Date().toISOString().slice(0, 10);
      const shardCount = parsedUrl.searchParams.get('shardCount')
        ? Number(parsedUrl.searchParams.get('shardCount'))
        : undefined;
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const simulateFailure =
        parsedUrl.searchParams.get('simulateFailure') === '1';
      const result = await service.queryPartitionedRows({
        tenantId,
        actorId,
        timeBucket,
        shardCount,
        limit,
        simulateFailure,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'POST' && rest === '/backups') {
      const body = await readJsonBody(req);
      const idempotencyKey =
        req.headers?.['idempotency-key'] ||
        req.headers?.['Idempotency-Key'] ||
        body?.idempotencyKey ||
        null;
      const result = service.createBackupSnapshot({
        tenantId,
        actorId,
        catalogId: body?.catalogId || 'default-catalog',
        idempotencyKey: idempotencyKey ? String(idempotencyKey) : null,
      });
      sendJson(res, result.idempotentReplay ? 200 : 201, result);
      return true;
    }

    if (method === 'GET' && rest === '/backups') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      sendJson(res, 200, {
        items: service.listBackups(tenantId, { limit }),
      });
      return true;
    }

    const verifyMatch = rest.match(/^\/backups\/([^/]+)\/verify$/);
    if (method === 'POST' && verifyMatch) {
      const snapshotId = decodeURIComponent(verifyMatch[1]);
      const result = service.verifyBackupSnapshot({
        tenantId,
        snapshotId,
        actorId,
      });
      sendJson(res, 200, result);
      return true;
    }

    if (method === 'GET' && rest === '') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      const offset = Number(parsedUrl.searchParams.get('offset') || 0);
      const listed = service.list({ tenantId, limit, offset });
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
      const result = service.create({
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
        const found = service.getById({ tenantId, id });
        if (!found) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F17 partition catalog not found: ${id}`,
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
        sendJson(res, 200, updated.record || updated);
        return true;
      }
      if (method === 'DELETE') {
        const deleted = service.delete({ tenantId, id, actorId });
        if (!deleted?.deleted) {
          sendJson(res, 404, {
            error: 'NOT_FOUND',
            message: `R32-F17 partition catalog not found: ${id}`,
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
