#!/usr/bin/env node
/**
 * Run after npm run build, with Chromium and ffmpeg (libvpx, libopus).
 * The production globe and players use only local video and imagery fixtures.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import puppeteer from 'puppeteer';
import { preview } from 'vite';

const sources = Array.from({ length: 17 }, (_, i) => ({
  id: 'park-' + (i + 1),
  name: 'Park ' + (i + 1),
  lat: 34.37 + i * 0.001,
  lon: i * 0.004,
  provider: 'City Parks',
  city: 'Sample',
  feedType: 'webm',
  feedKind: 'video',
  sourceKind: 'configured',
}));
function makeClip() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gev-wall-'));
  const file = path.join(tmp, 'park.webm');
  try {
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=160x90:rate=6',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=mono',
      '-t',
      '6',
      '-c:v',
      'libvpx',
      '-deadline',
      'realtime',
      '-threads',
      '1',
      '-c:a',
      'libopus',
      file,
    ]);
    return fs.readFileSync(file);
  } finally {
    fs.rmSync(tmp, { recursive: true });
  }
}
const clip = makeClip();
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
let page;

function serve(request) {
  const url = new URL(request.url());
  if (['data:', 'blob:'].includes(url.protocol)) return request.continue();
  if (url.origin !== new URL(base).origin) {
    if (request.resourceType() === 'image')
      return request.respond({
        contentType: 'image/jpeg',
        headers: { 'Access-Control-Allow-Origin': '*' },
        body: tile,
      });
    return request.abort();
  }
  const json = (data) =>
    request.respond({
      contentType: 'application/json',
      body: JSON.stringify(data),
    });
  if (url.pathname === '/api/layer-counts')
    return json({ counts: [], warming: [], now: Date.now() });
  if (url.pathname === '/api/cctv/sources') return json({ sources });
  if (url.pathname === '/api/cctv/health') return json({ cameras: [] });
  if (url.pathname.startsWith('/api/cctv/media/')) {
    const range = /^bytes=(\d+)-/.exec(request.headers().range ?? '');
    const start = Number(range?.[1] || 0);
    const headers = { 'Accept-Ranges': 'bytes' };
    if (range)
      headers['Content-Range'] =
        `bytes ${start}-${clip.length - 1}/${clip.length}`;
    return request.respond({
      status: range ? 206 : 200,
      contentType: 'video/webm',
      headers,
      body: clip.subarray(start),
    });
  }
  if (url.pathname.startsWith('/api/')) return json({});
  return request.continue();
}

async function playing(count) {
  await page.waitForFunction(
    (n) => {
      const videos = [
        ...document.querySelectorAll(
          '.camera-wall__tile[data-state="playing"] video',
        ),
      ];
      return (
        videos.length === n &&
        videos.every((v) => v.videoWidth === 160 && !v.paused)
      );
    },
    { timeout: 30000 },
    count,
  );
}
const click = (selector) => page.click(selector);
const wall = '.camera-wall';
const byLabel = (label) => wall + ' [aria-label="' + label + '"]';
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
  console.log('Preview and Chromium ready');
  page = await browser.newPage();
  page.on('pageerror', (error) => {
    errors.push(error.message);
    console.error(error);
  });
  await page.setViewport({ width: 1440, height: 900 });
  await page.setRequestInterception(true);
  page.on('request', serve);
  await page.goto(base + '?welcome=0&lang=en', {
    waitUntil: 'domcontentloaded',
    timeout: 60000,
  });
  console.log('Loaded production app');
  await page.waitForFunction(
    () =>
      window.__godsEyeView?.dataManager &&
      document.querySelector('#loading-screen.hidden'),
    { timeout: 90000 },
  );
  console.log('Globe ready');
  await page.evaluate(async () => {
    const { viewer, dataManager } = window.__godsEyeView;
    // Limit software rendering to leave capacity for the 16 real players.
    viewer.resolutionScale = 0.3;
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
    if (!dataManager.layers.get('cctv').enabled)
      await dataManager.toggle('cctv');
    viewer.targetFrameRate = 12;
  });
  console.log('Camera layer enabled');
  await page.waitForFunction(
    () =>
      window.__godsEyeView.dataManager.layers
        .get('cctv')
        .module.getAnalystRecords().length >= 17,
  );
  assert.ok(
    await page.evaluate(() =>
      window.__godsEyeView.dataManager.layers
        .get('cctv')
        .module.pickById('park-1', { center: false }),
    ),
  );
  await page.waitForSelector('.entity-card__action--wall', {
    visible: true,
    timeout: 15000,
  });
  // Dismiss the optional first-visit Stories notice above the right rail.
  await page.evaluate(() =>
    document.querySelector('#hPop .tbtn:not(.solid)')?.click(),
  );
  await click('.entity-card__action--wall');
  await playing(1);
  console.log('First feed plays from camera card');
  await click('.camera-wall__add');
  await click('[data-add-camera="park-2"]');
  await playing(2);
  // Drive the same picker for the rest without a mouse-move round trip
  // through software WebGL for every click.
  const sizes = await page.evaluate(async () => {
    const sizes = new Set();
    for (let i = 3; i <= 16; i++) {
      document.querySelector('.camera-wall__add').click();
      await Promise.resolve();
      document.querySelector('[data-add-camera="park-' + i + '"]').click();
      await Promise.resolve();
      sizes.add(document.querySelector('.camera-wall').dataset.size);
    }
    return Array.from(sizes);
  });
  assert.deepEqual(sizes, ['2', '3', '4']);
  console.log('Filled all three layouts');
  await playing(16);
  assert.ok(
    await page.$('.camera-wall[data-size="4"] .camera-wall__add:disabled'),
  );
  assert.ok(
    await page.$$eval(
      '.camera-wall video',
      (vs) =>
        vs.every((v) => v.muted) &&
        new Set(vs.map((v) => v.currentSrc)).size === 16,
    ),
  );
  await page.waitForFunction(() => {
    const first = document.querySelector('.camera-wall video');
    return first.currentTime > 0 && first.readyState >= 2;
  });
  assert.ok(
    await page.$$eval('.camera-wall__fly', (buttons) =>
      buttons.every((button) => {
        const rect = button.getBoundingClientRect();
        return button.contains(
          document.elementFromPoint(
            rect.x + rect.width / 2,
            rect.y + rect.height / 2,
          ),
        );
      }),
    ),
    'all tiles are reachable over the left rail',
  );
  console.log('16 distinct videos playing muted');
  if (process.env.WALL_SCREENSHOT)
    await page.screenshot({ path: process.env.WALL_SCREENSHOT });
  await click(byLabel('Unmute Park 1'));
  await click(byLabel('Unmute Park 2'));
  assert.deepEqual(
    await page.$$eval('.camera-wall video', (vs) =>
      vs.filter((v) => !v.muted).map((v) => v.parentElement.dataset.camera),
    ),
    ['park-2'],
  );
  await click(byLabel('Mute all'));
  const first = await page.$('.camera-wall video');
  await click(byLabel('Dock right'));
  assert.ok(await page.$('.camera-wall.is-right'));
  assert.ok(await first.evaluate((v) => v.isConnected && v.muted));
  await click(byLabel('Fly to Park 3'));
  await page.waitForSelector(
    '.camera-wall__tile.is-selected[data-camera="park-3"]',
  );
  await page.waitForFunction(
    () =>
      window.__godsEyeView.viewer.camera.positionCartographic.height < 10000,
    { timeout: 10000 },
  );
  console.log('Audio, docking and globe flight passed');
  await click('.camera-wall__layouts button:first-child');
  await playing(4);
  await click(byLabel('Next page'));
  await playing(4);
  assert.ok(await page.$('.camera-wall__tile[data-camera="park-5"]'));
  assert.ok(
    await first.evaluate((v) => !v.isConnected && !v.hasAttribute('src')),
  );
  await click(byLabel('Collapse'));
  assert.equal(await page.$('.camera-wall video'), null);
  await click(byLabel('Expand'));
  await playing(4);
  await click(byLabel('Unpin Park 5'));
  await click('.camera-wall__layouts button:last-child');
  await playing(15);
  await click(byLabel('Close camera wall'));
  assert.equal(await page.$(wall), null);
  assert.deepEqual(errors, []);
  console.log('Paging, collapse, resume, removal and close passed');
} catch (error) {
  console.error(error.message);
  if (page && !page.isClosed()) {
    console.error(
      await page.evaluate(() => ({
        card: document.querySelector('#entity-card')?.innerText.slice(0, 125),
        wall: document.querySelector('.camera-wall')?.innerText.slice(0, 125),
        cameras: window.__godsEyeView?.dataManager?.layers
          .get('cctv')
          ?.module?.getAnalystRecords?.().length,
      })),
    );
    if (process.env.WALL_SCREENSHOT)
      await page.screenshot({ path: process.env.WALL_SCREENSHOT });
  }
  throw error;
} finally {
  await browser?.close();
  await server.close();
}
