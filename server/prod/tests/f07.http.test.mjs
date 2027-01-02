import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signPrincipalToken } from '../../../core/auth/authGuard.js';
import { prodBatch1Plugin } from '../batch1Plugin.js';
const input = {
  title: 'Workspace entry',
  codec: 'h264_broadcast',
  fps: 24,
  resolution: '1920x1080',
  durationSec: 1 / 24,
  keyframes: [{ timeSec: 0, lat: 25, lon: 10, altitudeM: 6 }],
};
test('R32-F07 registered domain route persists a flat page, enforces scope, replay, versions and isolation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'domain-'));
  const secret = randomBytes(32).toString('hex');
  const plugin = prodBatch1Plugin({
    dbPath: join(dir, 'workspace.db'),
    signingSecret: secret,
  });
  let handler;
  const server = createServer((req, res) =>
    handler(req, res, () => {
      res.writeHead(404);
      res.end();
    }),
  );
  plugin.configureServer({
    httpServer: server,
    middlewares: {
      use(fn) {
        handler = fn;
      },
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    plugin.closeBundle();
    rmSync(dir, { recursive: true, force: true });
  });
  const path = '/blender-r09-4k-broadcast-reel-export';
  async function call(
    method = 'GET',
    suffix = path,
    data,
    key = randomUUID(),
    overrides = {},
  ) {
    const auth =
      overrides === null
        ? {}
        : {
            authorization:
              'Bearer ' +
              signPrincipalToken(
                {
                  tenantId: 'alpha',
                  actorId: 'alice',
                  roles: ['operator'],
                  permissions: ['prod:*'],
                  ...overrides,
                },
                secret,
              ),
          };
    const res = await fetch(
      'http://127.0.0.1:' + server.address().port + '/api/v2/gods_eye' + suffix,
      {
        method,
        headers: {
          ...auth,
          'content-type': 'application/json',
          'idempotency-key': key,
        },
        body: JSON.stringify(data),
      },
    );
    return {
      status: res.status,
      data: res.headers.get('content-type')?.includes('json')
        ? await res.json()
        : await res.text(),
    };
  }
  assert.equal(
    (await call('GET', path, undefined, undefined, null)).status,
    401,
  );
  assert.equal(
    (await call('POST', path, input, undefined, { roles: ['viewer'] })).status,
    403,
  );
  assert.equal(
    (await call('POST', path, { ...input, tenantId: 'other' })).status,
    400,
  );
  assert.equal((await call('POST', path, input, 'short')).status, 400);
  const key = randomUUID(),
    created = await call('POST', path, input, key);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const row = created.data;
  assert.ok(row.id);
  assert.equal((await call('POST', path, input, key)).data.id, row.id);
  assert.equal(
    (await call('POST', path, { ...input, title: 'Different' }, key)).status,
    409,
  );
  const result = await call('GET', '/r32-f07?limit=1&offset=0');
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.deepEqual(
    result.data.items.map((item) => item.id),
    [row.id],
  );
  assert.equal(result.data.total, 1);
  assert.equal((await call('GET', path + '?offset=1')).data.items.length, 0);
  assert.equal((await call('GET', path + '?limit=1&limit=2')).status, 400);
  const single = path + '/' + row.id;
  assert.equal(
    (await call('POST', path, { ...input, status: 'completed' })).status,
    400,
  );
  assert.equal(
    (await call('POST', path, { ...input, simulateFailure: true })).status,
    400,
  );
  assert.equal(
    (
      await call('POST', path, {
        ...input,
        webhookUrl: 'https://unapproved.invalid',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await call('GET', single + '/script.py', undefined, undefined, {
        tenantId: 'bravo',
      })
    ).status,
    404,
  );
  assert.match(
    (await call('GET', single + '/script.py')).data,
    /configure_broadcast_reel/,
  );
  assert.match((await call('GET', single + '/stream')).data, /"frames":0/);
  assert.equal((await call('GET', single + '/artifact')).status, 404);
  assert.equal((await call('GET', single)).data.id, row.id);
  assert.equal(
    (await call('GET', single, undefined, undefined, { tenantId: 'other' }))
      .status,
    404,
  );

  const edited = await call('PATCH', single, {
    title: 'Changed title',
    version: 1,
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  assert.equal(edited.data.version, 2);
  assert.equal((await call('DELETE', single, { version: 1 })).status, 409);
  assert.equal((await call('DELETE', single, { version: 2 })).status, 200);
  assert.equal((await call('GET', single)).status, 404);
});
