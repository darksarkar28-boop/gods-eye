import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { signPrincipalToken } from '../../../core/auth/authGuard.js';
import { createF42Service } from '../../../geo/gnss-heatmap/gps_gnss_spoofing_jamming_heatmap_service.js';
import { prodBatch1Plugin } from '../batch1Plugin.js';
import { F42_BASE_PATH } from '../routes/f42GnssHeatmapRoute.js';

function file(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gnss-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'db.sqlite');
}
const sample = {
  h3Index: '8928308280fffff',
  nicScore: 2,
  nacpScore: 9,
  aisJumpKm: 4,
};

test('F42 survives restart, requires independent fresh feeders in the same hexagon and keeps tenants separate', (t) => {
  const path = file(t);
  let store = openProdDatabase(path);
  t.after(() => store.close());
  let stamp = Date.now();
  const now = () => stamp;
  const service = createF42Service({ db: store.db, now });
  const record = service.create(
    'alpha',
    'first',
    { title: 'Test area' },
    'iso-42-1',
  );
  assert.equal(service.get('alpha', record.id).title, 'Test area');
  assert.equal(service.get('beta', record.id), null);
  const point = { ...sample, cellId: record.id };
  for (const change of [
    { h3Index: 'not-a-cell' },
    { sampledAt: new Date(stamp - 30000).toISOString() },
    { nicScore: null },
    { nacpScore: 4.5 },
    { aisJumpKm: -1 },
  ]) {
    assert.throws(
      () => service.ingestSample('alpha', 'first', { ...point, ...change }),
      { statusCode: 400 },
    );
  }
  assert.throws(() => service.ingestSample('beta', 'first', point), {
    statusCode: 404,
  });
  service.ingestSample('alpha', 'first', point);
  service.ingestSample('alpha', 'first', point);
  service.ingestSample('alpha', 'second', {
    ...point,
    h3Index: '8928308280bffff',
  });
  assert.equal(service.heatmap('alpha').features.length, 0);
  service.ingestSample('alpha', 'second', point);
  store.close();
  store = openProdDatabase(path);
  const restored = createF42Service({ db: store.db, now });
  const [feature] = restored.heatmap('alpha').features;
  assert.equal(feature.properties.feeders, 2);
  assert.equal(feature.properties.uncertainty, 0);
  assert.equal(feature.geometry.type, 'Polygon');
  assert.deepEqual(
    feature.geometry.coordinates[0][0],
    feature.geometry.coordinates[0].at(-1),
  );
  assert.equal(restored.heatmap('beta').features.length, 0);
  stamp += 30000;
  assert.equal(restored.heatmap('alpha').features.length, 0);
  assert.equal(restored.listSamples('alpha', record.id).length, 4);
  for (const options of [
    { limit: -1 },
    { limit: 101 },
    { offset: -2 },
    { limit: 0.5 },
  ])
    assert.throws(() => restored.list('alpha', options), { statusCode: 400 });
});

async function fixture(t) {
  const path = file(t);
  const secret = randomBytes(32).toString('hex');
  let handler;
  const server = createServer((req, res) =>
    handler(req, res, () => res.writeHead(404).end()),
  );
  const plugin = prodBatch1Plugin({ dbPath: path, signingSecret: secret });
  plugin.configurePreviewServer({
    httpServer: server,
    middlewares: {
      use(fn) {
        handler = fn;
      },
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const call = async (
    suffix = '',
    {
      method = 'GET',
      body,
      claims = {},
      key = randomUUID(),
      base = F42_BASE_PATH,
    } = {},
  ) => {
    const auth =
      claims === null
        ? {}
        : {
            authorization:
              'Bearer ' +
              signPrincipalToken(
                {
                  tenantId: 'alpha',
                  actorId: 'op',
                  roles: ['operator'],
                  permissions: ['prod:*'],
                  ...claims,
                },
                secret,
              ),
          };
    const reply = await fetch(origin + base + suffix, {
      method,
      body: JSON.stringify(body),
      headers: {
        ...auth,
        'content-type': 'application/json',
        'idempotency-key': key,
      },
    });
    return { status: reply.status, data: await reply.json() };
  };
  return { call, path };
}

test('registered GNSS collection returns a flat stable page, filtered totals, strict query errors and isolated controls', async (t) => {
  const { call } = await fixture(t);
  assert.equal((await call('', { claims: null })).status, 401);
  assert.deepEqual((await call()).data, {
    items: [],
    total: 0,
    limit: 50,
    offset: 0,
  });
  const post = { method: 'POST', body: { title: 'North' }, key: randomUUID() };
  assert.equal(
    (await call('', { ...post, claims: { roles: ['viewer'] } })).status,
    403,
  );
  assert.equal((await call('', { ...post, key: 'bad' })).status, 400);
  const a = await call('', post);
  assert.equal(a.status, 201);
  assert.equal((await call('', post)).data.id, a.data.id);
  assert.equal(
    (await call('', { ...post, body: { title: 'South' } })).status,
    409,
  );
  const b = await call('', { method: 'POST', body: { title: 'Second' } });
  assert.equal(b.status, 201);
  const page = await call('?limit=1&offset=0');
  assert.equal(page.data.total, 2);
  assert.deepEqual(
    page.data.items.map((x) => x.id),
    [b.data.id],
  );
  const next = await call('?limit=1&offset=1', {
    base: '/api/v2/gods_eye/r32-f42',
  });
  assert.equal(next.data.total, 2);
  assert.deepEqual(
    next.data.items.map((x) => x.id),
    [a.data.id],
  );
  assert.equal((await call('/control')).data.total, 0);
  assert.equal(
    (await call('', { claims: { tenantId: 'blue' } })).data.total,
    0,
  );
  assert.equal(
    (await call('/' + a.data.id, { claims: { tenantId: 'blue' } })).status,
    404,
  );
  for (const q of [
    'limit=0',
    'limit=',
    'limit=101',
    'limit=01',
    'limit=2&limit=3',
    'offset=-1',
    'offset=0&offset=0',
    'offset=1.2',
    'limit=1e2',
    'offset=1000001',
    'status=unknown',
    'tenant=blue',
  ]) {
    assert.equal((await call('?' + q)).status, 400, q);
  }
  const id = '/' + a.data.id;
  const patch = { method: 'PATCH', body: { version: 1, status: 'paused' } };
  assert.equal((await call(id, patch)).status, 200);
  assert.equal((await call(id, patch)).status, 409);
  assert.equal((await call('?status=paused')).data.total, 1);
  assert.equal(
    (await call(id, { method: 'DELETE', body: { version: 1 } })).status,
    409,
  );
  assert.equal(
    (await call(id, { method: 'DELETE', body: { version: 2 } })).status,
    200,
  );
  assert.equal((await call(id)).status, 404);
  assert.equal((await call('', { method: 'PUT' })).status, 405);
  assert.equal((await call('/telemetry')).status, 200);
});

test('registered observation ingestion rejects spoofed sources, rolls back failed receipts and enforces rate limits', async (t) => {
  const { call, path } = await fixture(t);
  const cellId = (
    await call('', { method: 'POST', body: { title: 'Receiver' } })
  ).data.id;
  const body = { cellId, ...sample };
  const post = { method: 'POST', body };
  assert.equal(
    (await call('/samples', { ...post, body: { ...body, actorId: 'other' } }))
      .status,
    400,
  );
  assert.equal((await call('/samples', post)).status, 201);
  assert.equal((await call('/heatmap')).data.features.length, 0);
  assert.equal(
    (await call('/samples', { ...post, claims: { actorId: 'another' } }))
      .status,
    201,
  );
  assert.equal((await call('/heatmap')).data.features.length, 1);
  assert.equal((await call('/' + cellId + '/samples?limit=-1')).status, 400);
  const store = openProdDatabase(path);
  try {
    store.db.exec(
      "CREATE TRIGGER stop_receipt BEFORE INSERT ON idempotency_keys BEGIN SELECT RAISE(ABORT,'private_sql');END",
    );
    assert.deepEqual(await call('/samples', post), {
      status: 500,
      data: { error: 'INTERNAL_ERROR' },
    });
    assert.equal((await call('/telemetry')).data.totalSamples, 2);
    store.db.exec('UPDATE tenant_limits SET requests=60,ends=9000000000000');
    assert.equal((await call()).status, 429);
  } finally {
    store.close();
  }
});
