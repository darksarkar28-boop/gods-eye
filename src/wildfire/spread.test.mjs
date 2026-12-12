import test from 'node:test';
import assert from 'node:assert/strict';
import { greatCircleMeters, isGeoPoint } from '../geoDistance.js';
import { readSlope, projectSpread } from './spread.js';
import { createSpreadDrawing } from './rendering.js';

const origin = { lat: 32.1, lon: 179.999 };
const wind = { u: 2, v: 0 };
const real = (ellipsoid) => ({ ellipsoid, source: 'reearth' });
const close = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-5, String(actual));

test('a symmetric DEM batch measures the uphill gradient, including across the antimeridian', async () => {
  const controller = new AbortController();
  const ground = await readSlope(
    {
      async resolveEllipsoidalGround(points, { signal }) {
        assert.equal(signal, controller.signal);
        assert.equal(points.length, 5);
        for (const p of points.slice(1)) {
          assert.ok(isGeoPoint(p));
          close(greatCircleMeters(origin, p), 500);
        }
        assert.ok(points[1].lon < -179.9);
        assert.ok(points[2].lon < origin.lon);
        assert.ok(points[3].lat > origin.lat);
        assert.ok(points[4].lat < origin.lat);
        return [200, 200, 200, 250, 150].map(real);
      },
    },
    origin,
    controller.signal,
  );
  assert.deepEqual(ground, {
    height: 200,
    slope: { east: 0, north: 0.1, grade: 0.1 },
  });
  const flat = projectSpread(origin, wind, null, 6);
  const hillside = projectSpread(origin, wind, ground, 6);
  assert.equal(flat.fire.bearing, 90);
  assert.equal(hillside.fire.bearing, 45);
  assert.ok(hillside.fire.distance > flat.fire.distance);
  assert.deepEqual(hillside.smoke, flat.smoke);
  assert.equal(hillside.smoke.bearing, 90);
  assert.ok(hillside.smoke.ring.some((p) => p.lon < 0));
  assert.equal(hillside.paths[1][0].height, 300);
  assert.equal(hillside.paths[1].at(-1).height, 2800);
});

test('geoid fallbacks and missing samples do not create spurious slopes', async () => {
  for (const bad of [
    undefined,
    real(NaN),
    { ellipsoid: 20, source: 'geoid-fallback' },
  ]) {
    const ground = await readSlope(
      {
        resolveEllipsoidalGround: () => [
          real(400),
          real(510),
          bad,
          real(400),
          real(300),
        ],
      },
      origin,
    );
    assert.equal(ground.slope, null);
    assert.equal(projectSpread(origin, wind, ground, 12).fire.bearing, 90);
  }
});

test('horizons scale both cones and sample raised paths all the way to the tip', () => {
  for (const point of [
    origin,
    { lat: -89.99, lon: -180 },
    { lat: 90, lon: 180 },
  ]) {
    const early = projectSpread(point, wind, null, 6);
    const late = projectSpread(point, wind, null, 24);
    assert.equal(late.fire.distance, early.fire.distance * 4);
    assert.equal(late.smoke.distance, 2 * 86400);
    for (const cone of [late.fire, late.smoke]) {
      assert.ok(cone.ring.every(isGeoPoint));
      close(greatCircleMeters(point, cone.ring[17]), cone.distance);
    }
    for (const path of late.paths) {
      assert.ok(path.every(isGeoPoint));
      assert.ok(path.length > 12);
      close(greatCircleMeters(point, path.at(-1)), late.smoke.distance);
    }
  }
});

test('calm has no artificial north bearing, and terrain can still steer fire', () => {
  const still = { u: 0, v: 0 };
  const calm = projectSpread(origin, still, null, 6);
  assert.equal(calm.fire.bearing, null);
  assert.equal(calm.smoke.bearing, null);
  assert.equal(calm.paths.length, 0);
  assert.equal(calm.fire.ring.length, 64);
  const raised = projectSpread(
    origin,
    still,
    { slope: { east: -0.2, north: 0, grade: 0.2 } },
    6,
  );
  assert.equal(raised.fire.bearing, 270);
  assert.equal(raised.smoke.bearing, null);
});

test('missing or implausible vectors, points and horizons produce no geometry', () => {
  for (const v of [
    null,
    { u: NaN, v: 1 },
    { u: 0, v: Infinity },
    { u: 900, v: 0 },
  ])
    assert.equal(projectSpread(origin, v, null, 6), null);
  for (const h of [5, 25, 6.7, NaN, Infinity, '12'])
    assert.equal(projectSpread(origin, wind, null, h), null);
  assert.equal(projectSpread({ lat: 91, lon: 0 }, wind, null, 6), null);
});

test('renderer reuses non-pickable sets, clears old shapes while loading and releases every set', () => {
  const sets = [];
  const allocate = (spec) => {
    const set = {
      spec,
      set(items) {
        this.items = items;
      },
      dispose() {
        this.disposed = true;
      },
    };
    sets.push(set);
    return set;
  };
  const drawing = createSpreadDrawing({
    shapes: allocate,
    points: allocate,
    lines: allocate,
  });
  drawing.show(origin, projectSpread(origin, wind, null, 12));
  const [fills, lines, trails, points] = sets;
  assert.ok(sets.every((s) => s.spec.pickable === false));
  assert.deepEqual(
    fills.items.map((i) => i.id),
    ['smoke', 'fire'],
  );
  assert.ok(fills.items.every((i) => i.height === 'clampGround'));
  assert.deepEqual(
    lines.items.map((i) => i.style.kind),
    ['dash', 'solid'],
  );
  assert.ok(trails.items.every((i) => i.mode === '3d'));
  assert.equal(trails.items.length, 3);
  assert.equal(points.items.length, 1);
  drawing.show({ lat: 0, lon: 0 }, null);
  assert.equal(sets.length, 4);
  assert.deepEqual(
    sets.map((s) => s.items.length),
    [0, 0, 0, 1],
  );
  drawing.destroy();
  assert.ok(sets.every((s) => s.disposed));
});
