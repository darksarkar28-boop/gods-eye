import {
  readJsonBody,
  rejectRequest,
  sendJson,
} from './featureRouteHarness.js';
import { sha256Json } from '../../core/db/sqliteClient.js';

export function recordRoute({
  db,
  service,
  slug,
  feature,
  fields,
  permit,
  page,
  authorize,
  prepare,
  listPage,
}) {
  const root = '/api/v2/gods_eye/';
  const prefixes = [root + slug, root + feature.toLowerCase()];
  const scope = 'domain:' + feature;
  const receipt = db.prepare(
    'SELECT response_json FROM idempotency_keys WHERE tenant_id=? AND feature_id=? AND idempotency_key=?',
  );
  const save = db.prepare(
    'INSERT INTO idempotency_keys(tenant_id,feature_id,idempotency_key,response_json,created_at) VALUES(?,?,?,?,?)',
  );
  return async (req, res, { parsedUrl, pathname, principal, method }) => {
    const prefix = prefixes.find(
      (x) => pathname === x || pathname.startsWith(x + '/'),
    );
    if (!prefix) return false;
    const path = pathname.slice(prefix.length);
    if (path === '/control' || path.startsWith('/control/')) return false;
    if (path && !/^\/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(path))
      return false;
    const id = path.slice(1),
      { tenantId, actorId } = principal;
    const params = parsedUrl.searchParams;
    if (
      [...params.keys()].some(
        (k) =>
          method !== 'GET' ||
          id ||
          !['limit', 'offset', 'status'].includes(k) ||
          params.getAll(k).length !== 1,
      )
    )
      rejectRequest(400, 'INVALID_QUERY');
    if (method === 'GET') {
      permit(principal, 'read');
      if (id) {
        authorize?.({ tenantId, actorId, id, method });
        const result = await service.getById({ tenantId, id });
        if (!result) rejectRequest(404, 'NOT_FOUND');
        sendJson(res, 200, result.record ?? result);
      } else {
        const status = params.get('status');
        if (status !== null && !/^[a-z][a-z_-]{0,31}$/.test(status))
          rejectRequest(400, 'INVALID_STATUS');
        const query = {
          tenantId,
          actorId,
          status,
          limit: page(params, 'limit', 1, 100, 20),
          offset: page(params, 'offset', 0, 1000000, 0),
        };
        const data = await (listPage ? listPage(query) : service.list(query));
        const { writes } = db
          .prepare(
            'SELECT count(*) writes FROM idempotency_keys WHERE tenant_id=? AND feature_id=?',
          )
          .get(tenantId, scope);
        sendJson(res, 200, {
          items: data.items,
          total: data.total,
          limit: query.limit,
          offset: query.offset,
          writes,
        });
      }
      return true;
    }
    if (!(id ? ['PATCH', 'DELETE'].includes(method) : method === 'POST'))
      rejectRequest(405, 'METHOD_NOT_ALLOWED');
    permit(principal, method === 'DELETE' ? 'delete' : 'write');
    const key = req.headers['idempotency-key'];
    if (!/^[a-zA-Z0-9_-]{12,128}$/.test(key || ''))
      rejectRequest(400, 'IDEMPOTENCY_KEY_REQUIRED');
    const body = await readJsonBody(req, 256 * 1024);
    const { version, expectedVersion = version, ...input } = body;
    if (
      id &&
      (!Number.isSafeInteger(expectedVersion) ||
        expectedVersion < 1 ||
        ('version' in body && 'expectedVersion' in body))
    )
      rejectRequest(400, 'VERSION_REQUIRED');
    if (!id && expectedVersion !== undefined)
      rejectRequest(400, 'INVALID_VERSION');
    if (
      Object.keys(input).some((k) => method === 'DELETE' || !fields.includes(k))
    )
      rejectRequest(400, 'UNKNOWN_FIELD');
    if (
      'title' in input &&
      (typeof input.title !== 'string' ||
        !input.title.isWellFormed() ||
        /[\u0000-\u001f]/.test(input.title))
    )
      rejectRequest(400, 'INVALID_TITLE');
    const keys = [tenantId, scope, sha256Json([actorId, key])];
    const digest = sha256Json([method, id, body]);
    // All service operations below use the same local SQLite connection.
    // Commit the receipt, mutation, usage and audit together.
    db.exec('SAVEPOINT feature_request');
    let result,
      replay = false;
    try {
      const cached = receipt.get(...keys);
      if (cached) {
        const previous = JSON.parse(cached.response_json);
        if (previous.digest !== digest)
          rejectRequest(409, 'IDEMPOTENCY_CONFLICT');
        if (method !== 'DELETE')
          authorize?.({
            tenantId,
            actorId,
            id: previous.result.id,
            method: 'GET',
          });
        result = previous.result;
        replay = true;
      } else {
        if (id) authorize?.({ tenantId, actorId, id, method });
        prepare?.({ input, tenantId, actorId, id, method });
        const args = { tenantId, actorId, id, input, expectedVersion };
        const response =
          await service[
            method === 'POST'
              ? 'create'
              : method === 'PATCH'
                ? 'update'
                : 'delete'
          ](args);
        result =
          method === 'DELETE'
            ? { id, deleted: true }
            : (response.record ?? response);
        save.run(
          ...keys,
          JSON.stringify({ digest, result }),
          new Date().toISOString(),
        );
      }
      db.exec('RELEASE feature_request');
    } catch (error) {
      db.exec('ROLLBACK TO feature_request; RELEASE feature_request');
      throw error;
    }
    sendJson(
      res,
      replay || id ? 200 : 201,
      replay ? { ...result, idempotentReplay: true } : result,
    );
    return true;
  };
}
