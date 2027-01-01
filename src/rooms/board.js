import { watch } from 'vue';
import { isExplicitLayerStateOrigin } from '../data/layerState.js';
import { placeIdentity } from '../ui/placeCard.js';
import { pinMap } from '../ui/mapTiles.js';
import { publicCard, publicDrawing, ROOM_LAYERS } from './protocol.js';

function drawing(mark) {
  if (!mark.manual || mark.origin === 'area') return;
  const points =
    mark.ring ?? (mark.path ?? [mark.anchor]).map(({ lon, lat }) => [lon, lat]);
  return publicDrawing({
    type: mark.type,
    name: mark.name ?? '',
    color: mark.color,
    hidden: mark.hidden,
    points,
  });
}

function specOf({ type, points, name, color }) {
  const spec = { type, label: name, manual: true, color };
  if (type === 'area') return { ...spec, ring: points };
  if (type === 'route') return { ...spec, path: points };
  return { ...spec, longitude: points[0][0], latitude: points[0][1] };
}

function card(pin) {
  const { layerId, id, lon, lat } = pin.identity ?? {};
  if (id == null) return;
  return publicCard({
    layerId,
    id: String(id),
    title: String(pin.title ?? '').slice(0, 160),
    at: Number.isFinite(lon) && Number.isFinite(lat) ? [lon, lat] : null,
    pose: pin.pose,
  });
}

// Cards open through the receiving browser's own catalog. No peer-supplied
// media, image, player options or HTML ever enter the pinned grid.
function pinOf(key, { layerId, id, title, at, pose }) {
  const [lon, lat] = at ?? [];
  const identity =
    layerId === 'place'
      ? placeIdentity({ name: title, lon, lat, from: 'spot' })
      : { layerId, id, label: title, ...(at && { lon, lat }) };
  const kind =
    {
      place: 'place',
      view: 'view',
      radio: 'station',
      cctv: 'camera',
      'street-level': 'street',
    }[layerId] ?? 'item';
  return {
    key: 'room:' + key,
    roomKey: key,
    kind,
    title,
    identity,
    pose,
    icon: 'keep',
    map: at ? pinMap(lat, lon) : null,
  };
}

/**
 * Bridge a local collection to room objects. Keep private items (including
 * pending Undo entries) out of the room. Track the local id across undo,
 * since two people can independently create a pin at the same location.
 */
function collection({
  kind,
  member,
  list,
  idOf,
  excluded,
  encode,
  send,
  installing,
}) {
  const local = new Map();
  let sequence = 0;
  const freshKey = () => kind + ':' + member + '.' + ++sequence;
  let previous = new Map();
  let muted = false;
  function scan() {
    const current = new Map();
    for (const item of list()) {
      const id = idOf(item);
      if (excluded.has(id)) continue;
      const value = encode(item);
      if (!value) continue;
      // Only the first installation can adopt a peer's key. Undo and
      // re-pinning reuse local IDs, but must never reuse a removed room key.
      let key = local.get(id);
      if (!key) key = item.roomKey ?? freshKey();
      else if (!previous.has(key)) key = freshKey();
      local.set(id, key);
      const signature = JSON.stringify(value);
      current.set(key, { id, signature });
      if (
        !muted &&
        !(installing?.has(key) && !previous.has(key)) &&
        signature !== previous.get(key)?.signature
      )
        send(key, value);
    }
    if (!muted) {
      for (const key of previous.keys()) if (!current.has(key)) send(key, null);
    }
    previous = current;
  }
  return {
    scan,
    entries: () => previous.values(),
    id: (key) => previous.get(key)?.id,
    shared: (id) => local.has(id),
    // Local stores publish synchronously. Suppress only the mutation itself,
    // never a user's edit while an async annotation is resolving.
    apply(fn) {
      muted = true;
      try {
        fn();
      } finally {
        muted = false;
      }
    },
  };
}

/** Apply room updates to the existing Draw, Pinned and Data Layers controls. */
export function connectBoard({
  annotations,
  pinned,
  manager,
  member,
  send,
  onFailure,
}) {
  const installing = new Map();
  const marks = collection({
    kind: 'draw',
    member,
    send,
    installing,
    list: () => annotations.list(),
    idOf: (m) => m.id,
    encode: drawing,
    excluded: new Set([
      ...annotations.list().map((m) => m.id),
      ...annotations.undoIds(),
    ]),
  });
  const pins = collection({
    kind: 'pin',
    member,
    send,
    list: () => pinned.pins,
    idOf: (p) => p.key,
    encode: card,
    excluded: new Set([
      ...pinned.pins.map((p) => p.key),
      pinned.unpinned?.removed?.key,
      ...(pinned.unpinned?.all ?? []).map(({ pin }) => pin.key),
    ]),
  });
  const layers = new Map();
  let active = true;
  // A remote drawing gets its room identity before the engine notifies
  // listeners, so its first appearance can never echo as a new local mark.
  annotations.setLiveDrawing(true);
  const offMarks = annotations.onChange(marks.scan);
  const offPins = watch(() => pinned.pins, pins.scan, { flush: 'sync' });
  const offLayers = manager.subscribe(({ type, layerId, enabled, origin }) => {
    if (
      type !== 'visibility' ||
      !isExplicitLayerStateOrigin(origin) ||
      !ROOM_LAYERS.has(layerId)
    )
      return;
    // A local choice belongs to the person after leaving, a remote one does not.
    layers.delete(layerId);
    send('layer:' + layerId, enabled);
  });

  function setLayer(id, enabled) {
    if (!manager.layers.has(id)) return;
    const previous = layers.get(id);
    if (!previous && manager.isEnabled(id) === enabled) return;
    // A newer switch supersedes in-flight loading. Only its own result
    // should reach the panel, even if the previous request finishes late.
    const change = { restore: previous?.restore ?? manager.isEnabled(id) };
    layers.set(id, change);
    const current = () => active && layers.get(id) === change;
    void manager
      .setEnabled(id, enabled, { origin: 'room' })
      .then((ok) => {
        if (current() && !ok && manager.isEnabled(id) !== enabled) onFailure();
      })
      .catch(() => {
        if (current()) onFailure();
      });
  }

  function setMark(key, value) {
    const id = marks.id(key);
    installing.delete(key);
    if (id != null) {
      marks.apply(() => {
        if (!value) return annotations.remove(id);
        const old = annotations.list().find((m) => m.id === id);
        if ((old.name ?? '') !== value.name || old.color !== value.color)
          annotations.restyle(id, value);
        if (old.hidden !== value.hidden)
          annotations.setHidden(id, value.hidden);
      });
    } else if (value) {
      installing.set(key, value);
      const current = () => active && installing.get(key) === value;
      void annotations
        .annotate([specOf(value)], {
          roomKey: key,
          hidden: value.hidden,
          isCurrent: current,
        })
        .then((result) => {
          if (current() && !result.drawn) onFailure();
        })
        .catch(() => {
          if (current()) onFailure();
        })
        .finally(() => {
          if (current()) installing.delete(key);
        });
    }
  }

  return {
    receive(key, value) {
      if (key.startsWith('layer:')) return setLayer(key.slice(6), value);
      if (key.startsWith('draw:')) return setMark(key, value);
      pins.apply(() => {
        const id = pins.id(key);
        if (id != null && !value) pinned.unpin(id, { silent: true });
        if (id == null && value) pinned.pin(pinOf(key, value));
      });
    },
    destroy() {
      active = false;
      offLayers();
      offMarks();
      annotations.setLiveDrawing(false);
      offPins();
      installing.clear();
      for (const [id, { restore }] of layers)
        void manager
          .setEnabled(id, restore, { origin: 'room' })
          .catch(() => {});
      for (const { id } of marks.entries()) annotations.remove(id);
      for (const { id } of pins.entries()) pinned.unpin(id, { silent: true });
      annotations.forgetUndo((mark) => marks.shared(mark.id));
      pinned.forgetUndo((pin) => pins.shared(pin.key));
    },
  };
}
