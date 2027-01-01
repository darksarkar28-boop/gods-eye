import assert from 'node:assert/strict';
import test from 'node:test';
import * as C from 'cesium';
import { openFloodSurface } from './floodSurface.js';

function fixture() {
  const anchor = C.Cartesian3.fromDegrees(179.999, 71, 32);
  const globe = {
    show: true,
    pick: () => anchor,
    ellipsoid: C.Ellipsoid.WGS84,
    depthTestAgainstTerrain: false,
  };
  const scene = {
    mode: C.SceneMode.SCENE3D,
    globe,
    terrainProvider: new C.EllipsoidTerrainProvider(),
    primitives: new C.PrimitiveCollection(),
    requestRender() {},
  };
  const viewer = {
    scene,
    canvas: { clientWidth: 256, clientHeight: 192 },
    camera: { getPickRay: () => ({}), pickEllipsoid: () => null },
  };
  return { viewer, scene, globe };
}

test('flat fallback supplies no observed heights and sky has no footprint', async () => {
  const { viewer, globe, scene } = fixture();
  const study = openFloodSurface(viewer, {});
  assert.ok(Math.abs(study.location.lon - 179.999) < 1e-9);
  assert.deepEqual(
    await study.sample(new AbortController().signal),
    Array(441).fill(null),
  );
  study.destroy();
  globe.pick = () => null;
  assert.equal(openFloodSurface(viewer, {}), null);
  scene.mode = C.SceneMode.SCENE2D;
  assert.equal(openFloodSurface(viewer, {}), null);
});

test('resident terrain without provider availability is sampled across the antimeridian', async () => {
  const { viewer, globe, scene } = fixture();
  scene.terrainProvider = { availability: undefined };
  const longitudes = [];
  globe.getHeight = (p) => {
    longitudes.push(p.longitude);
    return 32;
  };
  const study = openFloodSurface(viewer, {});
  const heights = await study.sample(new AbortController().signal);
  assert.equal(heights.length, 441);
  assert.ok(Math.abs(heights[220] - 32) < 1e-6);
  assert.ok(Math.min(...longitudes) < -3 && Math.max(...longitudes) > 3);
  assert.ok(heights.every((h) => Math.abs(h - 32) < 0.05));
  study.destroy();
});

test('Columbus view cannot open a study and cancelled sampling makes no terrain queries', async () => {
  const { viewer, globe, scene } = fixture();
  scene.mode = C.SceneMode.COLUMBUS_VIEW;
  assert.equal(openFloodSurface(viewer, {}), null);
  scene.mode = C.SceneMode.SCENE3D;
  scene.terrainProvider = { availability: undefined };
  let requests = 0;
  globe.getHeight = () => {
    requests++;
    return 30;
  };
  const study = openFloodSurface(viewer, {});
  await assert.rejects(study.sample(AbortSignal.abort()), {
    name: 'AbortError',
  });
  assert.equal(requests, 0);
  study.destroy();
});
