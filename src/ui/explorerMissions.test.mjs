import '../testSupport/registerDom.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp, nextTick } from 'vue';
import { createPinia } from 'pinia';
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
  explorer.connectFly((value) => {
    destination = value;
  });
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
