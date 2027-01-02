import { createReadStream, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { isAbsolute, join, relative } from 'node:path';
import { createF07Service } from '../../../core/blender/blender_r09_4k_broadcast_reel_export_service.js';
import { createF07Adapter } from '../../../core/blender/blender_r09_4k_broadcast_reel_export_adapter.js';
import {
  ROUTE_SLUG as F07_BASE_PATH,
  TABLE_NAME,
} from '../../../core/blender/blender_r09_4k_broadcast_reel_export_schema.js';
import { recordRoute } from '../recordRoute.js';
import { rejectRequest, sendJson } from '../featureRouteHarness.js';
import { renderReel } from '../reelRenderer.js';
export { F07_BASE_PATH };

export function createF07RouteHandler({
  db,
  permit,
  page,
  root = process.cwd(),
  scene = process.env.GODS_EYE_REEL_SCENE,
  directory = process.env.GODS_EYE_REEL_DIR,
  upload = process.env.GODS_EYE_REEL_UPLOAD,
  callback = process.env.GODS_EYE_REEL_CALLBACK,
  render = renderReel,
}) {
  const repo = createF07Adapter({ db });
  const service = createF07Service({
    adapter: repo,
    approvedWebhookUrl: callback,
  });
  const streams = new Map();
  let active = null,
    closed = false,
    dir = null;
  if (scene && directory && isAbsolute(scene) && isAbsolute(directory)) {
    try {
      const real = realpathSync(directory);
      const rel = relative(realpathSync(root), real);
      if (rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel))
        dir = real;
    } catch {
      dir = null;
    }
  }
  const key = (tenantId, id) => JSON.stringify([tenantId, id]);
  const update = (row, status, payload = row.payload) =>
    repo.update({
      tenantId: row.tenantId,
      id: row.id,
      actorId: row.createdBy,
      expectedVersion: row.version,
      status,
      payload,
    }).record;
  function send(k, row, frames = 0) {
    const clients = streams.get(k);
    if (!clients) return;
    const status = row?.status ?? 'deleted';
    const total = row?.payload.renderPlan.totalFrames ?? 0;
    const data = JSON.stringify({
      status,
      frames: status === 'completed' ? total : frames,
      total,
    });
    for (const res of clients) {
      if (
        res.destroyed ||
        !res.write('data: ' + data + '\n\n') ||
        !['queued', 'rendering'].includes(status)
      ) {
        clients.delete(res);
        res.end();
      }
    }
    if (!clients.size) streams.delete(k);
  }
  // One renderer per SQLite database. Each committed transition releases
  // the next job, so an idle application runs no timer or database scan.
  async function runNext() {
    if (closed || active || !dir) return;
    const job = db
      .prepare(
        'SELECT id,tenant_id tenantId FROM ' +
          TABLE_NAME +
          " WHERE status='queued' ORDER BY created_at,rowid LIMIT 1",
      )
      .get();
    if (!job) return;
    const k = key(job.tenantId, job.id);
    const row = update(repo.getById(job), 'rendering');
    const controller = new AbortController();
    active = { k, controller, frames: 0 };
    send(k, row);
    let artifact;
    try {
      artifact = await render({
        record: row,
        scene,
        dir,
        upload,
        signal: controller.signal,
        progress(frames) {
          if (active?.k === k && !controller.signal.aborted) {
            active.frames = frames;
            send(k, row, frames);
          }
        },
      });
      if (closed || controller.signal.aborted) {
        await rm(join(dir, artifact.name), { force: true });
        return;
      }
      const saved = update(row, 'completed', { ...row.payload, artifact });
      send(k, saved);
      if (saved.payload.webhookUrl)
        await service.dispatchWebhook({
          ...job,
          actorId: saved.createdBy,
          idempotencyKey: 'reel-' + job.id + '-' + saved.version,
          signal: controller.signal,
        });
    } catch {
      if (!closed) {
        const current = repo.getById(job);
        if (current?.status === 'rendering') send(k, update(current, 'failed'));
      }
    } finally {
      active = null;
      if (!closed) kick();
    }
  }
  function kick() {
    queueMicrotask(() =>
      runNext().catch(() => {
        if (!closed) dir = null;
      }),
    );
  }
  if (dir) {
    const interrupted = db
      .prepare(
        'SELECT id,tenant_id tenantId FROM ' +
          TABLE_NAME +
          " WHERE status='rendering'",
      )
      .all();
    for (const job of interrupted) update(repo.getById(job), 'queued');
    kick();
  }
  const base = recordRoute({
    db,
    permit,
    page,
    service,
    slug: F07_BASE_PATH.split('/').at(-1),
    feature: 'R32-F07',
    fields: [
      'title',
      'status',
      'keyframes',
      'resolution',
      'fps',
      'durationSec',
      'codec',
      'webhookUrl',
      'retryPolicy',
    ],
    prepare({ input, tenantId, id, method }) {
      const old = id && repo.getById({ tenantId, id });
      if (id && !old) rejectRequest(404, 'NOT_FOUND');
      if (method === 'DELETE') return;
      if (
        input.webhookUrl &&
        (!callback ||
          input.webhookUrl !== callback ||
          !callback.startsWith('https://') ||
          !process.env.GODS_EYE_WEBHOOK_SECRET)
      )
        rejectRequest(400, 'CALLBACK_NOT_CONFIGURED');
      if (!id) input.status ??= 'active';
      if (
        input.status !== undefined &&
        !['active', 'queued', 'cancelled'].includes(input.status)
      )
        rejectRequest(400, 'INVALID_STATUS');
      if (
        input.status === 'cancelled' &&
        (!old || !['queued', 'rendering'].includes(old.status))
      )
        rejectRequest(409, 'NOT_RUNNING');
      if (
        old &&
        ['queued', 'rendering'].includes(old.status) &&
        (input.status !== 'cancelled' || Object.keys(input).length !== 1)
      )
        rejectRequest(409, 'RENDER_BUSY');
      if (
        old?.status === 'completed' &&
        Object.keys(input).some((field) => field !== 'title')
      )
        rejectRequest(409, 'RENDER_IMMUTABLE');
      if (input.status === 'queued') {
        if (!dir) rejectRequest(503, 'RENDER_UNAVAILABLE');
        if (
          db
            .prepare(
              'SELECT count(*) n FROM ' +
                TABLE_NAME +
                " WHERE status IN ('queued','rendering')",
            )
            .get().n >= 32
        )
          rejectRequest(429, 'QUEUE_FULL');
      }
    },
  });
  async function handler(req, res, ctx) {
    const { pathname, method, principal, parsedUrl } = ctx;
    const root = [F07_BASE_PATH, '/api/v2/gods_eye/r32-f07'].find(
      (x) => pathname === x || pathname.startsWith(x + '/'),
    );
    if (!root) return false;
    const match = pathname
      .slice(root.length)
      .match(
        /^\/([a-f0-9-]{36})(?:\/(stream|deliveries|artifact|script\.py))?$/,
      );
    const { tenantId } = principal;
    const id = match?.[1],
      action = match?.[2],
      k = key(tenantId, id);
    if (!action) {
      const prior =
        id && method === 'DELETE' ? repo.getById({ tenantId, id }) : null;
      const handled = await base(req, res, ctx);
      if (handled && method !== 'GET' && res.statusCode < 300) {
        const row = id ? repo.getById({ tenantId, id }) : null;
        if (id && (!row || row.status === 'cancelled')) {
          if (active?.k === k) active.controller.abort();
          send(k, row);
          if (!row && dir && prior?.payload.artifact)
            await rm(join(dir, prior.payload.artifact.name), { force: true });
        }
        kick();
      }
      return handled;
    }
    permit(principal, 'read');
    if (method !== 'GET' || parsedUrl.search)
      rejectRequest(400, 'INVALID_REQUEST');
    const row = repo.getById({ tenantId, id });
    if (!row) rejectRequest(404, 'NOT_FOUND');
    if (action === 'script.py') {
      const { script, filename } = service.generateScript({ tenantId, id });
      res.writeHead(200, {
        'Content-Type': 'text/x-python',
        'Content-Disposition': 'attachment; filename="' + filename + '"',
        'Cache-Control': 'no-store',
      });
      res.end(script);
    } else if (action === 'artifact') {
      const file = row.payload.artifact;
      if (!dir || row.status !== 'completed' || !file)
        rejectRequest(404, 'NOT_FOUND');
      const stream = createReadStream(join(dir, file.name));
      stream.on('error', () =>
        res.headersSent
          ? res.destroy()
          : sendJson(res, 404, { error: 'NOT_FOUND' }),
      );
      res.once('close', () => stream.destroy());
      stream.once('open', () => {
        res.writeHead(200, {
          'Content-Type': 'video/quicktime',
          'Content-Disposition': 'attachment; filename="' + file.name + '"',
          'Content-Length': file.bytes,
          'Cache-Control': 'no-store',
        });
        stream.pipe(res);
      });
    } else if (action === 'deliveries') {
      const items = repo
        .listDeliveries({ tenantId, exportId: id })
        .map(({ status, attemptCount, updatedAt }) => ({
          status,
          attemptCount,
          updatedAt,
        }));
      sendJson(res, 200, { items });
    } else {
      const clients = streams.get(k) ?? new Set();
      if (clients.size >= 16) rejectRequest(429, 'TOO_MANY_STREAMS');
      clients.add(res);
      streams.set(k, clients);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      const expiry = setTimeout(() => res.end(), 60000);
      expiry.unref();
      res.once('close', () => {
        clearTimeout(expiry);
        clients.delete(res);
        if (!clients.size && streams.get(k) === clients) streams.delete(k);
      });
      send(k, row, active?.k === k ? active.frames : 0);
    }
    return true;
  }
  handler.close = () => {
    closed = true;
    active?.controller.abort();
    for (const set of streams.values()) for (const res of set) res.end();
    streams.clear();
  };
  return handler;
}
