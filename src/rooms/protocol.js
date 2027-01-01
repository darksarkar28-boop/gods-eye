import { REGISTERED_LAYER_IDS } from '../data/layerState.js';
import { ANNOTATION_COLORS } from '../annotations/annotationPalette.js';

export const ROOM_PATH = '/api/rooms';
export const ROOM_CODE = /^[a-f0-9]{32}$/;
export const ROOM_SIZE = 50;
export const ROOM_LAYERS = new Set(REGISTERED_LAYER_IDS);

const within = (n, limit) => Number.isFinite(n) && Math.abs(n) <= limit;
const point = (p) =>
  Array.isArray(p) && p.length === 2 && within(p[0], 180) && within(p[1], 90);
const plain = (s, max) =>
  typeof s === 'string' && s.length <= max && !/[\u0000-\u001f\u007f]/u.test(s);

/** A cursor is a globe position in degrees and metres, never screen pixels. */
export function validCursor(p) {
  return (
    p === null ||
    (Array.isArray(p) &&
      p.length === 3 &&
      within(p[0], 180) &&
      within(p[1], 90) &&
      within(p[2], 100000))
  );
}

/**
 * Only finished, hand-drawn geometry. Never forward a resolver request or
 * arbitrary fields supplied by a peer.
 */
export function publicDrawing(v) {
  const { type, points, name, color, hidden } = v;
  const min =
    type === 'pin' ? 1 : type === 'route' ? 2 : type === 'area' ? 4 : 0;
  if (
    !min ||
    !Array.isArray(points) ||
    points.length < min ||
    points.length > (type === 'pin' ? 1 : 513) ||
    !points.every(point) ||
    !plain(name, 80) ||
    !ANNOTATION_COLORS.includes(color) ||
    typeof hidden !== 'boolean'
  )
    return;
  if (
    type === 'area' &&
    (points[0][0] !== points.at(-1)[0] || points[0][1] !== points.at(-1)[1])
  )
    return;
  return { type, points, name, color, hidden };
}

/** Project a pin to a public card reference and, for views, a bounded pose. */
export function publicCard(v) {
  const { layerId, id, title, at, pose } = v;
  if (
    !(ROOM_LAYERS.has(layerId) || layerId === 'place' || layerId === 'view') ||
    !plain(id, 200) ||
    !id ||
    !plain(title, 160) ||
    (at !== null && !point(at))
  )
    return;
  if ((layerId === 'place' || layerId === 'view') && !at) return;
  const card = {
    layerId,
    id,
    title,
    at: layerId === 'wildlife-sightings' ? null : at,
  };
  if (layerId === 'view') {
    if (
      !pose ||
      !within(pose.lon, 180) ||
      !within(pose.lat, 90) ||
      !within(pose.height, 1e9) ||
      ![pose.heading, pose.pitch, pose.roll].every((n) =>
        within(n, 2 * Math.PI),
      )
    )
      return;
    const { lon, lat, height, heading, pitch, roll } = pose;
    card.pose = { lon, lat, height, heading, pitch, roll };
  }
  return card;
}

/** Validate untrusted wire data. Null removes a drawing or pin, never a layer. */
export function roomValue(key, value) {
  if (typeof key !== 'string') return;
  if (key.startsWith('layer:')) {
    if (ROOM_LAYERS.has(key.slice(6)) && typeof value === 'boolean')
      return value;
    return;
  }
  if (!/^(draw|pin):[1-9]\d{0,9}\.\d{1,10}$/.test(key)) return;
  if (value === null) return null;
  if (!value || typeof value !== 'object') return;
  return key.startsWith('draw:') ? publicDrawing(value) : publicCard(value);
}

/**
 * One last-writer-wins register per object. The room sequences writes so no
 * client clock can dominate another. A replica keeps deletion revisions too:
 * duplicate and out-of-order delivery cannot resurrect a removed object.
 */
export function mergeRecord(records, change) {
  if ((records.get(change.key)?.rev ?? -1) >= change.rev) return false;
  records.set(change.key, change);
  return true;
}
