import {
  readJsonBody,
  sendJson,
  rejectRequest,
} from '../featureRouteHarness.js';

export const F42_BASE_PATH =
  '/api/v2/gods_eye/gps-gnss-spoofing-jamming-heatmap';
const shortPath = '/api/v2/gods_eye/r32-f42';

export function createF42RouteHandler({ service, permit, page, validate }) {
  return async (req, res, { pathname, parsedUrl, method, principal }) => {
    const root = [F42_BASE_PATH, shortPath].find(
      (p) => pathname === p || pathname.startsWith(p + '/'),
    );
    if (!root) return false;
    const path = pathname.slice(root.length).replace(/\/$/, '');
    if (path === '/control' || path.startsWith('/control/')) return false;
    const { tenantId, actorId } = principal;
    const params = parsedUrl.searchParams;
    const match = path.match(/^\/([a-f0-9-]{36})(\/samples)?$/);
    if (
      path &&
      !match &&
      !['/telemetry', '/samples', '/heatmap'].includes(path)
    )
      return false;
    const id = match?.[1];
    const samples = match?.[2];
    const keys =
      method !== 'GET'
        ? []
        : !path
          ? ['limit', 'offset', 'status']
          : samples
            ? ['limit']
            : [];
    for (const k of params.keys())
      if (!keys.includes(k) || params.getAll(k).length !== 1)
        rejectRequest(400, 'INVALID_QUERY');
    if (method === 'GET' && path !== '/samples') {
      permit(principal, 'read');
      let data;
      if (!path) {
        const status = params.get('status');
        if (status !== null && !['active', 'paused'].includes(status))
          rejectRequest(400, 'INVALID_STATUS');
        data = service.list(tenantId, {
          status,
          limit: page(params, 'limit', 1, 100, 50),
          offset: page(params, 'offset', 0, 1000000, 0),
        });
      } else if (path === '/telemetry') data = service.getTelemetry(tenantId);
      else if (path === '/heatmap') data = service.heatmap(tenantId);
      else if (samples)
        data = {
          items: service.listSamples(
            tenantId,
            id,
            page(params, 'limit', 1, 100, 50),
          ),
        };
      else data = service.get(tenantId, id);
      if (!data) rejectRequest(404, 'NOT_FOUND');
      sendJson(res, 200, data);
      return true;
    }
    if (
      !(method === 'POST' && (!path || path === '/samples')) &&
      !(id && !samples && ['PATCH', 'PUT', 'DELETE'].includes(method))
    )
      rejectRequest(405, 'METHOD_NOT_ALLOWED');
    permit(principal, method === 'DELETE' ? 'delete' : 'write');
    const key = req.headers['idempotency-key'];
    if (!/^[A-Za-z0-9_-]{12,128}$/.test(key || ''))
      rejectRequest(400, 'IDEMPOTENCY_KEY_REQUIRED');
    const body = await readJsonBody(req, 4096);
    let result;
    if (path === '/samples') {
      const allowed = [
        'cellId',
        'h3Index',
        'nicScore',
        'nacpScore',
        'aisJumpKm',
        'sampleCount',
        'sampledAt',
      ];
      if (Object.keys(body).some((k) => !allowed.includes(k)))
        rejectRequest(400, 'UNKNOWN_FIELD');
      result = service.ingestSample(tenantId, actorId, body, key);
    } else {
      if (id && 'expectedVersion' in body) {
        if ('version' in body) rejectRequest(400, 'VERSION_CONFLICT');
        body.version = body.expectedVersion;
        delete body.expectedVersion;
      }
      validate(method === 'PUT' ? 'PATCH' : method, body);
      const opts = { key, expectedVersion: body.version };
      if (method === 'POST')
        result = service.create(tenantId, actorId, body, key);
      else if (method === 'DELETE')
        result = service.remove(tenantId, id, actorId, opts);
      else result = service.update(tenantId, actorId, id, body, opts);
    }
    sendJson(
      res,
      method === 'POST' && !result.idempotentReplay ? 201 : 200,
      result,
    );
    return true;
  };
}
