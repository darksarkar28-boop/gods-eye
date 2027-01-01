import '../../../testSupport/registerDom.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPinia } from 'pinia';
import { createApp, nextTick } from 'vue';
import { createAnnotationEngine } from '../../../annotations/annotationEngine.js';
import { installLiveRooms } from '../../../rooms/session.js';
import { useLiveRoomStore } from '../../stores/liveRoom.js';
import LiveRoom from './LiveRoom.vue';

function setup(t, annotations) {
  document.body.replaceChildren();
  const pinia = createPinia();
  const sockets = [];
  const actions = [];
  const room = useLiveRoomStore(pinia);
  const app = createApp(LiveRoom).use(pinia);
  const stop = installLiveRooms({
    pinia,
    manager: {
      layers: new Map(),
      isEnabled: (id) => id === 'earthquakes',
      subscribe: () => () => {},
    },
    annotations: annotations ?? {
      list: () => [],
      undoIds: () => [],
      setLiveDrawing() {},
      onChange: () => () => {},
      forgetUndo() {},
    },
    openSocket(url) {
      const socket = {
        url,
        readyState: 1,
        send: (m) => actions.push(JSON.parse(m)),
        close() {
          this.readyState = 3;
        },
        receive(m) {
          this.onmessage({ data: JSON.stringify(m) });
        },
      };
      sockets.push(socket);
      return socket;
    },
    cursorsFor(viewer, send, publish) {
      return {
        update: (member, p) => publish(p ? [{ member, x: p[0], y: p[1] }] : []),
        destroy: () => publish([]),
      };
    },
    onActive: (active) => actions.push(active),
  });
  app.mount(document.body.appendChild(document.createElement('div')));
  t.after(() => {
    stop();
    app.unmount();
  });
  return { room, sockets, actions };
}

const code = 'a'.repeat(32);
const find = (selector) => document.querySelector(selector);
const welcome = {
  type: 'welcome',
  code,
  count: 1,
  member: 1,
  cursors: [],
  records: [],
};

test('room panel creates explicitly, displays presence and removes stale pointers', async (t) => {
  const { sockets, actions } = setup(t);
  assert.equal(sockets.length, 0);
  assert.equal(find('#room-join').disabled, true);
  find('#room-create').click();
  const ws = sockets[0];
  assert.equal(ws.url, 'ws://localhost/api/rooms');
  ws.onopen();
  assert.deepEqual(actions, [{ type: 'create', layers: ['earthquakes'] }]);
  ws.receive(welcome);
  ws.receive({ type: 'joined', count: 2 });
  ws.receive({ type: 'cursor', member: 2, point: [4, 5, 0] });
  await nextTick();
  assert.equal(find('#live-room-code').value, code);
  assert.equal(find('#live-room-code').readOnly, true);
  assert.match(find('.live-room__count').textContent, /2\/50/);
  assert.equal(find('.room-cursor').textContent.trim(), '2');
  ws.receive({ type: 'left', member: 2, count: 1 });
  await nextTick();
  assert.equal(Boolean(find('.room-cursor')), false);
  find('#room-leave').click();
  ws.receive(welcome);
  await nextTick();
  assert.equal(ws.readyState, 3);
  assert.equal(find('#live-room-code').value, '');
  assert.deepEqual(actions.slice(1), [true, false]);
});

test('a remote delete wins over pending local edits and replayed changes', async (t) => {
  const engine = createAnnotationEngine({
    viewer: {},
    renderer: { add() {}, update() {}, remove() {}, sync() {}, destroy() {} },
  });
  const { sockets, actions, room } = setup(t, engine);
  t.after(() => engine.destroy());
  find('#room-create').click();
  const ws = sockets[0];
  ws.onopen();
  ws.receive(welcome);
  await engine.annotate([{ type: 'pin', manual: true, longitude: 2, latitude: 3 }]);
  const { key, value } = actions.at(-1);
  assert.equal(key, 'draw:1.1');
  ws.receive({ type: 'change', key, value, rev: 1, by: 1 });
  const id = engine.list()[0].id;
  engine.restyle(id, { name: 'Local' });
  engine.setHidden(id, true);
  const before = actions.length;
  const deletion = { type: 'change', key, value: null, rev: 2, by: 2 };
  ws.receive(deletion);
  ws.receive(deletion);
  ws.receive({ type: 'change', key, value, rev: 1, by: 1 });
  assert.equal(engine.count(), 0);
  assert.equal(actions.length, before, 'no echo of remote deletion');
  assert.equal(room.member, 1);
});

test('join validates a code, reports a full room and ignores a cancelled handshake', async (t) => {
  const { sockets, actions, room } = setup(t);
  const input = find('#live-room-code');
  input.value = '123';
  input.dispatchEvent(new Event('input'));
  await nextTick();
  find('#room-join').click();
  await nextTick();
  assert.match(find('[role=alert]').textContent, /Invalid/);
  assert.equal(sockets.length, 0);
  input.value = code.toUpperCase();
  input.dispatchEvent(new Event('input'));
  find('#room-join').click();
  sockets[0].onopen();
  assert.deepEqual(actions, [{ type: 'join', code }]);
  sockets[0].onclose({ code: 4004 });
  await nextTick();
  assert.match(find('[role=alert]').textContent, /Room full/);
  find('#room-join').click();
  await nextTick();
  find('.live-room__actions button').click();
  sockets[1].receive(welcome);
  assert.equal(room.member, 0);
  assert.equal(room.connecting, false);
});
