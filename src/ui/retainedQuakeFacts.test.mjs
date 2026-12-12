import '../testSupport/registerDom.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertSameNode } from '../testSupport/domAssert.mjs';
import { createPinia } from 'pinia';
import { createApp, nextTick } from 'vue';
import ContextView from './views/ContextView.vue';
import { useEntityCardStore } from './stores/entityCard.js';
import { useDisplayStore } from './stores/display.js';
import { usePanelChromeStore } from './stores/panelChrome.js';
import { contextSearchOpen, contextSearchText } from './contextSearch.js';

// Context with the record's card open; `gone()` drops it from its feed.
async function shownCard(t, layerId, record) {
  t.mock.method(
    globalThis,
    'fetch',
    async () => new Response('', { status: 503 }),
  );
  document.body.replaceChildren();
  let present = true;
  let notify;
  const row = {
    id: layerId,
    name: layerId,
    enabled: true,
    module: {
      getAnalystRecords: () => (present ? [record] : []),
      getContextRecord: (id) => (present && record.id === id ? record : null),
    },
  };
  const manager = {
    layers: new Map([[layerId, row]]),
    isEnabled: () => true,
    getAll: () => [row],
    subscribe(listener) {
      notify = listener;
      return () => {};
    },
  };
  const pinia = createPinia();
  const app = createApp(ContextView).use(pinia);
  const store = useEntityCardStore(pinia);
  const chrome = usePanelChromeStore(pinia);
  const owner = chrome.connect({});
  t.after(() => {
    store.connect(null);
    chrome.detach(owner);
    app.unmount();
  });
  app.mount(document.body.appendChild(document.createElement('div')));
  chrome.publish(owner, 'global-context-panel', { collapsed: false });
  store.connect({ dataManager: () => manager });
  store.publishInspectorRows([row]);
  store.select({ layerId, id: record.id }, { fly: false });
  await nextTick();
  assert.ok(document.querySelector('#entity-card .quake-summary__mag'));
  return {
    store,
    display: useDisplayStore(pinia),
    async gone() {
      present = false;
      notify({ type: 'data' });
      store.pulseInspector();
      await nextTick();
    },
  };
}

async function retainedCard(t, layerId, record) {
  await (await shownCard(t, layerId, record)).gone();
  return document.querySelector('#entity-card');
}

test('retained quake card keeps magnitude and depth', async (t) => {
  const card = await retainedCard(t, 'earthquakes', {
    id: 'q1',
    title: 'Quake one',
    lat: 30.27,
    lon: -97.74,
    magnitude: 4.7,
    depthKm: 18,
    timeMs: Date.now() - 3_600_000,
  });
  assert.equal(card.querySelector('.quake-summary__mag')?.textContent, '4.7');
  assert.match(card.textContent, /18 km/);
});

test('retained fire card keeps its fire power', async (t) => {
  const card = await retainedCard(t, 'local-firms', {
    id: 'FIRE-00001',
    lat: 30.27,
    lon: -97.74,
    frp: 7.5,
    confidence: 0.9,
  });
  assert.match(
    card.querySelector('.fire-summary .quake-summary__mag')?.textContent ?? '',
    /7\.5\s*MW/,
  );
  assert.match(card.textContent, /90%/);
});

test('only an available individual fire with a confirmed position offers a preview', async (t) => {
  const id = 'firms:30.2700:-97.7400:1797043800000:N20';
  const record = { id, key: id, lat: 30.27, lon: -97.74, frp: 50 };
  const { store, display, gone } = await shownCard(t, 'local-firms', record);
  const button = () =>
    document.querySelector('#entity-card [data-fire-preview]');
  let origin;
  const token = display.connect({
    previewFire: (point) => {
      origin = point;
    },
  });
  t.after(() => display.detach(token));
  assert.equal(button(), null);
  display.publishWildfire({});
  await nextTick();
  assert.ok(button());
  button().click();
  assert.deepEqual(origin, { lat: record.lat, lon: record.lon });
  const card = store.card;
  for (const change of [
    { positionUnconfirmed: true },
    { obscured: true },
    { lat: 91 },
    { identity: { ...card.identity, id: 'cell:30:-98' } },
  ]) {
    store.card = { ...card, ...change };
    await nextTick();
    assert.equal(button(), null, JSON.stringify(change));
  }
  store.card = card;
  await nextTick();
  assert.ok(button());
  await gone();
  assert.equal(button(), null);
  assert.match(document.querySelector('#entity-card').textContent, /50\s*MW/);
});

test('the card search finds a quake by its magnitude class and depth band', async (t) => {
  t.after(() => {
    contextSearchOpen.value = false;
    contextSearchText.value = '';
  });
  await shownCard(t, 'earthquakes', {
    id: 'q1',
    title: 'Quake one',
    lat: 30.27,
    lon: -97.74,
    magnitude: 5.4,
    depthKm: 10,
    timeMs: Date.now() - 3_600_000,
    presentation: { severity: 'Moderate', depthBand: 'Shallow' },
  });
  contextSearchOpen.value = true;
  for (const word of ['Shallow', 'Moderate']) {
    contextSearchText.value = word;
    await nextTick();
    assertSameNode(
      document.querySelector('#entity-card .entity-card__no-match'),
      null,
      word,
    );
    assert.match(
      document.querySelector('#entity-card .entity-card__more')?.textContent ??
        '',
      new RegExp(word),
    );
  }
});
