#!/usr/bin/env node
/**
 * Run after npm run build. By default all inputs use local fixtures.
 * With --live, requests for FIRMS, wind and heights go through the real
 * preview server (set FIRMS_MAP_KEY or FIRMS_PUBLIC_MODIS=1). Basemap
 * imagery and unrelated endpoints stay isolated in both modes.
 */
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import puppeteer from 'puppeteer';
import { preview } from 'vite';

const live = process.argv.includes('--live');
const tile = readFileSync(
  new URL(
    '../node_modules/cesium/Build/Cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg',
    import.meta.url,
  ),
);
const server = await preview({ preview: { host: '127.0.0.1', port: 4189 } });
const url = server.resolvedUrls.local[0];
let windRequests = 0;
let unavailable = false;
let stale = false;
let missingTerrain = false;
const errors = [];
let browser;
let page;
const shot = async (name) => {
  if (!page || !process.env.GEV_QA_SHOTS) return;
  mkdirSync('qa-shots', { recursive: true });
  await page.screenshot({ path: 'qa-shots/wildfire-' + name + '.png' });
};

function serve(req) {
  const target = new URL(req.url());
  if (['data:', 'blob:'].includes(target.protocol)) return req.continue();
  if (target.origin !== new URL(url).origin) {
    if (req.resourceType() === 'image')
      return req.respond({
        contentType: 'image/jpeg',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: tile,
      });
    return req.abort();
  }
  const json = (data) =>
    req.respond({
      contentType: 'application/json',
      body: JSON.stringify(data),
    });
  const path = target.pathname;
  if (
    live &&
    (path === '/api/firms' ||
      path === '/api/firms/status' ||
      path.startsWith('/api/wind/') ||
      path === '/api/terrain/heights')
  ) {
    return req.continue();
  }
  if (path === '/api/layer-counts')
    return json({ counts: [], warming: [], now: Date.now() });
  if (path === '/api/wind/manifest') {
    windRequests++;
    if (unavailable) return json({ unavailable: true });
    return json({
      model: 'gfs',
      stale,
      grid: { nx: 2, ny: 2, lo1: 0, la1: 90, dx: 180, dy: 180 },
      gridUrl: '/api/wind/grid/gfs-fixture.bin?model=gfs',
      cycle: { validIso: '2026-10-01T06:00:00Z' },
    });
  }
  if (path === '/api/wind/grid/gfs-fixture.bin')
    return req.respond({
      contentType: 'application/octet-stream',
      body: Buffer.from(
        new Float32Array(
          stale ? [0, 0, 0, 0, -4, -4, -4, -4] : [2, 2, 2, 2, 0, 0, 0, 0],
        ).buffer,
      ),
    });
  if (path === '/api/terrain/heights') {
    const points = target.searchParams.get('points').split(';');
    if (missingTerrain) return json({ results: points.map(() => null) });
    return json({
      results: points.map((pair) => ({
        ellipsoid: 200 + (Number(pair.split(',')[1]) - 34.38) * 11120,
      })),
    });
  }
  if (path === '/api/firms') {
    const time = new Date(Date.now() - 300000).toISOString();
    return json({
      fetchedAt: Date.now(),
      count: 1,
      fires: [
        {
          lat: 34.38,
          lon: 0.04,
          frp: 300,
          confidence: 'h',
          instrument: 'VIIRS',
          satellite: 'N20',
          acqDate: time.slice(0, 10),
          acqTime: time.slice(11, 16).replace(':', ''),
        },
      ],
    });
  }
  if (path.startsWith('/api/')) return json({});
  return req.continue();
}
const click = (selector) => page.click(selector);
const waitText = (text) =>
  page.waitForFunction(
    (expected) =>
      document
        .querySelector('#wildfire-preview')
        ?.textContent.includes(expected),
    { timeout: live ? 65000 : 30000 },
    text,
  );
const clear = async () => {
  await click('#wildfire-preview [aria-label="Clear"]');
  await page.waitForSelector('#wildfire-preview', { hidden: true });
};

async function verifyLiveDetection() {
  const status = await (await fetch(new URL('api/firms/status', url))).json();
  assert.ok(
    status.hasKey || status.publicModis,
    'Set FIRMS_MAP_KEY or FIRMS_PUBLIC_MODIS=1',
  );
  const stats = await page.evaluate(async () => {
    const { dataManager } = window.__godsEyeView;
    await dataManager.setEnabled('local-firms', true);
    const fires = dataManager.layers.get('local-firms').module;
    return fires.getStats();
  });
  assert.equal(stats.stale, false);
  assert.ok(
    stats.count > 0 && !stats.error && stats.at == null,
    JSON.stringify(stats),
  );
  console.log(
    'FIRMS',
    status.publicModis ? 'public MODIS' : 'Area API',
    stats.count,
    'detections',
  );
  await page.evaluate(() => {
    const { dataManager, viewer } = window.__godsEyeView;
    const { longitude, latitude } = dataManager.layers
      .get('local-firms')
      .module.getStrongestFire();
    viewer.camera.cancelFlight();
    viewer.scene.tweens.removeAll();
    viewer.camera.setView({
      destination: viewer.scene.globe.ellipsoid.cartographicToCartesian({
        longitude: (longitude * Math.PI) / 180,
        latitude: (latitude * Math.PI) / 180,
        height: 60000,
      }),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    viewer.scene.requestRender();
  });
  // Use the same accessible action as a keyboard user, never a generated ID.
  const action = await page.waitForFunction(
    () => {
      window.__godsEyeView.viewer.scene.requestRender();
      return [
        ...document.querySelectorAll('#world-overlay-action-list button'),
      ].find((b) => b.dataset.overlayActionKey?.startsWith('firms\u0000'));
    },
    { timeout: 45000, polling: 200 },
  );
  await action.evaluate((b) => b.click());
  await page.waitForSelector('[data-fire-preview]', {
    visible: true,
    timeout: 30000,
  });
  const selection = () =>
    page.evaluate(() =>
      window.__godsEyeView.dataManager.layers
        .get('local-firms')
        .module.getSelectedInfo(),
    );
  const fire = await selection();
  assert.match(fire.id, /^firms:/);
  assert.ok(
    fire.observedAt &&
      Date.now() - fire.observedAt < 86400000 &&
      fire.observedAt <= Date.now(),
  );
  console.log(
    'Selected',
    fire.id,
    new Date(fire.observedAt).toISOString(),
    fire.source,
  );
  await click('[data-fire-preview]');
  await waitText('Fire detection');
  for (const coordinate of [fire.latitude, fire.longitude]) {
    await waitText(coordinate.toFixed(3) + '°');
  }
  await waitText('GFS forecast');
  await waitText('Slope ·');
  const inputText = () =>
    page.$eval('#wildfire-preview [role="status"]', (e) => e.innerText);
  const freshReading = async () => {
    const reading = await inputText();
    assert.doesNotMatch(reading, /stale|Example|unavailable/i);
    assert.match(reading, /Steady wind.*m\/s/);
    assert.match(reading, /Slope · [\d.]+%/);
    assert.equal(
      await page.$$eval('.wf-cones [data-cone]', (buttons) => buttons.length),
      2,
    );
    console.log(reading.replaceAll('\n', ' '));
  };
  await freshReading();
  await waitText('+6');
  await page.focus('#wildfire-hours');
  await page.keyboard.press('End');
  await waitText('+24');
  await shot('live');
  await page.evaluate(() =>
    window.__godsEyeView.dataManager.layers
      .get('wind')
      .module.setParams({ model: 'ifs' }),
  );
  await click('.wf-controls button:last-child');
  await waitText('ECMWF IFS forecast');
  await freshReading();
  await waitText('+24');
  await waitText('Illustration only');
  await clear();
  assert.equal(
    (await selection())?.id,
    fire.id,
    'clearing the preview preserves the selected detection',
  );
  assert.ok(await page.$('[data-fire-preview]'));
  console.log(
    'Live card, measured slope, GFS to IFS refresh, horizon and cleanup passed',
  );
}

try {
  browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-gl=angle',
      '--use-angle=swiftshader',
      '--enable-unsafe-swiftshader',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
    ],
  });
  page = await browser.newPage();
  page.on('pageerror', (error) => {
    errors.push(error.message);
    console.error(error);
  });
  await page.setViewport({ width: 1440, height: 900 });
  await page.setRequestInterception(true);
  page.on('request', serve);
  await page.goto(url + '?welcome=0&lang=en', {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await page.waitForFunction(
    () =>
      window.__godsEyeView?.dataManager &&
      document.querySelector('#loading-screen.hidden'),
    { timeout: 90000 },
  );
  console.log('Production globe ready');
  await page.evaluate(() => {
    const { viewer } = window.__godsEyeView;
    viewer.resolutionScale = 0.5;
    viewer.targetFrameRate = 12;
    viewer.camera.cancelFlight();
    viewer.scene.tweens.removeAll();
    viewer.camera.setView({
      destination: viewer.scene.globe.ellipsoid.cartographicToCartesian({
        longitude: 0,
        latitude: 0.6,
        height: 28000,
      }),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    viewer.scene.requestRender();
    document.querySelector('#hPop .tbtn:not(.solid)')?.click();
    document
      .querySelector(
        '#utilities-panel.collapsed [data-collapse-target="utilities-panel"]',
      )
      ?.click();
  });
  if (live) await verifyLiveDetection();
  else await verifyFixtures();
  assert.deepEqual(errors, []);
} catch (error) {
  console.error(
    await page
      ?.evaluate(() => document.querySelector('#wildfire-preview')?.innerText)
      .catch(() => null),
  );
  await shot('failure').catch(() => {});
  throw error;
} finally {
  await browser?.close();
  await server.close();
}

async function verifyFixtures() {
  await page.waitForSelector('#wildfire-place', { visible: true });
  await click('#wildfire-place');
  await waitText('Select a point');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#wildfire-preview', { hidden: true });
  await click('#wildfire-place');
  await waitText('Select a point');
  await page.mouse.click(655, 550);
  await waitText('GFS forecast');
  await waitText('Slope · 10%');
  await waitText('Test point');
  assert.match(
    await page.$eval('[data-cone="fire"]', (e) => e.innerText),
    /45°/,
  );
  assert.match(
    await page.$eval('[data-cone="smoke"]', (e) => e.innerText),
    /90°/,
  );
  console.log('Globe click, slope and wind passed');
  const before = windRequests;
  await page.focus('#wildfire-hours');
  await page.keyboard.press('End');
  await waitText('+24');
  assert.equal(windRequests, before, 'scrubbing must reuse the wind reading');
  await click('[data-cone="fire"]');
  await page.waitForFunction(
    () =>
      window.__godsEyeView.viewer.camera.positionCartographic.height < 24000,
  );
  await shot('fire');
  await click('[data-cone="smoke"]');
  await page.waitForFunction(
    () =>
      window.__godsEyeView.viewer.camera.positionCartographic.height > 80000,
  );
  const toggle = '#wildfire-preview [data-collapse-target]';
  await click(toggle);
  await page.waitForSelector('#wildfire-hours', { hidden: true });
  await waitText('Illustration only');
  await shot('smoke');
  await click(toggle);
  await waitText('+24');
  console.log('Keyboard slider and both framing controls passed');
  await clear();

  await page.evaluate(async () => {
    const { dataManager } = window.__godsEyeView;
    await dataManager.setEnabled('local-firms', true);
  });
  await page.waitForFunction(
    () =>
      window.__godsEyeView.dataManager.layers
        .get('local-firms')
        .module.getAnalystRecords().length === 1,
  );
  assert.ok(
    await page.evaluate(() => {
      const fires =
        window.__godsEyeView.dataManager.layers.get('local-firms').module;
      return fires.pickById(fires.getAnalystRecords()[0].key);
    }),
  );
  await page.waitForSelector('[data-fire-preview]', {
    visible: true,
    timeout: 15000,
  });
  await click('[data-fire-preview]');
  await waitText('Fire detection');
  await waitText('34.380°');
  await waitText('0.040°');
  await waitText('GFS forecast');
  console.log('FIRMS detection card passed');
  // A refresh must replace both bearings. Southward stale wind with the
  // original northward slope produces two southward envelopes.
  stale = true;
  await click('.wf-controls button:last-child');
  await waitText('Cached forecast · stale');
  for (const kind of ['fire', 'smoke']) {
    assert.match(
      await page.$eval(`[data-cone="${kind}"]`, (el) => el.innerText),
      /180°/,
    );
  }
  await click(toggle);
  await page.waitForSelector('#wildfire-hours', { hidden: true });
  await waitText('Cached forecast · stale');
  await click(toggle);
  stale = false;
  unavailable = true;
  await click('.wf-controls button:last-child');
  await waitText('Wind unavailable');
  assert.ok(!(await page.$('#wildfire-hours')));
  await click('.wf-controls button:nth-child(2)');
  await waitText('Example wind');
  await waitText('5 m/s');
  await click(toggle);
  await page.waitForSelector('#wildfire-hours', { hidden: true });
  await waitText('Example wind');
  await click(toggle);
  unavailable = false;
  await click('.wf-controls button:last-child');
  await waitText('GFS forecast');
  await page.setViewport({ width: 390, height: 844 });
  await verifyPhoneLayout();
  await shot('phone');
  await click(toggle);
  await page.waitForSelector('#wildfire-hours', { hidden: true });
  await clear();
  await startOnPhone();
  await waitText('Select a point');
  await page.waitForSelector('body.mobile-shell:not([data-mobile-sheet])');
  await click('#wildfire-preview .ui-button--primary');
  await waitText('GFS forecast');
  console.log('Phone controls, sheet dismissal and map center passed');
  await click('.wf-controls button:first-child');
  await waitText('Select a point');
  await page.keyboard.press('Escape');
  await waitText('GFS forecast');
  await click('.wf-controls button:first-child');
  await waitText('Select a point');
  // Use a new location so the previous reading cannot come from the DEM cache.
  missingTerrain = true;
  await page.evaluate(() => {
    const { viewer } = window.__godsEyeView;
    viewer.camera.cancelFlight();
    viewer.camera.setView({
      destination: viewer.scene.globe.ellipsoid.cartographicToCartesian({
        longitude: 0.2,
        latitude: 0.5,
        height: 30000,
      }),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    viewer.scene.requestRender();
  });
  await click('#wildfire-preview .ui-button--primary');
  await waitText('Slope unavailable');
  await waitText('GFS forecast');
  assert.match(
    await page.$eval('[data-cone="fire"]', (e) => e.innerText),
    /90°/,
  );
  await click(toggle);
  await page.waitForSelector('#wildfire-hours', { hidden: true });
  await waitText('Slope unavailable');
  missingTerrain = false;
  await page.evaluate(() => window.dispatchEvent(new Event('gev:globe-reset')));
  await page.waitForSelector('#wildfire-preview', { hidden: true });
  console.log(
    'Stale wind, explicit example, refresh, replacement, missing terrain, reset and cleanup passed',
  );
  for (const lang of ['fr', 'ar']) await verifyTranslation(lang);
}

async function startOnPhone() {
  await click('#mobile-tab-bar [data-mobile-sheet="layers"]');
  await page.waitForSelector('body[data-mobile-sheet="layers"]');
  await page.evaluate(() =>
    document
      .querySelector(
        '#utilities-panel.collapsed [data-collapse-target="utilities-panel"]',
      )
      ?.click(),
  );
  await page.waitForSelector('#wildfire-place', { visible: true });
  await click('#wildfire-place');
}

async function verifyPhoneLayout() {
  await page.waitForFunction(() => {
    const panel = document.getElementById('wildfire-preview');
    const rect = panel?.getBoundingClientRect();
    return (
      rect &&
      rect.width > 0 &&
      rect.left >= 0 &&
      rect.right <= innerWidth &&
      panel.scrollWidth <= panel.clientWidth
    );
  });
  const controlsReachable = await page.$$eval(
    '#wildfire-preview header button',
    (buttons) =>
      buttons.length === 2 &&
      buttons.every((button) => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(
          document.elementFromPoint(x + width / 2, y + height / 2),
        );
      }),
  );
  assert.ok(controlsReachable, 'phone header controls must receive taps');
  assert.ok(
    await page.$$eval(
      '.wf-cones bdi',
      (values) =>
        values.length === 2 &&
        values.every((value) => {
          const range = document.createRange();
          range.selectNodeContents(value);
          const lines = new Set(
            [...range.getClientRects()].map((rect) => Math.round(rect.top)),
          );
          return lines.size === 1 && value.scrollWidth <= value.clientWidth;
        }),
    ),
    'each bearing and its degree symbol fit on one line',
  );
}

async function verifyTranslation(lang) {
  const messages = JSON.parse(
    readFileSync(new URL(`../src/i18n/locales/${lang}.json`, import.meta.url)),
  );
  const warning =
    messages['Illustration only. Never use for emergency decisions.'];
  assert.ok(warning);
  await page.setViewport({ width: 360, height: 740 });
  await page.goto(url + '?welcome=0&lang=' + lang, {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  await page.waitForFunction(
    () =>
      window.__godsEyeView?.dataManager &&
      document.querySelector('#loading-screen.hidden'),
    { timeout: 90000 },
  );
  await page.evaluate(() => {
    window.__godsEyeView.viewer.resolutionScale = 0.4;
    document.querySelector('#hPop .tbtn:not(.solid)')?.click();
  });
  await startOnPhone();
  await waitText(warning);
  await click('#wildfire-preview .ui-button--primary');
  await page.waitForSelector('#wildfire-hours', {
    visible: true,
    timeout: 30000,
  });
  await verifyPhoneLayout();
  assert.ok(
    await page.evaluate(() => {
      const details = document.querySelector('.wf-details');
      details.scrollTop = details.scrollHeight;
      const warning = document.querySelector('.wf-caution');
      const { x, y, width, height } = warning.getBoundingClientRect();
      return (
        details.scrollWidth <= details.clientWidth &&
        warning.contains(
          document.elementFromPoint(x + width / 2, y + height / 2),
        )
      );
    }),
    'warning remains visible above scrollable controls',
  );
  await shot('phone-' + lang);
  await click('#wildfire-preview [data-collapse-target]');
  await page.waitForSelector('#wildfire-hours', { hidden: true });
  await waitText(warning);
  await page.evaluate(() => document.body.classList.add('ui-clean-view'));
  await page.waitForSelector('#wildfire-preview', { hidden: true });
  assert.equal(await page.$('body.gev-wildfire-pick'), null);
  console.log(lang, 'mobile layout, warning, collapse and clean view passed');
}
