import '../testSupport/registerDom.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPinia } from 'pinia';
import { createAnnotationEngine } from '../annotations/annotationEngine.js';
import { usePinnedStore } from '../ui/stores/pinned.js';
import { placeIdentity, placePin, viewPin } from '../ui/placeCard.js';
import { connectBoard } from './board.js';

const pin = {
  type: 'pin',
  manual: true,
  longitude: 2,
  latitude: 10,
  color: 'amber',
};
const route = {
  type: 'route',
  manual: true,
  path: [
    [1, 2],
    [3, 4],
  ],
  color: 'green',
};
const area = {
  type: 'area',
  manual: true,
  ring: [
    [0, 1],
    [2, 3],
    [1, 3],
    [0, 1],
  ],
  color: 'cyan',
};
const place = placePin(placeIdentity({ lat: 1, lon: 2 }), 'Hill');
const wait = () => new Promise((resolve) => setImmediate(resolve));

function fixture(t, member = 7) {
  const sent = [];
  const failures = [];
  const pinned = usePinnedStore(createPinia());
  const annotations = createAnnotationEngine({
    viewer: {},
    renderer: { add() {}, update() {}, remove() {}, sync() {}, destroy() {} },
  });
  const listeners = new Set();
  const layers = new Map([
    ['earthquakes', false],
    ['wind', true],
    ['local-adsb', false],
  ]);
  const manager = {
    layers,
    isEnabled: (key) => layers.get(key),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    async setEnabled(layerId, enabled, { origin }) {
      layers.set(layerId, enabled);
      for (const fn of listeners)
        fn({ type: 'visibility', layerId, enabled, origin });
      return true;
    },
  };
  let board;
  const stop = () => {
    board?.destroy();
    board = null;
  };
  t.after(() => {
    stop();
    annotations.destroy();
    pinned.clearNotice();
    assert.deepEqual(failures, []);
  });
  return {
    annotations,
    pinned,
    sent,
    manager,
    stop,
    start() {
      board = connectBoard({
        member,
        annotations,
        pinned,
        manager,
        send: (key, value) => sent.push({ key, value }),
        onFailure: () => failures.push('failed'),
      });
    },
    receive: ({ key, value }) => board.receive(key, value),
  };
}

test('only drawings made during a session use live terrain projection', async (t) => {
  const a = fixture(t);
  await a.annotations.annotate([pin]);
  a.start();
  await a.annotations.annotate([area, route]);
  assert.deepEqual(
    a.annotations.list().map((mark) => Boolean(mark.liveDrawing)),
    [false, true, true],
  );
  a.stop();
  await a.annotations.annotate([route]);
  assert.deepEqual(
    a.annotations.list().map((mark) => Boolean(mark.liveDrawing)),
    [false, false],
  );
});

test('draw, rename, hide, clear and undo in either direction, without echoes', async (t) => {
  const a = fixture(t);
  const b = fixture(t);
  await a.annotations.annotate([pin]);
  a.start();
  b.start();
  await a.annotations.annotate([pin, route, area]);
  assert.equal(a.sent.length, 3);
  a.sent.splice(0).forEach(b.receive);
  await wait();
  const [point, line, shape] = b.annotations.list();
  assert.deepEqual(
    [point.type, line.type, shape.type],
    ['pin', 'route', 'area'],
  );
  assert.deepEqual(shape.ring, area.ring);
  assert.equal(line.path[1].lon, 3);
  assert.deepEqual(b.sent, []);
  b.annotations.restyle(line.id, { name: 'Walk', color: 'red' });
  b.annotations.setHidden(line.id, true);
  assert.equal(b.sent.length, 2);
  b.sent.splice(0).forEach(a.receive);
  const changed = a.annotations.list()[2];
  assert.equal(changed.name, 'Walk');
  assert.equal(changed.color, 'red');
  assert.equal(changed.hidden, true);
  assert.deepEqual(a.sent, []);
  b.annotations.clear();
  assert.equal(b.sent.length, 3);
  b.sent.splice(0).forEach(a.receive);
  assert.equal(a.annotations.count(), 1, 'private mark stays');
  b.annotations.undoClear();
  b.sent.splice(0).forEach(a.receive);
  await wait();
  assert.equal(a.annotations.count(), 4);
  assert.equal(a.annotations.list()[2].hidden, true);
  assert.deepEqual(a.sent, []);
  a.stop();
  assert.equal(a.annotations.count(), 1);
});

test('Undo gives restored peer items new keys even before the delete echo', async (t) => {
  const a = fixture(t, 1);
  const b = fixture(t, 2);
  a.start();
  b.start();
  await a.annotations.annotate([route]);
  a.pinned.pin(place);
  const originals = a.sent.splice(0);
  originals.forEach(b.receive);
  await wait();
  b.annotations.clear();
  b.pinned.clearAll();
  const deleted = b.sent.splice(0);
  assert.deepEqual(
    deleted.map((x) => x.key),
    originals.map((x) => x.key),
  );
  b.annotations.undoClear();
  b.pinned.undo();
  const restored = b.sent.splice(0);
  assert.deepEqual(
    restored.map((x) => x.key),
    ['draw:2.1', 'pin:2.1'],
  );
  deleted.forEach(b.receive);
  assert.equal(b.annotations.count(), 1);
  assert.equal(b.pinned.pins.length, 1);
  [...deleted, ...restored].forEach(a.receive);
  await wait();
  assert.equal(a.annotations.count(), 1);
  assert.equal(a.pinned.pins.length, 1);
  b.annotations.restyle(b.annotations.list()[0].id, { name: 'Recovered' });
  assert.equal(b.sent[0].key, restored[0].key);
  a.receive(b.sent[0]);
  assert.equal(a.annotations.list()[0].name, 'Recovered');
  assert.deepEqual(a.sent, []);
});

test('late or superseded async geometry never redraws after deletion or exit', async (t) => {
  const a = fixture(t);
  a.start();
  const key = 'draw:2.1';
  const value = {
    type: 'route',
    points: route.path,
    name: 'Walk',
    hidden: false,
    color: 'red',
  };
  a.receive({ key, value });
  a.receive({ key, value: { ...value, name: 'Updated' } });
  await wait();
  assert.deepEqual(
    a.annotations.list().map((m) => m.name),
    ['Updated'],
  );
  a.receive({ key: 'draw:2.2', value });
  a.receive({ key: 'draw:2.2', value: null });
  await wait();
  assert.equal(a.annotations.count(), 1);
  a.receive({ key: 'draw:2.3', value });
  a.stop();
  await wait();
  assert.equal(a.annotations.count(), 0);
  assert.deepEqual(a.sent, []);
});

test('private items, receiver data, media and Undo from before join stay local', async (t) => {
  const a = fixture(t);
  a.pinned.pin(place);
  a.pinned.clearAll();
  await a.annotations.annotate([pin]);
  a.annotations.clear();
  a.start();
  a.pinned.undo();
  a.annotations.undoClear();
  a.pinned.pin({
    key: 'private',
    identity: { layerId: 'local-adsb', id: 'private' },
  });
  assert.deepEqual(a.sent, []);
  a.pinned.pin({
    ...place,
    key: 'new',
    still: 'secret',
    photo: { url: 'secret' },
  });
  assert.deepEqual(a.sent[0].value, {
    layerId: 'place',
    id: place.identity.id,
    title: 'Hill',
    at: [2, 1],
  });
  await a.annotations.annotate([route]);
  a.annotations.clear();
  a.pinned.clearAll();
  a.stop();
  a.pinned.undo();
  a.annotations.undoClear();
  assert.deepEqual(
    a.pinned.pins.map((p) => p.key),
    [place.key, 'private'],
  );
  assert.deepEqual(
    a.annotations.list().map((m) => m.type),
    ['pin'],
  );
});

test('view poses, unpin and undo round trip through the receiving grid', (t) => {
  const a = fixture(t);
  const b = fixture(t);
  const pose = {
    lat: 45,
    lon: 8,
    height: 900,
    pitch: -1,
    roll: 0,
    heading: 0.2,
  };
  const view = viewPin({ center: pose, pose }, null);
  a.start();
  b.start();
  a.pinned.pin(view);
  b.receive(a.sent.shift());
  assert.deepEqual(b.pinned.pins[0].pose, pose);
  assert.equal(b.pinned.pins[0].kind, 'view');
  assert.deepEqual(b.sent, []);
  b.pinned.unpin(b.pinned.pins[0].key);
  a.receive(b.sent.shift());
  assert.equal(a.pinned.pins.length, 0);
  assert.equal(a.pinned.unpinned, null);
  b.pinned.undo();
  a.receive(b.sent.shift());
  assert.equal(a.pinned.pins.length, 1);
  assert.deepEqual(a.sent, []);
});

test('only explicit registered switches publish, leave restores remote switches', async (t) => {
  const a = fixture(t);
  a.start();
  await a.manager.setEnabled('local-adsb', true, { origin: 'user' });
  a.receive({ key: 'layer:earthquakes', value: true });
  a.receive({ key: 'layer:wind', value: false });
  assert.equal(a.manager.isEnabled('earthquakes'), true);
  assert.equal(a.manager.isEnabled('wind'), false);
  assert.deepEqual(a.sent, []);
  await a.manager.setEnabled('wind', true, { origin: 'user' });
  await a.manager.setEnabled('wind', false, { origin: 'user' });
  assert.deepEqual(a.sent, [
    { key: 'layer:wind', value: true },
    { key: 'layer:wind', value: false },
  ]);
  a.stop();
  assert.equal(a.manager.isEnabled('earthquakes'), false);
  assert.equal(a.manager.isEnabled('wind'), false);
  await a.manager.setEnabled('earthquakes', true, { origin: 'user' });
  assert.equal(a.sent.length, 2);
});

test('superseded layer loads do not report a spurious failure or lose the saved state', async (t) => {
  const a = fixture(t);
  const setEnabled = a.manager.setEnabled.bind(a.manager);
  const slow = Promise.withResolvers();
  a.manager.setEnabled = (...args) =>
    args[1] ? slow.promise : setEnabled(...args);
  a.start();
  a.receive({ key: 'layer:earthquakes', value: true });
  a.receive({ key: 'layer:earthquakes', value: false });
  slow.resolve(false);
  await wait();
  a.stop();
  assert.equal(a.manager.isEnabled('earthquakes'), false);
});
