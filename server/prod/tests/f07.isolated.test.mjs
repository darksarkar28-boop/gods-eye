import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF07Service } from '../../../core/blender/blender_r09_4k_broadcast_reel_export_service.js';

test('R32-F07 (blender-r09-4k-broadcast-reel-export): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF07Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F07 Isolated Verification Record',
      input: { title: 'R32-F07 Isolated Verification Record' },
      idempotencyKey: 'iso-07-1',
    });
    const id = created?.id || created?.record?.id;
    assert.ok(id, 'persisted record id returned');
    const getFn = service.get || service.getById;
    let crossTenant = null;
    try {
      crossTenant = await getFn({ tenantId: 'tenant-iso-b', id });
    } catch (err) {
      assert.equal(err?.statusCode, 404, 'tenant isolation 404 enforced');
    }
    assert.equal(crossTenant, null, 'tenant isolation enforced');
  } finally {
    close();
  }
});

import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectReel, renderReel } from '../reelRenderer.js';
test('signed callbacks retry transient failures, deduplicate and reject unapproved destinations', async (t) => {
  const store = openProdDatabase(':memory:');
  t.after(() => store.close());
  const secret = 'only-for-testing-broadcast-signatures',
    url = 'https://example.org/reel';
  const requests = [];
  const service = createF07Service({
    db: store.db,
    approvedWebhookUrl: url,
    webhookSigningSecret: secret,
    transport: async (target, options) => {
      requests.push({ target, options });
      return new Response(null, { status: requests.length === 1 ? 503 : 204 });
    },
  });
  const tenantId = 'tenant-a',
    actorId = 'operator';
  const { record } = await service.create({
    tenantId,
    actorId,
    input: {
      title: 'Test callback',
      webhookUrl: url,
      retryPolicy: { baseDelayMs: 50, maxRetries: 2 },
    },
  });
  const args = {
    tenantId,
    actorId,
    id: record.id,
    idempotencyKey: 'callback-1234',
  };
  const sent = await service.dispatchWebhook(args);
  assert.equal(sent.delivery.status, 'delivered');
  assert.equal(sent.delivery.attemptCount, 2);
  assert.equal((await service.dispatchWebhook(args)).idempotentReplay, true);
  await assert.rejects(
    service.dispatchWebhook({ ...args, targetUrl: 'https://other.invalid' }),
  );
  assert.equal(requests.length, 2);
  for (const { target, options } of requests) {
    assert.equal(target, url);
    assert.equal(options.redirect, 'error');
    assert.equal(
      options.headers['X-Gods-Eye-Signature'],
      'sha256=' +
        createHmac('sha256', secret).update(options.body).digest('hex'),
    );
  }
});
test('invalid output, cancellation and timeout never publish a movie', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'reel-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'invalid.mov');
  await writeFile(file, 'invalid');
  const plan = {
    codec: 'h264_broadcast',
    totalFrames: 1,
    fps: 24,
    width: 1920,
    height: 1080,
  };
  await assert.rejects(inspectReel(file, plan, new AbortController().signal));
  const args = {
    record: { id: 'test', version: 1, payload: { renderPlan: plan } },
    scene: file,
    dir,
    progress: () => {},
  };
  await assert.rejects(renderReel({ ...args, signal: AbortSignal.abort() }), {
    name: 'AbortError',
  });
  await assert.rejects(
    renderReel({ ...args, timeoutMs: 0, signal: new AbortController().signal }),
  );
});
