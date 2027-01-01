#!/usr/bin/env node
/**
 * npm run build && node scripts/qa-low-end-gpu.mjs
 * Run on the target laptop with the integrated GPU selected. Compare the same
 * display, browser and layer set on both builds. --offline uses one local tile
 * and empty API responses for repeatable smoke tests. --headless is optional.
 * Reports observations only. The actual device and workload need verification.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setTimeout as wait } from 'node:timers/promises';
import puppeteer from 'puppeteer';
import { preview } from 'vite';

const offline = process.argv.includes('--offline');
const headless = process.argv.includes('--headless');
const viewport = { width: 1280, height: 720, deviceScaleFactor: 1 };
const server = await preview({ preview: { host: '127.0.0.1', port: 4192 } });
let browser;
try {
  const url = new URL('?welcome=0&lang=en', server.resolvedUrls.local[0]);
  browser = await puppeteer.launch({ headless, defaultViewport: viewport });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  if (offline) {
    const tile = await readFile(
      'node_modules/cesium/Build/Cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg',
    );
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const { origin, pathname, protocol } = new URL(request.url());
      if (origin === url.origin && pathname.startsWith('/api/')) {
        const data =
          pathname === '/api/layer-counts'
            ? { counts: [], warming: [], now: Date.now() }
            : {};
        return request.respond({
          contentType: 'application/json',
          body: JSON.stringify(data),
        });
      }
      if (
        origin === url.origin ||
        protocol === 'blob:' ||
        protocol === 'data:'
      ) {
        return request.continue();
      }
      if (request.resourceType() === 'image') {
        return request.respond({
          contentType: 'image/jpeg',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: tile,
        });
      }
      return request.abort();
    });
  }

  await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 90000 });
  const cold = await page.waitForFunction(
    () => {
      const cover = document.querySelector('#loading-screen.hidden');
      const scene = window.__godsEyeView?.viewer?.scene;
      if (!scene?.frameState?.frameNumber || !cover) return false;
      return (
        getComputedStyle(cover).visibility === 'hidden' && performance.now()
      );
    },
    { timeout: 90000 },
  );
  const coldMs = await cold.jsonValue();
  const warmupMs = 10000;
  await wait(warmupMs);
  const setup = await page.evaluate(() => {
    const { viewer, dataManager } = window.__godsEyeView;
    const { scene } = viewer;
    const gl = scene.context._gl;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    return {
      gpu: info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'unknown',
      mode: scene.mode,
      resolutionScale: viewer.resolutionScale,
      layers: [...dataManager.layers]
        .filter(([, layer]) => layer.enabled)
        .map(([id]) => id),
    };
  });

  async function measure(gesture) {
    await page.evaluate(() => {
      const { camera, scene } = window.__godsEyeView.viewer;
      camera.cancelFlight();
      camera.setView({
        destination: scene.globe.ellipsoid.cartographicToCartesian({
          longitude: 0,
          latitude: 0.6,
          height: 40000,
        }),
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
      });
      scene.requestRender();
    });
    await page.mouse.move(640, 360);
    await wait(3000);
    await page.evaluate((kind) => {
      const { camera, scene } = window.__godsEyeView.viewer;
      const coordinate = () =>
        kind === 'pan'
          ? camera.positionCartographic.longitude
          : camera.positionCartographic.height;
      const initial = coordinate();
      let moved = false;
      const start = performance.now();
      const frames = [];
      const off = scene.postRender.addEventListener(() => {
        frames.push(performance.now());
        if (Math.abs(coordinate() - initial) > 1e-6) moved = true;
      });
      window.finishGesture = () => {
        const durationMs = performance.now() - start;
        off();
        const gaps = frames
          .map((t, i) => t - (frames[i - 1] ?? start))
          .sort((a, b) => a - b);
        return {
          moved,
          durationMs,
          frames: frames.length,
          fps: (frames.length * 1000) / durationMs,
          p95Ms: gaps[Math.ceil(gaps.length * 0.95) - 1],
          longestGapMs: Math.max(
            gaps.at(-1) ?? 0,
            durationMs - ((frames.at(-1) ?? start) - start),
          ),
        };
      };
    }, gesture);
    if (gesture === 'pan') await page.mouse.down();
    const start = performance.now();
    for (let ms = 0; ms < 6000; ms = performance.now() - start) {
      if (gesture === 'pan') {
        await page.mouse.move(640 + 130 * Math.sin((Math.PI * ms) / 1000), 360);
      } else {
        await page.mouse.wheel({
          deltaY: Math.floor(ms / 1000) % 2 ? 32 : -32,
        });
      }
      await wait(gesture === 'pan' ? 12 : 75);
    }
    const result = await page.evaluate(() => window.finishGesture());
    if (gesture === 'pan') await page.mouse.up();
    return result;
  }

  const pan = await measure('pan');
  const zoom = await measure('zoom');
  console.log(
    JSON.stringify(
      {
        browser: await browser.version(),
        viewport,
        offline,
        headless,
        warmupMs,
        ...setup,
        coldMs,
        pan,
        zoom,
        errors,
      },
      null,
      2,
    ),
  );
  assert.deepEqual(errors, []);
  assert.ok(pan.moved && zoom.moved, 'Both gestures must move the camera');
} finally {
  await browser?.close();
  await server.close();
}
