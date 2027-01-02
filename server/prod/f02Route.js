import { sendJson, rejectRequest } from './featureRouteHarness.js';
import { recordRoute } from './recordRoute.js';
import { createF02Service } from '../../core/4d/4d_temporal_incident_playback_scrubber_service.js';

export function createF02Route({ db, permit, page }) {
  const service = createF02Service({ db });
  const base = recordRoute({
    async listPage(query) {
      const result = await service.list(query);
      return {
        ...result,
        items: result.items.map((row) => {
          const { frames, ...summary } = row.payload;
          return { ...row, payload: { ...summary, frameCount: frames.length } };
        }),
      };
    },
    db,
    service,
    permit,
    page,
    slug: '4d-temporal-incident-playback-scrubber',
    feature: 'R32-F02',
    fields: [
      'title',
      'status',
      'startEpochMs',
      'endEpochMs',
      'cursorEpochMs',
      'frames',
      'playbackRate',
      'maxBufferFrames',
      'highWaterRatio',
      'lowWaterRatio',
    ],
  });

  return async (req, res, ctx) => {
    const match = ctx.pathname.match(
      /^\/api\/v2\/gods_eye\/(?:4d-temporal-incident-playback-scrubber|r32-f02)\/([a-f0-9-]{36})\/frames$/,
    );
    if (!match) return base(req, res, ctx);
    if (ctx.method !== 'GET') rejectRequest(405, 'METHOD_NOT_ALLOWED');
    permit(ctx.principal, 'read');
    const q = ctx.parsedUrl.searchParams;
    if (
      [...q.keys()].some(
        (k) => !['version', 'from', 'offset', 'limit'].includes(k),
      )
    )
      rejectRequest(400, 'INVALID_QUERY');
    sendJson(
      res,
      200,
      service.readChunk({
        tenantId: ctx.principal.tenantId,
        id: match[1],
        version: page(q, 'version', 1, Number.MAX_SAFE_INTEGER, 0),
        from: page(q, 'from', 0, 8640000000000000, -1),
        offset: page(q, 'offset', 0, 1000000, 0),
        limit: page(q, 'limit', 1, 200, 200),
      }),
    );
    return true;
  };
}
