import '../testSupport/registerDom.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, h, nextTick } from 'vue';
import { createPinia } from 'pinia';
import {
  claimPointer,
  isPointerFree,
  pointerOwner,
  releasePointer,
} from '../data/inputOwnership.js';
import { createWildfireTool } from './controller.js';
import WildfirePreview from '../ui/views/panels/WildfirePreview.vue';
import { useDisplayStore } from '../ui/stores/display.js';

const point = { lat: 35.12, lon: -0.25 };
const wind = {
  u: 4,
  v: 0,
  model: 'ifs',
  validTime: '2026-01-05 12:00 UTC',
  stale: true,
};
function setup(t, overrides = {}) {
  const scene = {
    frames: [],
    drawings: [],
    released: 0,
    sheetClosures: 0,
    clicks: null,
    suppressed: false,
    calls: 0,
  };
  const tool = createWildfireTool({
    closeSheet: () => scene.sheetClosures++,
    input: () => ({
      onPointer(kind, fn, { lease }) {
        assert.equal(kind, 'click');
        assert.ok(lease);
        scene.clicks = fn;
        return () => {
          scene.clicks = null;
        };
      },
      suppressStockClicks() {
        scene.suppressed = true;
        return () => {
          scene.suppressed = false;
        };
      },
    }),
    pick: (pos) => (pos?.x < 0 ? null : point),
    terrain: {
      resolveEllipsoidalGround: async () =>
        [100, 110, 90, 100, 100].map((ellipsoid) => ({
          source: 'reearth',
          ellipsoid,
        })),
    },
    readWind: async () => {
      scene.calls++;
      return wind;
    },
    createDrawing: () => ({
      show: (p, projection) => scene.drawings.push({ p, projection }),
      destroy: () => {
        scene.released++;
      },
    }),
    frameCone: (ring, height) => scene.frames.push({ ring, height }),
    publish: (view) => {
      scene.view = view;
    },
    ...overrides,
  });
  t.after(() => tool.destroy());
  return { scene, tool, ...tool.actions };
}

test('a sky click keeps placement armed, Escape and newer pointer owners restore stock selection', (t) => {
  const { scene, placeWildfire, tool } = setup(t);
  placeWildfire();
  assert.equal(pointerOwner(), 'wildfire');
  assert.equal(scene.suppressed, true);
  scene.clicks({ position: { x: -2, y: 2 } });
  assert.equal(scene.view.missed, true);
  assert.equal(scene.drawings.length, 0);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  assert.ok(isPointerFree());
  assert.equal(scene.suppressed, false);
  assert.equal(scene.clicks, null);
  placeWildfire();
  const other = claimPointer('draw');
  try {
    assert.equal(scene.view.placing, false);
    assert.equal(scene.clicks, null);
    tool.destroy();
    assert.equal(pointerOwner(), 'draw');
  } finally {
    releasePointer(other);
  }
});

test('a test point releases the pointer, changes horizon locally, and can be replaced by a FIRMS location', async (t) => {
  const {
    scene,
    placeWildfire,
    previewFire,
    wildfireHours,
    frameWildfire,
    clearWildfire,
  } = setup(t);
  placeWildfire();
  scene.clicks({ position: { x: 20, y: 30 } });
  assert.ok(isPointerFree());
  assert.equal(scene.view.point.source, 'test');
  assert.equal(scene.sheetClosures, 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(scene.view.grade, 0.02);
  assert.equal(scene.view.speed, 4);
  wildfireHours(24);
  assert.equal(scene.view.hours, 24);
  assert.equal(scene.calls, 1);
  wildfireHours(26);
  assert.equal(scene.view.hours, 24);
  frameWildfire('fire');
  assert.equal(scene.frames[0].height, 100);
  assert.deepEqual(
    scene.frames[0].ring,
    scene.drawings.at(-1).projection.fire.ring,
  );
  const other = { lat: 0, lon: 0 };
  await previewFire(other);
  assert.deepEqual(scene.view.point, { ...other, source: 'firms' });
  assert.equal(scene.sheetClosures, 2);
  assert.equal(scene.calls, 2);
  assert.equal(scene.view.hours, 24);
  clearWildfire();
  assert.equal(scene.view.point, null);
  assert.equal(scene.released, 1);
});

test('abort-insensitive wind cannot overwrite a replacement or draw after reset or teardown', async (t) => {
  const pending = [];
  const { scene, tool, previewFire, refreshWildfire } = setup(t, {
    readWind: (_point, opts) =>
      new Promise((resolve) => pending.push({ ...opts, resolve })),
  });
  const first = previewFire(point);
  const second = previewFire({ lat: 3, lon: 8 });
  assert.equal(pending[0].signal.aborted, true);
  pending[1].resolve(wind);
  await second;
  pending[0].resolve({ ...wind, u: -7 });
  await first;
  assert.equal(scene.view.point.lat, 3);
  assert.equal(scene.view.fire, 90);
  const refreshing = refreshWildfire();
  assert.equal(pending[2].refresh, true);
  window.dispatchEvent(new Event('gev:globe-reset'));
  assert.equal(pending[2].signal.aborted, true);
  pending[2].resolve(wind);
  await refreshing;
  assert.equal(scene.view.point, null);
  const last = previewFire(point);
  tool.destroy();
  assert.ok(pending[3].signal.aborted);
  pending[3].resolve(wind);
  await last;
  assert.equal(scene.view, null);
  assert.equal(scene.released, 2);
  assert.equal(scene.drawings.filter((entry) => !!entry.projection).length, 1);
});

test('missing data requires explicit example wind, refresh switches back to model wind', async (t) => {
  let available = false;
  const { scene, previewFire, exampleWildfire, refreshWildfire } = setup(t, {
    readWind: async () => (available ? wind : null),
    terrain: {
      resolveEllipsoidalGround: async () => {
        throw new Error('offline');
      },
    },
  });
  await previewFire(point);
  assert.equal(scene.view.speed, null);
  assert.equal(scene.drawings.at(-1).projection, null);
  exampleWildfire();
  assert.equal(scene.view.wind.model, 'example');
  assert.equal(scene.view.grade, null);
  assert.equal(scene.view.speed, 5);
  available = true;
  await refreshWildfire();
  assert.equal(scene.view.wind.model, 'ifs');
  assert.equal(
    scene.sheetClosures,
    1,
    'refresh leaves the current sheet alone',
  );
  assert.equal(scene.view.smoke, 90);
  assert.equal(scene.view.wind.stale, true);
});

test('Tools, map center, the forecast legend, slider, zoom controls and clear share one store', async (t) => {
  document.body.replaceChildren();
  const pinia = createPinia();
  const display = useDisplayStore(pinia);
  const { scene, tool } = setup(t, { publish: display.publishWildfire });
  const token = display.connect(tool.actions);
  const app = createApp({ render: () => h(WildfirePreview) }).use(pinia);
  app.mount(document.body.appendChild(document.createElement('div')));
  t.after(() => {
    app.unmount();
    display.detach(token);
  });
  const find = (s) => document.querySelector(s);
  find('#wildfire-place').click();
  await nextTick();
  const panel = find('#wildfire-preview');
  assert.match(panel.textContent, /emergency decisions/);
  panel.querySelector('.ui-button--primary').click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(panel.textContent, /Test point/);
  assert.match(panel.textContent, /ECMWF IFS/);
  assert.match(panel.textContent, /Cached forecast · stale/);
  assert.match(panel.textContent, /Slope · 2%/);
  const slider = find('#wildfire-hours');
  slider.value = '21';
  slider.dispatchEvent(new Event('input'));
  await nextTick();
  assert.equal(display.wildfire.hours, 21);
  assert.equal(panel.querySelector('output').textContent, '+21');
  find('[data-cone="smoke"]').click();
  assert.equal(scene.frames.length, 1);
  const fold = find('#wildfire-preview [data-collapse-target]');
  fold.click();
  await nextTick();
  assert.equal(display.wildfire.collapsed, true);
  assert.ok(!find('#wildfire-hours'));
  assert.match(panel.textContent, /emergency decisions/);
  assert.match(panel.textContent, /Cached forecast · stale/);
  assert.equal(scene.released, 0);
  fold.click();
  await nextTick();
  assert.equal(find('#wildfire-hours').value, '21');
  find('#wildfire-preview [aria-label="Clear"]').click();
  await nextTick();
  assert.ok(!find('#wildfire-preview'));
  assert.equal(scene.released, 1);
});

for (const mode of [
  'ui-clean-view',
  'stories-mode',
  'scene-playback-mode',
  'cockpit-mode',
  'recording-mode',
]) {
  test(
    mode + ' releases the preview and its active pointer together',
    async (t) => {
      const { scene, previewFire, placeWildfire } = setup(t);
      await previewFire(point);
      placeWildfire();
      document.body.classList.add(mode);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        assert.ok(isPointerFree());
        assert.equal(scene.view.point, null);
        assert.equal(scene.released, 1);
      } finally {
        document.body.classList.remove(mode);
      }
    },
  );
}
