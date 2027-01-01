import { fromDegrees, toLonLatH } from '../geo/ellipsoid.js';
import { inputFor } from '../input/dispatcher.js';
import { canvasOf, findFrame, findQuery } from '../render/rendererOf.js';
import { validCursor } from './protocol.js';

/** Observe the pointer without borrowing clicks from Draw or navigation. */
export function connectCursors(viewer, send, publish) {
  const canvas = canvasOf(viewer);
  const frame = findFrame(viewer);
  const query = findQuery(viewer);
  const peers = new Map();
  let timer;
  let latest;
  let last = -Infinity;
  let visible = false;

  // Intersect loaded terrain on the CPU. A depth read here would stall
  // the render loop on every mouse move, especially on software WebGL.
  function atPointer({ x, y }) {
    try {
      const ray = query.pickRay(x, y);
      const world = (ray && query.pickGlobe(ray)) ?? query.pickEllipsoid(x, y);
      return world && toLonLatH(world);
    } catch {
      return null; // no usable surface while the scene is changing
    }
  }

  // At most 25 moves per second. Always send the trailing position.
  function flush() {
    timer = undefined;
    last = performance.now();
    const p = latest && atPointer(latest);
    const point = p && [p.lon, p.lat, p.height];
    if (point && validCursor(point)) {
      visible = true;
      send(point);
    } else if (visible) {
      visible = false;
      send(null);
    }
  }
  function leave() {
    clearTimeout(timer);
    latest = null;
    flush();
  }
  const offMove = inputFor(viewer).onPointer(
    'move',
    ({ pickPosition, endPosition }) => {
      latest = pickPosition ?? endPosition;
      // Send the first sample during input dispatch, before the next render
      // can occupy the browser. Keep only the latest move within the window.
      if (timer != null) return;
      const delay = last + 40 - performance.now();
      if (delay <= 0) flush();
      else timer = setTimeout(flush, delay);
    },
    { modified: true, beforeHover: true },
  );
  canvas.addEventListener('pointerleave', leave);
  canvas.addEventListener('pointercancel', leave);
  window.addEventListener('blur', leave);

  let previous = [];
  let repaint;
  let lastPaint = -Infinity;
  function paint() {
    clearTimeout(repaint);
    repaint = undefined;
    lastPaint = performance.now();
    const positions = [];
    const rect = canvas.getBoundingClientRect();
    for (const [member, world] of peers) {
      if (query.isOccluded(world)) continue;
      const pos = query.project(world);
      if (
        pos &&
        pos.x >= 0 &&
        pos.x < rect.width &&
        pos.y >= 0 &&
        pos.y < rect.height
      )
        positions.push({ member, x: rect.left + pos.x, y: rect.top + pos.y });
    }
    if (
      positions.length === previous.length &&
      positions.every(
        ({ member, x, y }, i) =>
          member === previous[i].member &&
          x === previous[i].x &&
          y === previous[i].y,
      )
    )
      return;
    previous = positions;
    publish(positions);
  }
  // Reproject on camera movement, even if the other pointer stands still.
  const offFrame = frame.on('postRender', () => {
    if (peers.size) paint();
  });
  return {
    update(member, point) {
      if (point) peers.set(member, fromDegrees(...point));
      else peers.delete(member);
      // Batch simultaneous peer moves. Even a full room needs at most one
      // projection pass per frame, and stationary pointers cost no Vue update.
      const delay = lastPaint + 16 - performance.now();
      if (!point || delay <= 0) paint();
      else repaint ??= setTimeout(paint, delay);
    },
    destroy() {
      clearTimeout(timer);
      clearTimeout(repaint);
      offMove();
      offFrame();
      canvas.removeEventListener('pointerleave', leave);
      canvas.removeEventListener('pointercancel', leave);
      window.removeEventListener('blur', leave);
      publish([]);
    },
  };
}
