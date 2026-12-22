import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { backup } from 'node:sqlite';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  openProdDatabase,
  runMigrations,
  seedApiKey,
  encryptAes256Gcm,
  decryptAes256Gcm,
  sha256Json,
  createSqliteRepository,
} from '../../core/db/sqliteClient.js';
import { signPrincipalToken } from '../../core/auth/authGuard.js';
import { createControlPlane, basePath } from './controlPlane.js';
import { controlFeatures } from './controlFeatures.js';
import { prodBatch1Plugin, storagePath } from './batch1Plugin.js';
import { consumeRequest } from './featureRouteHarness.js';

const secret = randomBytes(32).toString('hex');
const claims = {
  tenantId: 'red',
  actorId: 'u',
  roles: ['operator'],
  permissions: ['prod:*'],
};
function headers(overrides = {}) {
  return {
    authorization:
      'Bearer ' + signPrincipalToken({ ...claims, ...overrides }, secret),
  };
}
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gev-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'store.db');
}
const path = '/r32-f01/control';
const post = { title: 'Record one' };
async function start(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}
async function fixture(t) {
  const store = openProdDatabase();
  const { db } = store;
  const api = createControlPlane({ db, signingSecret: secret });
  const origin = await start(t, (req, res) => api.handleRequest(req, res));
  t.after(() => store.close());
  const request = async (
    method = 'GET',
    suffix = path,
    body,
    auth = headers(),
    key = randomUUID(),
  ) => {
    const response = await fetch(origin + basePath + suffix, {
      method,
      headers: {
        'content-type': 'application/json',
        'idempotency-key': key,
        ...auth,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return {
      status: response.status,
      data: await response.json(),
      retry: response.headers.get('retry-after'),
    };
  };
  return { db, request, origin };
}

test('catalog matches 80 distinct slugs and short aliases', async (t) => {
  const { request } = await fixture(t);
  const { data } = await request('GET', '/control');
  assert.equal(data.features.length, 80);
  assert.equal(new Set(data.features.map((x) => x.slug)).size, 80);
  for (const [i, f] of controlFeatures.entries()) {
    assert.equal(f.featureId, 'R32-F' + String(i + 1).padStart(2, '0'));
    const auth = headers({ tenantId: 'owner' + i });
    const a = await request('POST', '/' + f.slug + '/control', post, auth);
    assert.equal(a.status, 201, f.slug);
    const b = await request(
      'GET',
      '/' + f.featureId.toLowerCase() + '/control/' + a.data.id,
      undefined,
      auth,
    );
    assert.deepEqual(b.data, a.data);
  }
  assert.equal((await request('GET', '/other/control')).status, 404);
  assert.equal((await request('GET', '/control?tenant=blue')).status, 400);
  assert.equal((await request('PUT')).status, 405);
});

test('bearer isolation, role and operation scopes apply separately', async (t) => {
  const { request } = await fixture(t);
  const row = (await request('POST', path, post)).data;
  const p = path + '/' + row.id;
  for (const [method, body] of [
    ['GET', undefined],
    ['PATCH', { version: 1, status: 'paused' }],
    ['DELETE', { version: 1 }],
  ])
    assert.equal(
      (await request(method, p, body, headers({ tenantId: 'other' }))).status,
      404,
    );
  assert.equal(
    (await request('GET', '/r32-f02/control/' + row.id)).status,
    404,
  );
  assert.equal(
    (await request('POST', path, post, headers({ roles: ['viewer'] }))).status,
    403,
  );
  assert.equal(
    (
      await request(
        'DELETE',
        p,
        { version: 1 },
        headers({ permissions: ['prod:write'] }),
      )
    ).status,
    403,
  );
  assert.equal(
    (await request('GET', path, undefined, headers({ permissions: [] })))
      .status,
    403,
  );
  assert.equal(
    (
      await request('GET', path, undefined, {
        ...headers(),
        'x-tenant-id': 'other',
      })
    ).status,
    403,
  );
  assert.equal(
    (await request('GET', path, undefined, headers({ exp: 1 }))).status,
    401,
  );
});

test('cookie sessions require same-origin mutations and malformed cookies fail closed', async (t) => {
  const { request, origin } = await fixture(t);
  const cookie = 'gods_eye_session=' + signPrincipalToken(claims, secret);
  for (const bad of ['gods_eye_session=%', 'gods_eye_session=x; ' + cookie])
    assert.equal(
      (await request('GET', path, undefined, { cookie: bad })).status,
      401,
    );
  assert.equal((await request('POST', path, post, { cookie })).status, 403);
  assert.equal(
    (
      await request('POST', path, post, {
        cookie,
        origin: 'https://other.invalid',
      })
    ).status,
    403,
  );
  assert.equal(
    (await request('POST', path, post, { cookie, origin })).status,
    201,
  );
});

test('malformed, revoked and empty-identity API key records cannot grant access', async (t) => {
  const { db, request } = await fixture(t);
  const rawKey = randomUUID();
  const { id } = seedApiKey(db, { ...claims, rawKey });
  const check = async () =>
    (await request('GET', path, undefined, { 'x-api-key': rawKey })).status;
  assert.equal(await check(), 200);
  for (const bad of ['{', '"admin"', '[["operator"]]']) {
    db.prepare('UPDATE api_keys SET roles_json=? WHERE id=?').run(bad, id);
    assert.equal(await check(), 401);
  }
  db.exec(`UPDATE api_keys SET roles_json='["operator"]',actor_id=' '`);
  assert.equal(await check(), 401);
  db.exec("UPDATE api_keys SET actor_id='u',revoked_at='2026-01-01'");
  assert.equal(await check(), 401);
});

test('idempotency binds payload, actor, feature and tenant and counts each mutation once', async (t) => {
  const { request, db } = await fixture(t);
  const k = randomUUID();
  const create = (identity = {}, body = post, p = path) =>
    request('POST', p, body, headers(identity), k);
  const [a, b] = await Promise.all([create(), create()]);
  assert.deepEqual(a, b);
  assert.equal((await create({}, { title: 'different' })).status, 409);
  for (const result of [
    await create({ actorId: 'v' }),
    await create({ tenantId: 'blue' }),
    await create({}, post, '/r32-f02/control'),
  ])
    assert.notEqual(result.data.id, a.data.id);
  const page = (await request()).data;
  assert.equal(page.writes, 2);
  assert.equal(page.total, 2);
  db.exec('UPDATE control_receipts SET expires_at=0');
  assert.notEqual((await create()).data.id, a.data.id);
});

test('versions prevent lost edits and deletion, the hash chain survives deletion', async (t) => {
  const { request, db } = await fixture(t);
  const record = (await request('POST', path, post)).data;
  const p = path + '/' + record.id;
  assert.equal(
    (
      await request('PATCH', p, {
        version: 1,
        title: 'Updated',
        status: 'paused',
      })
    ).data.version,
    2,
  );
  assert.equal(
    (await request('PATCH', p, { version: 1, status: 'active' })).status,
    409,
  );
  assert.equal((await request('DELETE', p, { version: 1 })).status, 409);
  assert.equal((await request('DELETE', p, { version: 2 })).status, 200);
  assert.equal((await request('GET', p)).status, 404);
  const history = db
    .prepare('SELECT * FROM gods_eye_audit_events ORDER BY rowid')
    .all();
  assert.equal(history.length, 3);
  let prevHash = '0'.repeat(64);
  for (const row of history) {
    assert.equal(JSON.parse(row.envelope_json).source, basePath + path);
    assert.equal(row.prev_hash, prevHash);
    prevHash = sha256Json({
      prevHash,
      envelope: JSON.parse(row.envelope_json),
    });
    assert.equal(row.event_hash, prevHash);
  }
  for (const name of ['gods_eye_audit_events', 'usage_ledger']) {
    assert.throws(() => db.exec('DELETE FROM ' + name), /immutable/);
    assert.throws(() => db.exec('UPDATE ' + name + ' SET id=id'), /immutable/);
  }
});

test('invalid bodies, content type, version and page boundaries are rejected', async (t) => {
  const { request } = await fixture(t);
  for (const body of [
    '{',
    '[]',
    'null',
    { title: ' x ' },
    { title: 'A'.repeat(161) },
    { ...post, tenantId: 'blue' },
    { title: 42 },
  ])
    assert.equal((await request('POST', path, body)).status, 400);
  assert.equal((await request('POST', path, post, headers(), 'x')).status, 400);
  assert.equal(
    (
      await request('POST', path, post, {
        ...headers(),
        'content-type': 'text/plain',
      })
    ).status,
    415,
  );
  assert.equal((await request('POST', path, 'x'.repeat(4097))).status, 413);
  const record = (await request('POST', path, { title: 'a'.repeat(160) })).data;
  for (const body of [
    {},
    { version: 0 },
    { version: 1 },
    { version: 1, status: 'unknown' },
  ])
    assert.equal(
      (await request('PATCH', path + '/' + record.id, body)).status,
      400,
    );
  for (const query of [
    'limit=0',
    'limit=101',
    'limit=3&limit=2',
    'offset=-1',
    'tenant=other',
  ])
    assert.equal((await request('GET', path + '?' + query)).status, 400);
  assert.deepEqual(
    (await request('GET', path + '?limit=1&offset=1')).data.items,
    [],
  );
});

test('title lengths match SQLite code points through creation and edits', async (t) => {
  const { request } = await fixture(t);
  const globe = String.fromCodePoint(0x1f30d);
  for (const title of [globe + 'A', globe.repeat(161), 'bad\ud800'])
    assert.equal((await request('POST', path, { title })).status, 400);
  const created = await request('POST', path, {
    title: ' ' + globe.repeat(3) + ' ',
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.title, globe.repeat(3));
  const target = path + '/' + created.data.id;
  const title = globe.repeat(160);
  const updated = await request('PATCH', target, { version: 1, title });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.title, title);
  assert.equal((await request()).data.writes, 2);
});

test('SQLite online backup restores the committed version, replay receipt and tenant isolation', async (t) => {
  const { request, db } = await fixture(t);
  const key = randomUUID();
  const created = await request('POST', path, post, headers(), key);
  assert.equal(created.status, 201);
  const file = temp(t);
  await backup(db, file);
  const target = path + '/' + created.data.id;
  assert.equal((await request('DELETE', target, { version: 1 })).status, 200);
  const restored = openProdDatabase(file);
  try {
    assert.equal(
      restored.db.prepare('PRAGMA integrity_check').get().integrity_check,
      'ok',
    );
    const api = createControlPlane({ db: restored.db, signingSecret: secret });
    const origin = await start(t, (req, res) => api.handleRequest(req, res));
    const response = await fetch(origin + basePath + path, {
      method: 'POST',
      headers: {
        ...headers(),
        'content-type': 'application/json',
        'idempotency-key': key,
      },
      body: JSON.stringify(post),
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), created.data);
    const other = await fetch(origin + basePath + target, {
      headers: headers({ tenantId: 'blue' }),
    });
    assert.equal(other.status, 404);
    await other.arrayBuffer();
    for (const table of [
      'control_records',
      'usage_ledger',
      'gods_eye_audit_events',
    ])
      assert.equal(
        restored.db.prepare('SELECT count(*) n FROM ' + table).get().n,
        1,
      );
  } finally {
    restored.close();
  }
});

test('a ledger failure rolls back the control, audit and receipt and redacts SQL', async (t) => {
  const { request, db } = await fixture(t);
  db.exec(
    "CREATE TRIGGER fault BEFORE INSERT ON usage_ledger BEGIN SELECT RAISE(ABORT,'private SQL details'); END;",
  );
  const result = await request('POST', path, post);
  assert.equal(result.status, 500);
  assert.deepEqual(result.data, { error: 'INTERNAL_ERROR' });
  for (const name of [
    'control_records',
    'control_receipts',
    'gods_eye_audit_events',
  ])
    assert.equal(db.prepare('SELECT count(*) n FROM ' + name).get().n, 0);
});

test('tenant windows coordinate across connections and return retry-after over HTTP', async (t) => {
  const file = temp(t);
  const a = openProdDatabase(file),
    b = openProdDatabase(file);
  try {
    for (let i = 1; i <= 60; i++)
      assert.equal(consumeRequest(a.db, 'x', 10000).requests, i);
    assert.equal(consumeRequest(b.db, 'x', 69999).requests, 61);
    assert.equal(consumeRequest(a.db, 'x', 70000).requests, 1);
  } finally {
    a.close();
    b.close();
  }
  const { request, db } = await fixture(t);
  for (let i = 0; i < 60; i++) consumeRequest(db, 'red');
  const resp = await request();
  assert.equal(resp.status, 429);
  assert.ok(+resp.retry > 0);
  assert.equal(
    (await request('GET', path, undefined, headers({ tenantId: 'other' })))
      .status,
    200,
  );
});

test('migration 017 is atomic and preserves existing keys on upgrade and reopen', (t) => {
  const file = temp(t);
  const store = openProdDatabase(file);
  const { db } = store;
  const { id } = seedApiKey(db, { ...claims, rawKey: randomUUID() });
  db.exec(
    "DELETE FROM schema_migrations WHERE version LIKE '017%'; DROP TABLE control_records",
  );
  assert.throws(() => runMigrations(db), /already exists/);
  assert.equal(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE name='control_records'")
      .get(),
    undefined,
  );
  db.exec(
    'DROP TABLE control_receipts;DROP TABLE tenant_limits; DROP TRIGGER immutable_audit_delete;DROP TRIGGER immutable_audit_update;DROP TRIGGER immutable_usage_delete;DROP TRIGGER immutable_usage_update',
  );
  runMigrations(db);
  store.close();
  const again = openProdDatabase(file);
  try {
    assert.equal(
      again.db.prepare('SELECT count(*) n FROM schema_migrations').get().n,
      17,
    );
    assert.equal(again.db.prepare('SELECT id FROM api_keys').get().id, id);
  } finally {
    again.close();
  }
});

test('domain repository keeps deletion history and rolls back audit failures', () => {
  const store = openProdDatabase();
  const { db } = store;
  try {
    const repo = createSqliteRepository({
      db,
      featureId: 'R32-F01',
      tableName: 'gods_eye_core_f01_state_f01',
      eventType: 'test.record',
    });
    const { record } = repo.create({
      ...claims,
      ...post,
      payload: { ok: true },
    });
    assert.throws(
      () => repo.delete({ ...claims, id: record.id, expectedVersion: 2 }),
      /Stale/,
    );
    repo.delete({ ...claims, id: record.id, expectedVersion: 1 });
    assert.equal(repo.listAuditEvents(claims).length, 2);
    db.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON gods_eye_audit_events BEGIN SELECT RAISE(ABORT,'audit error'); END;",
    );
    assert.throws(
      () => repo.create({ ...claims, ...post, payload: {} }),
      /audit error/,
    );
    assert.equal(repo.list(claims).total, 0);
  } finally {
    store.close();
  }
});

test('authenticated encryption rejects incomplete or corrupted envelopes', () => {
  const data = encryptAes256Gcm('sample', secret);
  assert.equal(decryptAes256Gcm(data, secret), 'sample');
  for (const bad of [
    { tag: '' },
    { tag: data.tag.slice(0, 8) },
    { iv: '' },
    { ciphertext: 'YQ==' },
    { alg: 'other' },
  ])
    assert.throws(() => decryptAes256Gcm({ ...data, ...bad }, secret));
});

test('dev and preview do not expose static data or initialize with missing config', async (t) => {
  assert.throws(() => storagePath(join(process.cwd(), 'control.sqlite')));
  assert.throws(() => storagePath('relative.db'));
  const file = temp(t);
  if (process.platform !== 'win32') {
    symlinkSync(process.execPath, file);
    assert.throws(() => storagePath(file));
  }
  for (const hook of ['configureServer', 'configurePreviewServer']) {
    let middleware;
    const plugin = prodBatch1Plugin({ signingSecret: 'short', dbPath: file });
    plugin[hook]({
      middlewares: {
        use(fn) {
          middleware = fn;
        },
      },
    });
    const base = await start(t, (req, res) =>
      middleware(req, res, () => {
        res.writeHead(404);
        res.end();
      }),
    );
    assert.equal((await fetch(base + basePath + '/control')).status, 503);
    assert.equal((await fetch(base + '/other')).status, 404);
    plugin.closeBundle();
  }
});

test('operator CLI stores hashes only and refuses a different tenant on revocation', (t) => {
  const file = temp(t);
  const options = {
    encoding: 'utf8',
    env: { ...process.env, GODS_EYE_SQLITE_PATH: file },
  };
  const args = ['scripts/control-key.mjs'];
  const { id, rawKey } = JSON.parse(
    execFileSync(
      process.execPath,
      [...args, 'issue', 'red', 'owner', 'viewer'],
      options,
    ),
  );
  assert.equal(
    spawnSync(process.execPath, [...args, 'revoke', 'blue', id], options)
      .status,
    1,
  );
  execFileSync(process.execPath, [...args, 'revoke', 'red', id], options);
  const store = openProdDatabase(file);
  try {
    const row = store.db.prepare('SELECT * FROM api_keys').get();
    assert.ok(row.revoked_at);
    assert.ok(!JSON.stringify(row).includes(rawKey));
  } finally {
    store.close();
  }
});
