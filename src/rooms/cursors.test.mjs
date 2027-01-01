import '../testSupport/registerDom.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bindRenderer } from '../render/rendererOf.js';
import { inputFor } from '../input/dispatcher.js';
import { fromDegrees } from '../geo/ellipsoid.js';
import { connectCursors } from './cursors.js';

function scene(t) {
  const viewer = {};
  const canvas = document.createElement('canvas');
  Object.defineProperties(canvas, {
    clientWidth: { value: 400 },
    clientHeight: { value: 300 },
  });
  canvas.getBoundingClientRect = () => ({
    left: 30,
    top: 10,
    width: 400,
    height: 300,
  });
  const events = new Map();
  const on = (name, fn) => {
    events.set(name, fn);
    return () => events.delete(name);
  };
  const query = {
    isOccluded: () => false,
    project: () => ({ x: 4, y: 15 }),
    pickRay: (x, y) => ({ x, y }),
    pickGlobe: ({ x, y }) => fromDegrees(x / 10, y / 10, 50),
    pickEllipsoid: (x, y) => fromDegrees(x / 10, y / 10, 0),
  };
  const unbind = bindRenderer(viewer, {
    canvas,
    query,
    input: { on, isPointerFree: () => true },
    frame: { on },
  });
  const sent = [];
  let rows;
  const cursors = connectCursors(
    viewer,
    (p) => sent.push(p),
    (next) => {
      rows = next;
    },
  );
  const move = (x, y) =>
    events.get('move')({
      modifiers: {},
      position: { x, y },
      endPosition: { x, y },
    });
  t.after(() => {
    cursors.destroy();
    inputFor(viewer).destroy();
    unbind();
  });
  return { canvas, query, cursors, sent, move, events, rows: () => rows };
}

test('cursor projection follows camera and canvas offsets, hiding off-globe points', (t) => {
  const s = scene(t);
  s.cursors.update(2, [0, 45, 10]);
  assert.deepEqual(s.rows(), [{ member: 2, x: 34, y: 25 }]);
  s.query.project = () => ({ x: 60, y: 10 });
  s.events.get('postRender')();
  assert.equal(s.rows()[0].x, 90);
  s.query.isOccluded = () => true;
  s.events.get('postRender')();
  assert.deepEqual(s.rows(), []);
  s.query.isOccluded = () => false;
  s.query.project = () => ({ x: 422, y: 12 });
  s.events.get('postRender')();
  assert.deepEqual(s.rows(), []);
  s.cursors.update(2, null);
  assert.deepEqual(s.rows(), []);
});

test('pointer samples coalesce, clear immediately and stop after disconnect', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = scene(t);
  s.move(20, 30);
  assert.deepEqual(s.sent[0].map(Math.round), [2, 3, 50]);
  s.move(30, 30);
  s.move(50, 40);
  t.mock.timers.tick(50);
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent[1].map(Math.round), [5, 4, 50]);
  s.move(60, 30);
  s.canvas.dispatchEvent(new Event('pointerleave'));
  t.mock.timers.tick(50);
  assert.deepEqual(s.sent.slice(2), [null]);
  s.cursors.destroy();
  s.move(20, 10);
  t.mock.timers.tick(100);
  assert.equal(s.sent.length, 3);
  assert.equal(s.events.has('postRender'), false);
});

test('unloaded globe falls back to the ellipsoid and moving over sky clears it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = scene(t);
  s.query.pickGlobe = () => null;
  s.move(70, 20);
  t.mock.timers.tick(50);
  assert.deepEqual(
    s.sent[0].map((n) => Math.round(n) || 0),
    [7, 2, 0],
  );
  s.query.pickEllipsoid = () => null;
  s.move(20, 80);
  t.mock.timers.tick(50);
  assert.deepEqual(s.sent.slice(1), [null]);
});
