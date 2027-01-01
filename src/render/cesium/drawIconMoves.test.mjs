import assert from 'node:assert/strict';
import inspector from 'node:inspector/promises';
import * as Cesium from 'cesium';
import test from 'node:test';
import { createCesiumDraw } from './draw.js';
import { fakeDrawScene } from '../../testSupport/fakeDrawScene.mjs';

// Alone in its file, so the engine has seen only these icons when it
// measures what an upsert allocates (`draw.test.mjs` covers what it draws).

test('icons moved every frame are moved without lists made for the move', async () => {
  const scene = fakeDrawScene({ mode: Cesium.SceneMode.SCENE3D, events: true });
  const part = createCesiumDraw({
    scene,
    report: (error) => assert.fail(error),
  });
  const set = part.port.icons({ id: 'icons:moved-fleet' });
  const items = Array.from({ length: 500 }, (_, i) => ({
    id: `v${i}`,
    pos: { ...Cesium.Cartesian3.fromDegrees(i / 100, 10) },
    image: 'a.png',
    size: [20, 20],
    color: '#33ccff',
    rotationMode: 'screen',
    rotation: 0,
    disableDepthTest: Infinity,
    meta: { i },
  }));
  set.set(items);
  const frame = () => {
    for (const item of items) item.pos.x += 0.5;
    set.upsert(items);
  };
  for (let i = 0; i < 300; i++) frame();
  const session = new inspector.Session();
  session.connect();
  await session.post('HeapProfiler.startSampling', {
    samplingInterval: 32,
    includeObjectsCollectedByMajorGC: true,
    includeObjectsCollectedByMinorGC: true,
  });
  const frames = 100;
  for (let i = 0; i < frames; i++) frame();
  const { profile } = await session.post('HeapProfiler.stopSampling');
  session.disconnect();
  // What the upsert's own patch pass allocates, built-ins it calls included.
  let bytes = 0;
  (function visit(node, inPatch) {
    const patch = inPatch || node.callFrame.functionName === 'patchDrawnIcons';
    const ownFile =
      /\/render\/cesium\/draw\.js$/.test(node.callFrame.url) ||
      !node.callFrame.url;
    if (patch && ownFile) bytes += node.selfSize;
    for (const child of node.children) visit(child, patch);
  })(profile.head, false);
  // Two lists of 500 would be ~4 KB an upsert.
  assert.ok(bytes / frames <= 256, `${bytes / frames} B per upsert`);
  // A late image change abandons a nearly full scratch buffer. The
  // next shorter, reordered update must reuse only its own entries.
  const [host] = scene.added;
  const first = host.get(0);
  const last = host.get(items.length - 1);
  items.at(-1).image = 'b.png';
  set.upsert(items);
  assert.equal(last.image, 'b.png');
  items.at(-1).pos.x += 2;
  items[0].pos.x -= 3;
  set.upsert([items.at(-1), items[0]]);
  assert.equal(host.get(0), first);
  assert.equal(host.get(items.length - 1), last);
  assert.equal(first.position.x, items[0].pos.x);
  assert.equal(last.position.x, items.at(-1).pos.x);
  assert.equal(last.image, 'b.png');
  set.dispose();
});
