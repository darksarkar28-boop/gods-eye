import assert from 'node:assert/strict';
import { test } from 'node:test';

import { bindRenderer } from './render/rendererOf.js';
import { createStubRenderer } from './render/stub/index.js';
import { provideIcrfToFixed } from './sky/icrf.js';
import { worldClock } from './time/worldClock.js';
import { viewerSkyTime } from './time/viewerClock.js';
import { createViewSky } from './viewSky.js';

function setup(saved = new Map()) {
  const renderer = createStubRenderer();
  const host = {};
  const unbind = bindRenderer(host, renderer);
  const published = [];
  const owners = [];
  const store = {
    publishSky: (view) => published.push(view),
    connect: (actions) => (owners.push(actions), actions),
    detach: (token) => owners.splice(owners.indexOf(token), 1),
  };
  const storage = {
    getItem: (k) => saved.get(k) ?? null,
    setItem: (k, v) => saved.set(k, v),
  };
  const act = (name, ...args) => owners.at(-1)?.[name](...args);
  const sky = createViewSky(host, { store, storage });
  return {
    renderer,
    host,
    published,
    owners,
    act,
    saved,
    sky,
    done() {
      sky.destroy();
      unbind();
      renderer.destroy();
    },
  };
}

test('the Sky group shows the renderer’s sky, untouched until the user sets it', () => {
  const s = setup();
  const before = s.renderer.globe.sky.get();
  const shown = s.published.at(-1);
  assert.equal(shown.switches.atmosphere, before.atmosphere);
  assert.equal(shown.switches.lighting, before.lighting);
  assert.equal(shown.milkyWay, Math.round(before.milkyWay * 100));
  assert.equal(s.saved.size, 0, 'nothing saved before a change');
  s.done();
});

test('a switch or the Milky Way slider sets the sky, shows it and is kept for the next visit', () => {
  const s = setup();
  s.act('setSkySwitch', 'lighting', true);
  s.act('setSkySwitch', 'stars', false);
  s.act('setSkyMilkyWay', 40);
  const sky = s.renderer.globe.sky.get();
  assert.equal(sky.lighting, true);
  assert.equal(sky.stars, false);
  assert.equal(sky.milkyWay, 0.4);
  const shown = s.published.at(-1);
  assert.equal(shown.switches.lighting, true);
  assert.equal(shown.switches.stars, false);
  assert.equal(shown.milkyWay, 40);
  s.act('setSkySwitch', 'fog', false);
  assert.equal(
    s.renderer.globe.sky.get().fog,
    sky.fog,
    'fog is not a panel switch',
  );
  s.act('setSkyMilkyWay', 'x');
  assert.equal(
    s.renderer.globe.sky.get().milkyWay,
    0.4,
    'a bad value changes nothing',
  );
  const saved = s.saved;
  s.done();

  const next = setup(saved);
  const again = next.renderer.globe.sky.get();
  assert.equal(again.lighting, true);
  assert.equal(again.stars, false);
  assert.equal(again.milkyWay, 0.4);
  next.done();
});

test('destroy hides the group and stops answering its controls', () => {
  const s = setup();
  s.done();
  assert.equal(s.published.at(-1), null);
  assert.equal(s.owners.length, 0);
});

test('preview scrubs only this sky and restores the current replay on close or teardown', (t) => {
  const s = setup();
  const initialLighting = s.renderer.globe.sky.get().lighting;
  const replay = Date.parse('2026-06-17T12:15:32Z');
  t.after(() => worldClock.goLive());
  worldClock.seek(replay);
  s.act('toggleSunStudy');
  assert.equal(s.published.at(-1).study.time, '12:15');
  s.act('setSunStudyTime', '2024-02-29', 1439);
  const at = Date.parse('2024-02-29T23:59Z');
  assert.equal(viewerSkyTime(s.host), at);
  assert.equal(viewerSkyTime({}), replay);
  s.act('setSunStudyTime', '2024-02-30', 0);
  assert.equal(viewerSkyTime(s.host), at);
  worldClock.seek(replay + 60000);
  assert.equal(viewerSkyTime(s.host), at);
  s.act('toggleSunStudy');
  assert.equal(s.published.at(-1).study, null);
  assert.equal(viewerSkyTime(s.host), replay + 60000);
  s.act('toggleSunStudy');
  s.done();
  assert.equal(s.renderer.globe.sky.get().lighting, initialLighting);
  assert.equal(viewerSkyTime(s.host), replay + 60000);
  assert.equal(s.saved.size, 0);
});

test('teardown after scrubbing restores replay once without publishing twice', (t) => {
  const s = setup();
  t.after(() => worldClock.goLive());
  const replay = Date.parse('2026-12-21T01:02:03Z');
  worldClock.seek(replay);
  s.act('toggleSunStudy');
  s.act('setSunStudyTime', '2026-06-21', 1439);
  s.sky.destroy();
  assert.equal(viewerSkyTime(s.host), replay);
  const count = s.published.length;
  s.sky.destroy();
  assert.equal(s.published.length, count);
  assert.equal(s.owners.length, 0);
  s.done();
});

test('a stationary sun study updates once when precise rotation arrives and detaches on close', (t) => {
  const s = setup();
  t.after(() => {
    provideIcrfToFixed(null);
    s.done();
  });
  const when = Date.parse('2026-03-20T06:12:00Z');
  let ready = false;
  provideIcrfToFixed((ms) =>
    ready && ms === when
      ? {
          x: { x: 1, y: 0, z: 0 },
          y: { x: 0, y: 1, z: 0 },
          z: { x: 0, y: 0, z: 1 },
        }
      : null,
  );
  s.act('toggleSunStudy');
  s.act('setSunStudyTime', '2026-03-20', 372);
  s.renderer.frame.renderNow();
  const fallback = s.published.at(-1).study.angles;
  assert.ok(fallback);
  const count = s.published.length;
  ready = true;
  s.renderer.frame.renderNow();
  assert.notDeepEqual(s.published.at(-1).study.angles, fallback);
  s.renderer.frame.renderNow();
  assert.equal(s.published.length, count + 1);
  ready = false;
  s.act('setSunStudyTime', '2026-03-20', 373);
  s.act('setSunStudyTime', '2026-03-20', 372);
  s.act('toggleSunStudy');
  const closed = s.published.length;
  ready = true;
  s.renderer.frame.renderNow();
  assert.equal(s.published.length, closed);
});
