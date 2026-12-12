#!/usr/bin/env node
/** Run after npm run build. Uses local fixtures for wind, terrain, imagery and FIRMS. */
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync } from 'node:fs';
import puppeteer from 'puppeteer';
import { preview } from 'vite';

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
  if (path === '/api/layer-counts')
    return json({ counts: [], warming: [], now: Date.now() });
  if (path === '/api/wind/manifest') {
    windRequests++;
    if (unavailable) return json({ unavailable: true });
    return json({
      model: 'gfs',
      grid: { nx: 2, ny: 2, lo1: 0, la1: 90, dx: 180, dy: 180 },
      gridUrl: '/api/wind/grid/gfs-fixture.bin?model=gfs',
      cycle: { validIso: '2026-10-01T06:00:00Z' },
    });
  }
  if (path === '/api/wind/grid/gfs-fixture.bin')
    return req.respond({
      contentType: 'application/octet-stream',
      body: Buffer.from(new Float32Array([2, 2, 2, 2, 0, 0, 0, 0]).buffer),
    });
  if (path === '/api/terrain/heights') {
    const points = target.searchParams.get('points').split(';');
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
    { timeout: 20000 },
    text,
  );
const clear = async () => {
  await click('#wildfire-preview [aria-label="Clear"]');
  await page.waitForSelector('#wildfire-preview', { hidden: true });
};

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
  unavailable = true;
  await click('.wf-controls button:last-child');
  await waitText('Wind unavailable');
  assert.ok(!(await page.$('#wildfire-hours')));
  await click('.wf-controls button:nth-child(2)');
  await waitText('Example wind');
  await waitText('5 m/s');
  unavailable = false;
  await click('.wf-controls button:last-child');
  await waitText('GFS forecast');
  await page.setViewport({ width: 390, height: 844 });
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
  await shot('phone');
  await click(toggle);
  await page.waitForSelector('#wildfire-hours', { hidden: true });
  await clear();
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
  await waitText('Select a point');
  await page.waitForSelector('body.mobile-shell:not([data-mobile-sheet])');
  await click('#wildfire-preview .ui-button--primary');
  await waitText('GFS forecast');
  console.log('Phone controls, sheet dismissal and map center passed');
  await page.evaluate(() => window.dispatchEvent(new Event('gev:globe-reset')));
  await page.waitForSelector('#wildfire-preview', { hidden: true });
  assert.deepEqual(errors, []);
  console.log(
    'Missing wind, explicit example, refresh, reset and cleanup passed',
  );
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
