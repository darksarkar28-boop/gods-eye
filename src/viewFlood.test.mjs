import assert from 'node:assert/strict';
import test from 'node:test';
import { createFloodStudy, floodOffsets, FLOOD_GRID } from './viewFlood.js';

function fixture(open) {
  const store = {
    connect(actions) {
      this.actions = actions;
      return actions;
    },
    detach(token) {
      assert.equal(this.actions, token);
      this.actions = null;
    },
    publishFlood(value) {
      this.view = value;
    },
  };
  const owner = createFloodStudy({ store, open });
  return { store, owner };
}

function surface(sample) {
  return {
    sample,
    location: { lat: 30, lon: 86 },
    levels: [],
    releases: 0,
    focuses: 0,
    setLevel(level) {
      this.levels.push(level);
    },
    focus() {
      this.focuses++;
    },
    destroy() {
      this.releases++;
    },
  };
}

test('equal-area footprint is centred and handles a missing cell, a ridge and the reference datum', async () => {
  const offsets = floodOffsets();
  assert.equal(offsets.length, 441);
  assert.deepEqual(offsets[220], { east: 0, north: 0 });
  const heights = offsets.map(({ east }) => (east > 0 ? 130 : 100));
  heights[0] = null;
  let fetches = 0;
  const study = surface(() => {
    fetches++;
    return heights;
  });
  const { store, owner } = fixture(() => study);
  const { toggleFlood, setFloodRise, focusFlood } = store.actions;
  await toggleFlood();
  assert.equal(store.view.reference, 100);
  assert.equal(store.view.coverage, 99.8);
  assert.ok(Math.abs(store.view.area - (11 * FLOOD_GRID - 1) / 441) < 1e-10);
  setFloodRise(-10);
  setFloodRise(30);
  setFloodRise(100);
  setFloodRise(NaN);
  assert.deepEqual(study.levels, [101, 100.5, 130, 150]);
  assert.ok(Math.abs(store.view.area - 440 / 441) < 1e-10);
  assert.equal(fetches, 1);
  focusFlood();
  assert.equal(study.focuses, 1);
  toggleFlood();
  owner.destroy();
  assert.equal(study.releases, 1);
  assert.equal(store.view, null);
});

test('recentring, toggling off and disposal discard stale completions', async () => {
  const resolvers = [];
  const studies = [];
  const signals = [];
  const { store, owner } = fixture(() => {
    const study = surface((signal) => {
      signals.push(signal);
      return new Promise((resolve) => resolvers.push(resolve));
    });
    studies.push(study);
    return study;
  });
  const { toggleFlood, recenterFlood, setFloodRise } = store.actions;
  const first = toggleFlood();
  const next = recenterFlood();
  assert.equal(signals[0].aborted, true);
  setFloodRise(7);
  resolvers[1](Array(441).fill(80));
  await next;
  resolvers[0](Array(441).fill(210));
  await first;
  assert.deepEqual(studies[0].levels, []);
  assert.deepEqual(studies[1].levels, [87]);
  const pending = recenterFlood();
  toggleFlood();
  owner.destroy();
  resolvers[2](Array(441).fill(50));
  await pending;
  assert.equal(store.view, null);
  assert.deepEqual(
    studies.map((s) => s.releases),
    [1, 1, 1],
  );
});

test('sky, missing centre, tile failure and unsupported renderers have explicit empty states', async () => {
  for (const [open, status] of [
    [() => null, 'no-centre'],
    [() => surface(() => Array(441).fill(null)), 'no-height'],
    [() => surface(() => Promise.reject(Error('offline'))), 'no-height'],
  ]) {
    const { store, owner } = fixture(open);
    await store.actions.toggleFlood();
    assert.equal(store.view.status, status);
    assert.equal(store.view.reference, null);
    assert.equal(store.view.coverage, 0);
    owner.destroy();
  }
  const { store, owner } = fixture(null);
  assert.equal(store.actions, undefined);
  owner.destroy();
});

test('a scene-mode change invalidates the study and allows recentering in 3D', async () => {
  let changeMode;
  const study = surface(() => Array(441).fill(10));
  const { store, owner } = fixture((invalidate) => {
    changeMode = invalidate;
    return study;
  });
  await store.actions.toggleFlood();
  changeMode();
  assert.equal(store.view.status, 'no-centre');
  assert.equal(study.releases, 1);
  await store.actions.recenterFlood();
  assert.equal(store.view.status, 'ready');
  owner.destroy();
});

test('all 100 slider positions match a direct area calculation without resampling or redundant level changes', async () => {
  const offsets = floodOffsets();
  const samples = offsets.map((_, i) =>
    i % 9 === 0 ? null : 24 + ((i * 37) % 105) / 2,
  );
  samples[220] = 24;
  let calls = 0;
  const study = surface(() => {
    calls++;
    return samples;
  });
  const { store, owner } = fixture(() => study);
  await store.actions.toggleFlood();
  for (let step = 100; step >= 1; step--) {
    const rise = step / 2;
    store.actions.setFloodRise(rise);
    store.actions.setFloodRise(rise + 0.01);
    const wet = samples.filter(
      (h) => Number.isFinite(h) && h <= 24 + rise,
    ).length;
    assert.ok(Math.abs(store.view.area - wet / 441) < 1e-10);
    assert.equal(study.levels.at(-1), 24 + rise);
  }
  assert.equal(study.levels.length, 101);
  assert.equal(calls, 1);
  owner.destroy();
});

test('a truncated grid never treats another cell as the reference elevation', async () => {
  const study = surface(() => Array(440).fill(20));
  const { store, owner } = fixture(() => study);
  await store.actions.toggleFlood();
  assert.equal(store.view.status, 'no-height');
  assert.equal(store.view.coverage, 0);
  assert.equal(study.releases, 1);
  assert.deepEqual(study.levels, []);
  owner.destroy();
});
