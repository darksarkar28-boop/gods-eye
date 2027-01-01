import '../testSupport/registerDom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp, nextTick } from 'vue';
import { createPinia } from 'pinia';
import { DAY_MS, missionForDay } from '../explorer/missions.js';
import ExplorerMissions from './views/panels/ExplorerMissions.vue';
import WelcomeView from './views/WelcomeView.vue';
import { useFirstRunStore } from './stores/firstRun.js';
import { EXPLORER_STORAGE_KEY, useExplorerStore } from './stores/explorer.js';

test('a new visitor can complete the daily mission in welcome, save it and fly to its place', async (t) => {
  localStorage.clear();
  document.body.replaceChildren();
  const pinia = createPinia();
  const explorer = useExplorerStore(pinia);
  const welcome = useFirstRunStore(pinia);
  const choices = [];
  welcome.publish({ shown: true, visible: true, removed: false });
  welcome.connect({
    choose: (value) => choices.push(value),
    refreshLayout() {},
  });
  let destination;
  const app = createApp(WelcomeView).use(pinia);
  app.mount(document.body.appendChild(document.createElement('div')));
  t.after(() => {
    app.unmount();
    localStorage.clear();
  });
  const answers = document.querySelectorAll('.explorer__answers button');
  answers[(explorer.mission.answer + 1) % answers.length].click();
  await nextTick();
  assert.match(
    document.querySelector('.explorer__result').textContent,
    /Try another answer/,
  );
  assert.equal(localStorage.getItem(EXPLORER_STORAGE_KEY), null);
  answers[explorer.mission.answer].click();
  await nextTick();
  assert.equal(explorer.profile.completed.length, 1);
  assert.equal(
    JSON.parse(localStorage.getItem(EXPLORER_STORAGE_KEY)).completed[0],
    explorer.mission.id,
  );
  assert.equal(
    useExplorerStore(createPinia()).profile.completed[0],
    explorer.mission.id,
  );
  // A late navigation binding must not dismiss Welcome or lose the score.
  document.querySelector('.explorer__fly').click();
  await nextTick();
  assert.deepEqual(choices, []);
  assert.match(document.body.textContent, /The globe is not ready yet/);
  answers[explorer.mission.answer].click();
  await nextTick();
  assert.equal(explorer.profile.completed.length, 1);
  assert.equal(explorer.streak, 1);
  explorer.connectFly((value) => {
    destination = value;
  });
  document.querySelector('.explorer__fly').click();
  assert.deepEqual(destination, explorer.mission.destination);
  assert.deepEqual(choices, ['explore']);
});

test('blocked storage keeps progress in memory and reports that it could not be saved', () => {
  const descriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    'localStorage',
  );
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('blocked');
    },
  });
  try {
    const store = useExplorerStore(createPinia());
    assert.equal(store.answer(store.mission.answer), true);
    assert.equal(store.profile.completed.length, 1);
    assert.equal(store.storageAvailable, false);
  } finally {
    Object.defineProperty(globalThis, 'localStorage', descriptor);
  }
});

test('a storage event merges another tab and respects a user clearing progress', () => {
  localStorage.clear();
  const a = useExplorerStore(createPinia());
  const b = useExplorerStore(createPinia());
  a.select('fuji');
  a.answer(a.mission.answer);
  b.select('reef');
  b.answer(b.mission.answer);
  a.syncStorage({
    key: EXPLORER_STORAGE_KEY,
    newValue: localStorage.getItem(EXPLORER_STORAGE_KEY),
  });
  assert.deepEqual(a.profile.completed, ['fuji', 'reef']);
  a.syncStorage({ key: null, newValue: null, storageArea: sessionStorage });
  assert.deepEqual(a.profile.completed, ['fuji', 'reef']);
  localStorage.removeItem(EXPLORER_STORAGE_KEY);
  a.syncStorage({ key: EXPLORER_STORAGE_KEY, newValue: null });
  assert.deepEqual(a.profile.completed, []);
  assert.equal(localStorage.getItem(EXPLORER_STORAGE_KEY), null);
});

function panel(t, pinia, compact = false) {
  const host = document.body.appendChild(document.createElement('div'));
  const app = createApp(ExplorerMissions, { compact }).use(pinia);
  app.mount(host);
  const close = () => {
    if (!host.isConnected) return;
    app.unmount();
    host.remove();
  };
  t.after(close);
  return { host, close };
}

test('a midnight click cannot score the new daily question, even before Vue repaints', async (t) => {
  localStorage.clear();
  t.after(() => localStorage.clear());
  let now = DAY_MS - 1;
  t.mock.method(Date, 'now', () => now);
  const pinia = createPinia();
  const store = useExplorerStore(pinia);
  const { host } = panel(t, pinia, true);
  const buttons = () => host.querySelectorAll('.explorer__answers button');
  assert.match(host.querySelector('h4').textContent, /Mount Fuji/);
  const wrong = buttons()[missionForDay(1).answer];
  assert.equal(wrong.textContent.trim(), 'Iceland');
  now++;
  wrong.click();
  await nextTick();
  assert.match(host.querySelector('h4').textContent, /Grand Canyon/);
  assert.equal(store.result, null);
  assert.deepEqual(store.profile.completed, []);
  assert.equal(localStorage.getItem(EXPLORER_STORAGE_KEY), null);

  // The clock may also have advanced before the old buttons are replaced.
  const stale = buttons()[missionForDay(2).answer];
  now += DAY_MS;
  store.refresh();
  stale.click();
  await nextTick();
  assert.equal(store.result, null);
  assert.equal(store.streak, 0);
  assert.equal(store.dailyDone, false);
  assert.equal(localStorage.getItem(EXPLORER_STORAGE_KEY), null);
  buttons()[missionForDay(2).answer].click();
  await nextTick();
  assert.equal(store.dailyDone, true);
  assert.equal(store.streak, 1);
  assert.deepEqual(store.profile.completed, ['reef']);
  assert.match(host.textContent, /Completed today/);
  const fly = t.mock.fn();
  store.connectFly(fly);
  now += DAY_MS;
  assert.equal(store.showOnGlobe(), false);
  assert.equal(fly.mock.callCount(), 0);
});

test('a stale daily action is rejected after a full rotation, but a selected place stays available', (t) => {
  localStorage.clear();
  t.after(() => localStorage.clear());
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const store = useExplorerStore(createPinia());
  const first = store.mission;
  now += 6 * DAY_MS;
  assert.equal(store.answer(first.answer), false);
  assert.equal(store.mission.id, first.id);
  assert.equal(store.streak, 0);
  store.select('reef');
  now += DAY_MS;
  assert.equal(store.answer(store.mission.answer), true);
  assert.deepEqual(store.profile.completed, ['reef']);
  assert.equal(store.dailyDone, false);
});

test('one UTC timer and one set of listeners serve Welcome and Tools until the final detach', (t) => {
  let now = DAY_MS - 120;
  t.mock.method(Date, 'now', () => now);
  const store = useExplorerStore(createPinia());
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    timers.set(fn, delay);
    return fn;
  });
  t.mock.method(globalThis, 'clearTimeout', (id) => timers.delete(id));
  const add = t.mock.method(window, 'addEventListener');
  const remove = t.mock.method(window, 'removeEventListener');
  const docAdd = t.mock.method(document, 'addEventListener');
  const docRemove = t.mock.method(document, 'removeEventListener');
  const offWelcome = store.attach();
  const offTools = store.attach();
  assert.deepEqual([...timers.values()], [120]);
  const [tick] = timers.keys();
  now += 120;
  tick();
  assert.equal(store.mission.id, 'canyon');
  assert.deepEqual([...timers.values()], [DAY_MS]);
  offWelcome();
  now += 2 * DAY_MS + 1;
  window.dispatchEvent(new window.Event('pageshow'));
  assert.equal(store.mission.id, missionForDay(3).id);
  assert.deepEqual([...timers.values()], [DAY_MS - 1]);
  now += DAY_MS;
  document.dispatchEvent(new window.Event('visibilitychange'));
  assert.equal(store.day, 4);
  offTools();
  assert.equal(timers.size, 0);
  for (const [name, start, stop] of [
    ['storage', add, remove],
    ['pageshow', add, remove],
    ['visibilitychange', docAdd, docRemove],
  ]) {
    const listeners = (spy) =>
      spy.mock.calls
        .filter((call) => call.arguments[0] === name)
        .map((call) => call.arguments[1]);
    assert.equal(listeners(start).length, 1);
    assert.deepEqual(listeners(stop), listeners(start));
  }
});

test('closing Welcome leaves a live Tools panel, with saved completions and streak badges on return', async (t) => {
  localStorage.clear();
  t.after(() => localStorage.clear());
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const pinia = createPinia();
  const store = useExplorerStore(pinia);
  const welcome = panel(t, pinia, true);
  const tools = panel(t, pinia);
  welcome.close();
  const incoming = JSON.stringify({ completed: ['iguazu'] });
  localStorage.setItem(EXPLORER_STORAGE_KEY, incoming);
  window.dispatchEvent(
    new window.StorageEvent('storage', {
      key: EXPLORER_STORAGE_KEY,
      newValue: incoming,
    }),
  );
  await nextTick();
  assert.deepEqual(store.profile.completed, ['iguazu']);
  assert.match(
    tools.host.querySelector('.explorer__missions').textContent,
    /Iguazú Falls.*Done/,
  );
  for (let day = 0; day < 7; day++) {
    now = day * DAY_MS;
    document.dispatchEvent(new window.Event('visibilitychange'));
    await nextTick();
    const correct = tools.host.querySelectorAll('.explorer__answers button')[
      missionForDay(day).answer
    ];
    correct.click();
    correct.click();
    assert.equal(store.streak, day + 1);
  }
  tools.close();
  const reloaded = panel(t, createPinia());
  const badges = () =>
    [...reloaded.host.querySelectorAll('.explorer__profile li')].map(
      (node) => node.textContent,
    );
  assert.deepEqual(badges(), [
    'First discovery',
    'World explorer',
    'Three-day streak',
    'Seven-day streak',
  ]);
  assert.match(reloaded.host.textContent, /Daily streak 7/);
  now += 2 * DAY_MS;
  document.dispatchEvent(new window.Event('visibilitychange'));
  await nextTick();
  assert.match(reloaded.host.textContent, /Daily streak 0/);
  assert.equal(badges().length, 4);
});

test('overlapping tab writes converge and out-of-order storage events cannot undo a clear', (t) => {
  localStorage.clear();
  t.after(() => localStorage.clear());
  const a = useExplorerStore(createPinia());
  const b = useExplorerStore(createPinia());
  a.select('fuji');
  a.answer(a.mission.answer);
  const key = EXPLORER_STORAGE_KEY;
  const first = localStorage.getItem(key);
  // B read the old snapshot before A committed. Deliver the events only
  // after the last writer replaced A's value.
  const second = JSON.stringify({ completed: ['reef'] });
  b.profile = JSON.parse(second);
  localStorage.setItem(key, second);
  b.syncStorage({ key, newValue: first });
  a.syncStorage({ key, newValue: second });
  b.syncStorage({ key, newValue: localStorage.getItem(key) });
  assert.deepEqual(a.profile.completed, ['fuji', 'reef']);
  assert.deepEqual(b.profile, a.profile);
  assert.deepEqual(JSON.parse(localStorage.getItem(key)), a.profile);
  localStorage.removeItem(key);
  a.syncStorage({ key, newValue: second });
  assert.equal(localStorage.getItem(key), null);
  assert.deepEqual(a.profile.completed, []);
  localStorage.setItem(key, second);
  b.syncStorage({ key, newValue: null });
  assert.deepEqual(b.profile.completed, ['reef']);
});
