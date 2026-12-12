#!/usr/bin/env node
/**
 * npm run build && node scripts/qa-live-rooms.mjs --check-latency
 * Two isolated browser contexts, the production globe, and its real socket
 * service. No provider credentials or external imagery are required.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import puppeteer from 'puppeteer';
import { preview } from 'vite';

const tile = fs.readFileSync(
  new URL(
    '../node_modules/cesium/Build/Cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg',
    import.meta.url,
  ),
);
const server = await preview({ preview: { host: '127.0.0.1', port: 4188 } });
const base = server.resolvedUrls.local[0];
const errors = [];
let browser;

async function globe() {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  page.on('pageerror', (e) => {
    errors.push(e.message);
    console.error(e);
  });
  await page.setViewport({ width: 1100, height: 760 });
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    const url = new URL(r.url());
    if (url.origin === new URL(base).origin) {
      if (url.pathname === '/api/layer-counts')
        return r.respond({
          contentType: 'application/json',
          body: JSON.stringify({ counts: [], warming: [], now: Date.now() }),
        });
      if (url.pathname.startsWith('/api/'))
        return r.respond({ contentType: 'application/json', body: '{}' });
      return r.continue();
    }
    if (['data:', 'blob:'].includes(url.protocol)) return r.continue();
    if (r.resourceType() === 'image')
      return r.respond({
        contentType: 'image/jpeg',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: tile,
      });
    return r.abort();
  });
  await page.goto(base + '?welcome=0&lang=en', {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForFunction(
    () =>
      window.__gevDrawTool &&
      document.querySelector('#loading-screen.hidden') &&
      document.querySelector('#room-create'),
    { timeout: 90000 },
  );
  await page.evaluate(() => {
    if (
      document.getElementById('utilities-panel').classList.contains('collapsed')
    )
      document
        .querySelector(
          '.panel-collapse-btn[data-collapse-target="utilities-panel"]',
        )
        .click();
    const { viewer } = window.__godsEyeView;
    // Keep software WebGL under the local GPU budget for two globes.
    viewer.resolutionScale = 0.35;
    viewer.camera.cancelFlight();
    viewer.scene.tweens.removeAll();
    viewer.camera.setView({
      destination: viewer.scene.globe.ellipsoid.cartographicToCartesian({
        longitude: 0,
        latitude: 0.6,
        height: 40000,
      }),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    viewer.scene.requestRender();
  });
  await page.waitForSelector('#room-create', { visible: true });
  return page;
}

try {
  browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
    ],
  });
  const a = await globe();
  const b = await globe();
  console.log('Both globes are ready');
  await a.click('#room-create');
  await a.waitForSelector('#room-leave', { timeout: 10000 });
  const code = await a.$eval('#live-room-code', (input) => input.value);
  assert.match(code, /^[a-f0-9]{32}$/);
  await b.$eval(
    '#live-room-code',
    (input, code) => {
      input.value = code;
      input.dispatchEvent(new Event('input'));
    },
    code,
  );
  await b.click('#room-join');
  await a.waitForFunction(() =>
    document.querySelector('.live-room__count')?.textContent.includes('2/50'),
  );
  console.log('Created and joined a room');
  await a.bringToFront();
  // Compare clocks in the same browser, without counting driver round trips.
  await b.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('.room-cursor')) return;
      window.__pointerShown = Date.now();
      observer.disconnect();
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
  await a.evaluate(() => {
    window.addEventListener(
      'pointermove',
      () => {
        window.__pointerMoved = Date.now();
      },
      { capture: true, once: true },
    );
  });
  await a.mouse.move(550, 365);
  await b.waitForSelector('.room-cursor', { timeout: 10000 });
  const pointerMs =
    (await b.evaluate(() => window.__pointerShown)) -
    (await a.evaluate(() => window.__pointerMoved));
  assert.ok(Number.isFinite(pointerMs));
  console.log('Pointer event to second globe DOM in ms', pointerMs);
  for (const page of [a, b]) {
    await page.evaluate(() => {
      window.__godsEyeView.styleManager.setPanelCollapsed(
        'global-context-panel',
        false,
        { persist: false, syncShare: false },
      );
      document.getElementById('context-tab-inspect')?.click();
    });
  }
  await a.waitForSelector('.view-context__pin', { timeout: 15000 });
  await a.$eval('.view-context__pin', (el) => el.click());
  await b.waitForSelector('#context-tab-pinned');
  await b.$eval('#context-tab-pinned', (el) => el.click());
  await b.waitForSelector('.pinned-grid__tile[data-kind="view"]');
  await b.$eval('.pinned-grid__unpin', (el) => el.click());
  await a.waitForFunction(() => !document.querySelector('#context-tab-pinned'));
  console.log('Pinned a view and unpinned it remotely');
  await a.evaluate(async () => {
    const draw = window.__gevDrawTool;
    draw.setActive(true);
    draw.setShape('line');
    draw.addVertex(-0.01, 34.37);
    draw.addVertex(0.01, 34.38);
    await draw.finish();
    draw.setActive(false);
  });
  await b.waitForFunction(() =>
    window.__gevAnnotations.list().some((m) => m.type === 'route'),
  );
  console.log('Shared a line');
  await a.evaluate(() => {
    window.__roomEdits = {};
    const observer = new MutationObserver(() => {
      for (const label of document.querySelectorAll('.gev-anno-text')) {
        const name = label.textContent.match(/Trail \d+/)?.[0];
        if (name) window.__roomEdits[name] ??= Date.now();
      }
    });
    observer.observe(document.querySelector('.gev-screen-whiteboard-svg'), {
      childList: true,
      characterData: true,
      subtree: true,
    });
  });
  const latency = [];
  for (let i = 0; i < 10; i++) {
    const name = 'Trail ' + i;
    const start = await b.evaluate((name) => {
      const engine = window.__gevAnnotations;
      const now = Date.now();
      engine.restyle(engine.list().find((m) => m.type === 'route').id, {
        name,
      });
      return now;
    }, name);
    await a.waitForFunction(
      (name) => window.__roomEdits[name],
      { polling: 20, timeout: 10000 },
      name,
    );
    latency.push(
      (await a.evaluate((name) => window.__roomEdits[name], name)) - start,
    );
  }
  console.log('Drawing rename to second globe SVG in ms', latency);
  // Clear and immediately undo a peer's drawing. The UI reuses its local
  // ID, but the server must see a new drawing owned by the restoring peer.
  const retired = await b.evaluate(() => {
    const engine = window.__gevAnnotations;
    const key = engine.list().find((m) => m.type === 'route').roomKey;
    engine.clear();
    if (!engine.undoClear()) throw new Error('Could not undo the shared clear');
    return key;
  });
  assert.match(retired, /^draw:1\./);
  await a.waitForFunction(
    () => {
      const marks = window.__gevAnnotations.list();
      return (
        marks.length === 1 &&
        marks[0].roomKey?.startsWith('draw:2.') &&
        marks[0].name === 'Trail 9'
      );
    },
    { timeout: 15000 },
  );
  await a.evaluate(() => {
    const engine = window.__gevAnnotations;
    engine.restyle(engine.list()[0].id, { name: 'After undo' });
  });
  await b.waitForFunction(
    () => {
      const marks = window.__gevAnnotations.list();
      return marks.length === 1 && marks[0].name === 'After undo';
    },
    { timeout: 15000 },
  );
  console.log(
    'Undo restored one shared drawing under a fresh key and edits still synced',
  );
  await b.evaluate(() => {
    const off = window.__godsEyeView.dataManager.subscribe((event) => {
      if (
        event.type === 'visibility' &&
        event.layerId === 'directions' &&
        event.enabled
      ) {
        window.__layerChanged = Date.now();
        off();
      }
    });
  });
  const switchStart = await a.evaluate(async () => {
    const now = Date.now();
    await window.__godsEyeView.dataManager.setEnabled('directions', true, {
      origin: 'user',
    });
    return now;
  });
  await b.waitForFunction(() =>
    window.__godsEyeView.dataManager.isEnabled('directions'),
  );
  const layerMs = (await b.evaluate(() => window.__layerChanged)) - switchStart;
  assert.ok(Number.isFinite(layerMs));
  console.log('Layer switch to second globe visibility event in ms', layerMs);
  await b.$eval('#room-leave', (el) => el.click());
  await b.waitForFunction(
    () =>
      window.__gevAnnotations.count() === 0 &&
      !window.__godsEyeView.dataManager.isEnabled('directions'),
  );
  await a.waitForFunction(() =>
    document.querySelector('.live-room__count')?.textContent.includes('1/50'),
  );
  await a.$eval('#room-leave', (el) => el.click());
  assert.deepEqual(errors, []);
  console.log('Leave restored the layer and removed shared drawings');
  const samples = [pointerMs, ...latency, layerMs];
  assert.ok(samples.every((ms) => Number.isFinite(ms) && ms >= 0));
  if (process.argv.includes('--check-latency')) {
    const worst = Math.max(...samples);
    assert.ok(
      worst < 150,
      'Local room updates must stay below 150 ms, observed ' + worst + ' ms',
    );
    console.log(
      'All',
      samples.length,
      'local updates below 150 ms. Maximum in ms',
      worst,
    );
  }
} catch (error) {
  for (const page of (await browser?.pages()) ?? []) {
    console.log(
      await page.evaluate(() => ({
        status: document.querySelector('.live-room__body')?.textContent,
        marks: window.__gevAnnotations
          ?.list()
          .map((m) => [m.type, m.name, m.hidden, m.roomKey]),
        edits: window.__roomEdits,
        layers: window.__godsEyeView?.dataManager.isEnabled('directions'),
        pins: document.querySelector('#context-tab-pinned')?.textContent,
        context: document
          .querySelector('#global-context-panel')
          ?.textContent.slice(0, 300),
      })),
    );
  }
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
