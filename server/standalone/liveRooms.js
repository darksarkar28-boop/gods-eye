import { randomBytes } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { isAllowedHost } from '../../build/allowedHosts.js';
import {
  ROOM_CODE,
  ROOM_LAYERS,
  ROOM_PATH,
  ROOM_SIZE,
  mergeRecord,
  roomValue,
  validCursor,
} from '../../src/rooms/protocol.js';

const MAX_BUFFER = 4 * 1024 * 1024;
const MAX_ROOMS = 64;
const MAX_SOCKETS = 500;
const MAX_OBJECTS = 4096;

function createRoom(enabled) {
  const records = new Map();
  for (const id of ROOM_LAYERS) {
    const key = 'layer:' + id;
    records.set(key, { key, value: enabled.includes(id), rev: 0 });
  }
  return {
    code: randomBytes(16).toString('hex'),
    peers: new Set(),
    records,
    serial: 0,
    rev: 0,
    drawings: 0,
    pins: 0,
  };
}

function send(socket, data) {
  if (socket.readyState !== WebSocket.OPEN) return;
  if (socket.bufferedAmount > MAX_BUFFER) return socket.terminate();
  socket.send(data);
}

function broadcast(room, message, except) {
  const data = JSON.stringify(message);
  for (const peer of room.peers) if (peer !== except) send(peer, data);
}

function write(room, socket, { key, value }) {
  const safe = roomValue(key, value);
  if (safe === undefined) return socket.close(4000);
  const previous = room.records.get(key);
  const old = previous?.value;
  // Removed object keys are final. A sender may still be editing a stale
  // replica. Return the existing deletion without advancing the revision,
  // consuming capacity or rebroadcasting the rejected write.
  if (old === null) return send(socket, JSON.stringify(previous));
  // A retried edit gets its original acknowledgement without generating
  // another revision or fan-out. Compare only the sanitized public value.
  if (previous && JSON.stringify(old) === JSON.stringify(safe))
    return send(socket, JSON.stringify(previous));
  if (!key.startsWith('layer:')) {
    const count = key.startsWith('draw:') ? 'drawings' : 'pins';
    const added = Number(safe !== null) - Number(old != null);
    if (
      old === undefined &&
      (!key.includes(':' + socket.member + '.') || safe === null)
    )
      return socket.close(4000);
    // Draw geometry and pin identity are immutable. Members can still edit
    // a mark's style and visibility or remove it. Undo creates a new key.
    if (
      old &&
      safe &&
      (count === 'pins' ||
        old.type !== safe.type ||
        JSON.stringify(old.points) !== JSON.stringify(safe.points))
    )
      return socket.close(4000);
    if (
      (old === undefined && room.records.size >= MAX_OBJECTS) ||
      room[count] + added > 120
    )
      return socket.close(4005);
    room[count] += added;
  }
  const change = {
    type: 'change',
    key,
    value: safe,
    rev: ++room.rev,
    by: socket.member,
  };
  mergeRecord(room.records, change);
  broadcast(room, change);
}

/**
 * Attach the standalone same-origin WebSocket service to a Node HTTP server.
 * A random code grants editing rights for this room only. It is sent inside
 * the socket, so neither the URL nor the HTTP log contains it.
 */
export function attachLiveRooms(
  server,
  { allowedHosts = [], additional = [] } = {},
) {
  const rooms = new Map();
  const hub = new WebSocketServer({
    noServer: true,
    maxPayload: 32 * 1024,
    perMessageDeflate: false,
  });

  function connect(socket) {
    let room;
    let alive = true;
    let budget = 300;
    let last = Date.now();
    const joinTimer = setTimeout(() => socket.close(4000), 10000);
    socket.on('error', () => socket.terminate());
    socket.on('pong', () => {
      alive = true;
    });
    socket.heartbeat = () => {
      if (!alive) return socket.terminate();
      alive = false;
      socket.ping();
    };
    socket.on('close', () => {
      clearTimeout(joinTimer);
      if (!room || !room.peers.delete(socket)) return;
      if (!room.peers.size) rooms.delete(room.code);
      else
        broadcast(room, {
          type: 'left',
          member: socket.member,
          count: room.peers.size,
        });
    });
    socket.on('message', (raw, binary) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      budget =
        Math.min(300, budget + (now - last) / 20) - 1 - raw.length / 4096;
      last = now;
      if (binary || budget < 0) return socket.close(4000);
      let m;
      try {
        m = JSON.parse(raw);
      } catch {
        return socket.close(4000);
      }
      if (!m || typeof m !== 'object') return socket.close(4000);
      if (!room) {
        if (
          m.type === 'create' &&
          Array.isArray(m.layers) &&
          m.layers.length <= ROOM_LAYERS.size &&
          m.layers.every((id) => ROOM_LAYERS.has(id))
        ) {
          if (rooms.size >= MAX_ROOMS) return socket.close(4004);
          room = createRoom(m.layers);
          rooms.set(room.code, room);
        } else if (
          m.type === 'join' &&
          typeof m.code === 'string' &&
          ROOM_CODE.test(m.code)
        ) {
          room = rooms.get(m.code);
          if (!room) return socket.close(4003);
        } else return socket.close(4000);
        if (room.peers.size >= ROOM_SIZE) return socket.close(4004);
        clearTimeout(joinTimer);
        socket.member = ++room.serial;
        const cursors = Array.from(room.peers, (peer) => [
          peer.member,
          peer.cursor ?? null,
        ]);
        room.peers.add(socket);
        send(
          socket,
          JSON.stringify({
            type: 'welcome',
            code: room.code,
            member: socket.member,
            count: room.peers.size,
            cursors,
            records: [...room.records.values()].filter((r) => r.value !== null),
          }),
        );
        broadcast(room, { type: 'joined', count: room.peers.size }, socket);
      } else if (m.type === 'cursor' && validCursor(m.point)) {
        socket.cursor = m.point;
        broadcast(
          room,
          { type: 'cursor', member: socket.member, point: m.point },
          socket,
        );
      } else if (m.type === 'set') write(room, socket, m);
      else socket.close(4000);
    });
  }

  // HTTP middleware does not run on Upgrade. Enforce both checks here and
  // leave Vite's own HMR socket alone.
  function upgrade(req, socket, head) {
    if (req.url !== ROOM_PATH) return;
    const { host, origin } = req.headers;
    if (
      !isAllowedHost(host, allowedHosts, additional) ||
      (origin !== 'https://' + host && origin !== 'http://' + host) ||
      req.headers['sec-websocket-protocol'] ||
      hub.clients.size >= MAX_SOCKETS
    ) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    hub.handleUpgrade(req, socket, head, connect);
  }
  const heartbeat = setInterval(() => {
    for (const client of hub.clients) client.heartbeat();
  }, 15000);
  heartbeat.unref();
  server.on('upgrade', upgrade);
  function stop() {
    clearInterval(heartbeat);
    server.off('upgrade', upgrade);
    server.off('close', stop);
    for (const socket of hub.clients) socket.terminate();
    hub.close();
    rooms.clear();
  }
  server.once('close', stop);
  return stop;
}

/** Standalone dev and preview both serve rooms on the globe's own port. */
export function liveRoomsPlugin() {
  let stop;
  function install({ httpServer, config }, preview) {
    if (!httpServer) return;
    stop = attachLiveRooms(httpServer, {
      allowedHosts: (preview ? config.preview : config.server).allowedHosts,
      additional: [config.server.host, config.preview.host],
    });
  }
  return {
    name: 'live-rooms',
    configureServer: (server) => install(server, false),
    configurePreviewServer: (server) => install(server, true),
    closeBundle: () => stop?.(),
  };
}
