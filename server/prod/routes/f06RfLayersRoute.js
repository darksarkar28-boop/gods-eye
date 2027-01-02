import { once } from 'node:events';
import {
  createF06Service,
  encodeCursor,
  decodeCursor,
} from '../../../core/rf/rf_jamming_satellite_pass_storm_layers_service.js';
import { recordRoute } from '../recordRoute.js';
import {
  rejectRequest,
  sendJson,
  readJsonBody,
} from '../featureRouteHarness.js';
export const F06_BASE_PATH =
  '/api/v2/gods_eye/rf-jamming-satellite-pass-storm-layers';
export function createF06RouteHandler({ db, permit, page }) {
  const service = createF06Service({ db });
  const base = recordRoute({
    db,
    permit,
    page,
    service,
    slug: 'rf-jamming-satellite-pass-storm-layers',
    feature: 'R32-F06',
    fields: [
      'title',
      'status',
      'layers',
      'r22BitmapMask',
      'rrfK',
      'memoryCeilingMb',
      'signals',
    ],
    prepare({ method, input }) {
      if (
        (method === 'POST' || 'signals' in input) &&
        (!Array.isArray(input.signals) || input.signals.length === 0)
      )
        rejectRequest(400, 'SIGNALS_REQUIRED');
    },
  });
  return async (req, res, ctx) => {
    const { pathname, principal, method, parsedUrl } = ctx;
    const root = [F06_BASE_PATH, '/api/v2/gods_eye/r32-f06'].find((p) =>
      pathname.startsWith(p + '/'),
    );
    if (!root) return base(req, res, ctx);
    const sub = pathname.slice(root.length);
    if (sub === '/query') {
      permit(principal, 'read');
      if (method !== 'POST') rejectRequest(405, 'METHOD_NOT_ALLOWED');
      if (parsedUrl.search) rejectRequest(400, 'INVALID_QUERY');
      const input = await readJsonBody(req, 8192);
      const allowed = [
        'layers',
        'limit',
        'cursor',
        'h3Prefix',
        'minSeverity',
        'r22BitmapMask',
        'rrfK',
        'memoryCeilingMb',
      ];
      if (Object.keys(input).some((key) => !allowed.includes(key)))
        rejectRequest(400, 'UNKNOWN_FIELD');
      for (const [key, min, max] of [
        ['limit', 1, 500],
        ['r22BitmapMask', 0, 65535],
        ['rrfK', 1, 1000],
        ['memoryCeilingMb', 32, 512],
      ]) {
        const value = input[key];
        if (
          value !== undefined &&
          (!Number.isInteger(value) || value < min || value > max)
        )
          rejectRequest(400, 'INVALID_QUERY');
      }
      const { layers, minSeverity, h3Prefix, cursor } = input;
      if (
        layers !== undefined &&
        (!Array.isArray(layers) ||
          !layers.length ||
          layers.length > 3 ||
          layers.some(
            (x) => !['rf_jamming', 'satellite_pass', 'storm'].includes(x),
          ))
      )
        rejectRequest(400, 'INVALID_LAYERS');
      if (
        minSeverity !== undefined &&
        (!Number.isFinite(minSeverity) || minSeverity < 0 || minSeverity > 1)
      )
        rejectRequest(400, 'INVALID_SEVERITY');
      if (
        h3Prefix !== undefined &&
        (typeof h3Prefix !== 'string' || !/^[a-f0-9]{1,15}$/i.test(h3Prefix))
      )
        rejectRequest(400, 'INVALID_CELL');
      if (
        cursor !== undefined &&
        (encodeCursor(decodeCursor(cursor)) !== cursor ||
          decodeCursor(cursor) > 5000)
      )
        rejectRequest(400, 'INVALID_CURSOR');
      const result = await service.executeFederatedQuery({
        tenantId: principal.tenantId,
        actorId: principal.actorId,
        input,
      });
      if (!res.destroyed) sendJson(res, 200, result);
      return true;
    }
    if (sub === '/signals' && method === 'POST')
      return base(req, res, { ...ctx, pathname: root });
    const match = sub.match(/^\/([a-f0-9-]{36})\/stream$/);
    if (!match && sub !== '/telemetry') return base(req, res, ctx);
    permit(principal, 'read');
    if (method !== 'GET' || parsedUrl.search)
      rejectRequest(400, 'INVALID_REQUEST');
    const { tenantId } = principal;
    if (!match) {
      sendJson(res, 200, await service.getTelemetry({ tenantId }));
      return true;
    }
    const result = service.getById({ tenantId, id: match[1] });
    if (!result) rejectRequest(404, 'NOT_FOUND');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
    });
    const rows = result.record.payload.queryResult.fusedResults;
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    for (let i = 0; i < rows.length; i += 20) {
      if (closed.signal.aborted || res.destroyed) return true;
      if (
        !res.write(
          'data: ' +
            JSON.stringify({ offset: i, items: rows.slice(i, i + 20) }) +
            '\n\n',
        )
      ) {
        try {
          await once(res, 'drain', { signal: closed.signal });
        } catch (error) {
          if (closed.signal.aborted) return true;
          throw error;
        }
      }
    }
    res.end(
      'event: complete\ndata: ' +
        JSON.stringify({ total: rows.length }) +
        '\n\n',
    );
    return true;
  };
}
