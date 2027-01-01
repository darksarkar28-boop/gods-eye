import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { attachLiveRooms } from './liveRooms.js';
import { mergeRecord, ROOM_PATH, roomValue } from '../../src/rooms/protocol.js';

const mark = {
  type: 'area',
  points: [
    [0, 0],
    [0, 1],
    [1, 1],
    [0, 0],
  ],
  name: 'Park',
  color: 'green',
  hidden: false,
};
const card = { layerId: 'place', id: '1', title: 'Park', at: [0, 0] };

async function setup(t) {
  const server = createServer();
  const stop = attachLiveRooms(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const url = 'ws://' + host + ROOM_PATH;
  const clients = new Set();
  t.after(() => {
    for (const ws of clients) ws.terminate();
    stop();
    server.close();
  });

  async function peer(open = { type: 'create', layers: ['earthquakes'] }) {
    const ws = new WebSocket(url, { origin: 'http://' + host });
    clients.add(ws);
    const queue = [];
    const receive = (type) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for ' + type)),
          4000,
        );
        function check() {
          const index = queue.findIndex((m) => m.type === type);
          if (index === -1) return;
          ws.off('message', check);
          clearTimeout(timer);
          resolve(queue.splice(index, 1)[0]);
        }
        ws.on('message', check);
        check();
      });
    ws.on('message', (raw) => queue.push(JSON.parse(raw)));
    await once(ws, 'open');
    const send = (m) => ws.send(JSON.stringify(m));
    const closed = once(ws, 'close').then(([code]) => code);
    send(open);
    return {
      send,
      receive,
      queue,
      closed,
      close: () => ws.close(),
      set: (key, value) => send({ type: 'set', key, value }),
    };
  }
  const start = async (code) => {
    const p = await peer(code ? { type: 'join', code } : undefined);
    return { ...p, ...(await p.receive('welcome')) };
  };
  return { url, host, peer, start };
}

test('same-host origin required on upgrade, even with a matching but disallowed Host', async (t) => {
  const { url } = await setup(t);
  for (const options of [
    {},
    { origin: 'https://example.org' },
    { origin: 'http://example.org', headers: { host: 'example.org' } },
  ]) {
    const ws = new WebSocket(url, options);
    const [error] = await once(ws, 'error');
    assert.match(error.message, /403/);
  }
});

test('live changes, pointer removal, isolation, snapshots and last exit', async (t) => {
  const { start, peer } = await setup(t);
  const a = await start();
  const other = await start();
  const b = await start(a.code);
  assert.equal((await a.receive('joined')).count, 2);
  assert.equal(
    b.records.find((r) => r.key === 'layer:earthquakes').value,
    true,
  );
  assert.notEqual(a.member, b.member);
  const point = [8, 45, 10];
  const times = [];
  for (let i = 0; i < 20; i++) {
    const start = performance.now();
    a.send({ type: 'cursor', point, member: 1234 });
    const cursor = await b.receive('cursor');
    times.push(performance.now() - start);
    assert.deepEqual(cursor, { type: 'cursor', member: a.member, point });
  }
  t.diagnostic(
    '20 loopback cursor updates, p95 ' +
      times.sort((x, y) => x - y)[18].toFixed(2) +
      ' ms',
  );
  a.set('draw:1.1', mark);
  b.set('pin:2.2', { ...card, still: 'private', source: 'private' });
  a.set('layer:earthquakes', false);
  const changes = [];
  for (let i = 0; i < 3; i++) {
    const r = await a.receive('change');
    assert.deepEqual(await b.receive('change'), r);
    changes.push(r);
  }
  assert.deepEqual(changes.find((m) => m.key === 'pin:2.2').value, card);
  const c = await start(a.code);
  assert.deepEqual(c.cursors[0], [a.member, point]);
  assert.equal(
    c.records.find((m) => m.key === 'layer:earthquakes').value,
    false,
  );
  assert.deepEqual(c.records.find((m) => m.key === 'draw:1.1').value, mark);
  assert.deepEqual(other.queue, []);
  b.set('draw:1.1', null);
  assert.equal((await c.receive('change')).value, null);
  a.close();
  assert.deepEqual(await b.receive('left'), {
    type: 'left',
    member: a.member,
    count: 2,
  });
  c.close();
  await b.receive('left');
  b.close();
  await b.closed;
  assert.equal(await (await peer({ type: 'join', code: a.code })).closed, 4003);
});

test('concurrent edits converge per key even after replay and deletion', async (t) => {
  const { start } = await setup(t);
  const a = await start();
  const b = await start(a.code);
  a.set('draw:1.1', mark);
  const first = await b.receive('change');
  await a.receive('change');
  a.set(first.key, { ...mark, name: 'Green' });
  b.set(first.key, { ...mark, color: 'cyan' });
  const events = [first, await a.receive('change'), await a.receive('change')];
  const replica = new Map();
  for (const e of events.toReversed()) mergeRecord(replica, e);
  assert.deepEqual(await b.receive('change'), events[1]);
  assert.deepEqual(await b.receive('change'), replica.get(first.key));
  b.set(first.key, null);
  assert.ok(mergeRecord(replica, await a.receive('change')));
  assert.equal(mergeRecord(replica, first), false);
  assert.equal(replica.get(first.key).value, null);
  const c = await start(a.code);
  assert.ok(!c.records.some((r) => r.key === first.key));
});

test('a delayed edit cannot revive a deleted drawing or pin for any viewer', async (t) => {
  const { start } = await setup(t);
  const a = await start();
  const b = await start(a.code);
  for (const [key, original, delayed] of [
    ['draw:1.1', mark, { ...mark, name: 'Late rename' }],
    ['pin:1.2', card, card],
  ]) {
    a.set(key, original);
    const created = await a.receive('change');
    assert.deepEqual(await b.receive('change'), created);
    a.set(key, null);
    const removed = await a.receive('change');
    assert.equal(removed.value, null);
    assert.deepEqual(await b.receive('change'), removed);
    // B's edit was based on the old value. Only B needs the correction.
    b.set(key, delayed);
    assert.deepEqual(await b.receive('change'), removed);
    b.set(key, null);
    assert.deepEqual(await b.receive('change'), removed);
    const late = await start(a.code);
    assert.ok(!late.records.some((row) => row.key === key));
    assert.ok(!a.queue.some((row) => row.type === 'change'));
    // An explicit Undo creates a new object owned by the restoring member.
    const fresh = key.replace(':1.', ':2.');
    b.set(fresh, original);
    const restored = await a.receive('change');
    assert.equal(restored.key, fresh);
    assert.equal(restored.rev, removed.rev + 1);
    assert.deepEqual(await b.receive('change'), restored);
    assert.deepEqual(await late.receive('change'), restored);
    const replica = new Map();
    assert.ok(mergeRecord(replica, removed));
    assert.ok(!mergeRecord(replica, created));
    assert.ok(mergeRecord(replica, restored));
    assert.equal(replica.get(key).value, null);
    assert.deepEqual(replica.get(fresh).value, original);
  }
});

test('room capacity is 50, participant 51 can join after an exit', async (t) => {
  const { start, peer } = await setup(t);
  const a = await start();
  const others = await Promise.all(
    Array.from({ length: 49 }, () => start(a.code)),
  );
  assert.equal(new Set(others.map((p) => p.member)).size, 49);
  const before = performance.now();
  a.send({ type: 'cursor', point: [12, 25, 0] });
  a.set('draw:1.1', mark);
  a.set('pin:1.2', card);
  a.set('layer:earthquakes', false);
  await Promise.all(
    others.map(async (recipient) => {
      assert.deepEqual((await recipient.receive('cursor')).point, [12, 25, 0]);
      assert.deepEqual((await recipient.receive('change')).value, mark);
      assert.deepEqual((await recipient.receive('change')).value, card);
      assert.equal((await recipient.receive('change')).value, false);
    }),
  );
  t.diagnostic(
    'Four updates delivered to all 49 other sockets in ' +
      (performance.now() - before).toFixed(2) +
      ' ms',
  );
  assert.equal(await (await peer({ type: 'join', code: a.code })).closed, 4004);
  others[0].close();
  await a.receive('left');
  assert.equal((await start(a.code)).count, 50);
});

test('invalid cursors, forged keys and malformed writes cannot affect peers', async (t) => {
  const { start } = await setup(t);
  const a = await start();
  for (const m of [
    { type: 'set', key: 'draw:1.7', value: mark },
    { type: 'set', key: 'layer:unknown', value: true },
    { type: 'cursor', point: [-182, 0, 0] },
    { type: 'set', key: 'pin:4.1', value: { ...card, layerId: 'local-adsb' } },
  ]) {
    const b = await start(a.code);
    b.send(m);
    assert.equal(await b.closed, 4000);
    await a.receive('left');
  }
  assert.ok(a.queue.every((m) => m.type === 'joined'));
});

test('wire format only accepts drawing geometry, public identities and bounded views', () => {
  for (const points of [
    [[0, 0]],
    [...mark.points, [1, 1]],
    [
      [0, 0],
      [999, 1],
      [2, 3],
      [0, 0],
    ],
    Array(514).fill([0, 0]),
  ]) {
    assert.equal(roomValue('draw:1.2', { ...mark, points }), undefined);
  }
  assert.deepEqual(
    roomValue('draw:1.2', { ...mark, target: 'unwanted' }),
    mark,
  );
  assert.equal(roomValue('pin:1.2', { ...card, layerId: 'view' }), undefined);
  assert.equal(
    roomValue('pin:1.2', { ...card, layerId: 'wildlife-sightings' }).at,
    null,
  );
  assert.equal(roomValue('layer:earthquakes', null), undefined);
  assert.equal(roomValue('__proto__', null), undefined);
});

test('a repeated edit is acknowledged without leaking private data or advancing the room clock', async (t) => {
  const { start } = await setup(t);
  const a = await start();
  const b = await start(a.code);
  a.set('draw:1.1', mark);
  const first = await a.receive('change');
  assert.deepEqual(await b.receive('change'), first);
  a.set(first.key, { ...mark, source: 'private' });
  assert.deepEqual(await a.receive('change'), first);
  a.set(first.key, { ...mark, name: 'Renamed' });
  const next = await b.receive('change');
  assert.equal(next.value.name, 'Renamed');
  assert.equal(next.rev, first.rev + 1);
  const late = await start(a.code);
  assert.deepEqual(
    late.records.find((r) => r.key === first.key),
    next,
  );
});
