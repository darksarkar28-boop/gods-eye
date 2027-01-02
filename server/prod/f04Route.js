import { recordRoute } from './recordRoute.js';
import { createF04Service } from '../../core/r11/r11_collaborative_crdt_situation_rooms_service.js';
import { rejectRequest } from './featureRouteHarness.js';
export function createF04Route({ db, permit, page }) {
  const service = createF04Service({ db });
  const options = {
    db,
    service,
    permit,
    page,
    slug: 'r11-collaborative-crdt-situation-rooms',
    feature: 'R32-F04',
    fields: [
      'title',
      'status',
      'briefingText',
      'participants',
      'crdtOps',
      'classifiedNote',
    ],
    authorize({ tenantId, actorId, id, method }) {
      const room = db
        .prepare(
          'SELECT created_by,payload_json FROM gods_eye_core_f04_state_f04 WHERE tenant_id=? AND id=?',
        )
        .get(tenantId, id);
      if (
        !room ||
        (room.created_by !== actorId &&
          !JSON.parse(room.payload_json).participants.includes(actorId))
      )
        rejectRequest(404, 'NOT_FOUND');
      if (method === 'DELETE' && room.created_by !== actorId)
        rejectRequest(403, 'OWNER_REQUIRED');
    },
    prepare({ input, actorId, id, tenantId }) {
      if (id && ('participants' in input || 'classifiedNote' in input)) {
        const owner = db
          .prepare(
            'SELECT created_by FROM gods_eye_core_f04_state_f04 WHERE tenant_id=? AND id=?',
          )
          .get(tenantId, id);
        if (owner.created_by !== actorId) rejectRequest(403, 'OWNER_REQUIRED');
      }
      if (Array.isArray(input.crdtOps))
        input.crdtOps = input.crdtOps.map((op) => ({
          ...op,
          replicaId: actorId,
        }));
    },
    listPage({ tenantId, actorId, limit, offset, status }) {
      const clause =
        " FROM gods_eye_core_f04_state_f04 r WHERE tenant_id=? AND (created_by=? OR EXISTS(SELECT 1 FROM json_each(r.payload_json,'$.participants') WHERE value=?)) AND (? IS NULL OR status=?)";
      const args = [tenantId, actorId, actorId, status, status];
      const { total } = db
        .prepare('SELECT count(*) total' + clause)
        .get(...args);
      const items = db
        .prepare(
          'SELECT id,title,version,status,updated_at AS updatedAt,payload_json' +
            clause +
            ' ORDER BY updated_at DESC,rowid DESC LIMIT ? OFFSET ?',
        )
        .all(...args, limit, offset)
        .map(({ payload_json, ...row }) => {
          const { classifiedNoteEnvelope, ...payload } =
            JSON.parse(payload_json);
          return { ...row, payload };
        });
      return { items, total };
    },
  };
  const route = recordRoute(options);
  // Only send presence and invalidations. Clients must read the durable
  // snapshot through the authenticated endpoint after every change.
  const rooms = new Map();
  function publish(key, changed) {
    const clients = rooms.get(key);
    if (!clients) return;
    for (const client of clients) {
      try {
        options.authorize(client.identity);
      } catch {
        clients.delete(client);
        client.res.end('data: {"revoked":true}\n\n');
      }
    }
    const online = new Set([...clients].map((c) => c.identity.actorId)).size;
    for (const { res } of clients) {
      if (!res.write('data: ' + JSON.stringify({ online, changed }) + '\n\n'))
        res.end();
    }
    if (!clients.size) rooms.delete(key);
  }
  return async (req, res, ctx) => {
    const path = ctx.pathname.match(
      /^\/api\/v2\/gods_eye\/(?:r11-collaborative-crdt-situation-rooms|r32-f04)\/([a-f0-9-]{36})(\/events)?$/,
    );
    if (!path) return route(req, res, ctx);
    const { tenantId, actorId } = ctx.principal;
    const key = JSON.stringify([tenantId, path[1]]);
    if (!path[2]) {
      const handled = await route(req, res, ctx);
      if (handled && ctx.method !== 'GET' && res.statusCode < 300)
        publish(key, true);
      return handled;
    }
    if (ctx.method !== 'GET') rejectRequest(405, 'METHOD_NOT_ALLOWED');
    if (ctx.parsedUrl.search) rejectRequest(400, 'INVALID_QUERY');
    permit(ctx.principal, 'read');
    const identity = { tenantId, actorId, id: path[1], method: 'GET' };
    options.authorize(identity);
    const clients = rooms.get(key) ?? new Set();
    if (clients.size >= 50) rejectRequest(429, 'ROOM_FULL');
    rooms.set(key, clients);
    const connection = { identity, res };
    clients.add(connection);
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    const expiry = setTimeout(() => res.end(), 60000);
    expiry.unref();
    res.once('close', () => {
      clearTimeout(expiry);
      if (clients.delete(connection)) publish(key, false);
    });
    publish(key, false);
    return true;
  };
}
