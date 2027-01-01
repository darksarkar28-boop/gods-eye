import { useLiveRoomStore } from '../ui/stores/liveRoom.js';
import { usePinnedStore } from '../ui/stores/pinned.js';
import { ROOM_CODE, ROOM_LAYERS, ROOM_PATH, mergeRecord } from './protocol.js';
import { connectBoard } from './board.js';
import { connectCursors } from './cursors.js';

/**
 * Wire Tools to the standalone room service. No socket, subscriptions or
 * picking until the user explicitly creates or joins a session.
 */
export function installLiveRooms({
  pinia,
  viewer,
  annotations,
  manager,
  onActive,
  openSocket = (url) => new WebSocket(url),
  cursorsFor = connectCursors,
}) {
  const store = useLiveRoomStore(pinia);
  const pinned = usePinnedStore(pinia);
  let socket;
  let board;
  let cursors;
  let timeout;

  function leave(error = '') {
    clearTimeout(timeout);
    const old = socket;
    socket = null;
    old?.close();
    cursors?.destroy();
    cursors = null;
    board?.destroy();
    board = null;
    if (store.member) onActive(false);
    store.$patch({
      connecting: false,
      member: 0,
      count: 0,
      copyStatus: '',
      error,
    });
    if (!error) store.code = '';
  }

  function start(create) {
    if (socket) return;
    const code = store.code.trim().toLowerCase();
    if (!create && !ROOM_CODE.test(code)) {
      store.error = 'code';
      return;
    }
    const url = new URL(ROOM_PATH, window.location.href);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    store.$patch({ connecting: true, error: '', code: create ? '' : code });
    try {
      socket = openSocket(url.href);
    } catch {
      return leave('connection');
    }
    const current = socket;
    const records = new Map();
    const pending = new Map();
    function send(message) {
      if (socket !== current || current.readyState !== 1) return;
      current.send(JSON.stringify(message));
    }
    timeout = setTimeout(() => leave('connection'), 12000);
    current.onopen = () =>
      send(
        create
          ? {
              type: 'create',
              layers: [...ROOM_LAYERS].filter((id) => manager.isEnabled(id)),
            }
          : { type: 'join', code },
      );
    current.onclose = ({ code }) => {
      if (socket !== current) return;
      leave(
        { 4003: 'code', 4004: 'full', 4005: 'limit' }[code] ?? 'connection',
      );
    };
    current.onmessage = ({ data }) => {
      if (socket !== current) return;
      try {
        const message = JSON.parse(data);
        const { type, member, count, key, value } = message;
        if (type === 'welcome') {
          clearTimeout(timeout);
          store.$patch({
            connecting: false,
            member,
            count,
            code: message.code,
          });
          onActive(true);
          board = connectBoard({
            annotations,
            pinned,
            member,
            manager,
            send(key, value) {
              pending.set(key, (pending.get(key) ?? 0) + 1);
              send({ type: 'set', key, value });
            },
            onFailure() {
              store.error = 'sync';
            },
          });
          cursors = cursorsFor(
            viewer,
            (point) => send({ type: 'cursor', point }),
            (rows) => {
              store.cursors = rows;
            },
          );
          for (const [id, point] of message.cursors)
            if (point) cursors.update(id, point);
          for (const record of message.records)
            if (mergeRecord(records, record))
              board.receive(record.key, record.value);
        } else if (type === 'change') {
          if (!mergeRecord(records, message)) return;
          // A deletion closes the key, including any optimistic edits in
          // flight. An intentional Undo is a separate object with a new key.
          if (value === null) {
            pending.delete(key);
            board.receive(key, null);
            return;
          }
          // An edit appears locally as soon as it is made. Until its echo
          // arrives, the server is still delivering earlier edits to this key.
          if (message.by === store.member) {
            if (pending.get(key) > 1) pending.set(key, pending.get(key) - 1);
            else pending.delete(key);
          } else if (!pending.has(key)) board.receive(key, value);
        } else if (type === 'cursor') {
          cursors.update(member, message.point);
        } else if (type === 'joined' || type === 'left') {
          store.count = count;
          if (type === 'left') cursors.update(member, null);
        }
      } catch {
        leave('connection');
      }
    };
  }

  async function copy() {
    const current = socket;
    if (!store.member) return;
    try {
      await navigator.clipboard.writeText(store.code);
      if (current === socket) store.copyStatus = 'copied';
    } catch {
      if (current === socket) store.copyStatus = 'failed';
    }
  }

  const token = store.connect({
    create: () => start(true),
    join: () => start(false),
    leave,
    copy,
  });
  store.available = true;
  return () => {
    store.detach(token);
    store.available = false;
    leave();
  };
}
