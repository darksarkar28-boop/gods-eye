// A real first-run visitor must be able to finish a mission without a key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import puppeteer from 'puppeteer';
import { preview } from 'vite';
import { trafficFixtureResponse } from './traffic-fixtures.mjs';

const { missionForDay, utcDay } = await import('../src/explorer/missions.js');
// A visible button can still be behind the fixed footer on narrow screens.
// Scroll the actual surface and require a stable, unobstructed pointer target.
async function click(page, selector) {
  await page.waitForSelector(selector, { visible: true });
  let hit;
  for (let attempt = 0; attempt < 30; attempt++) {
    hit = await page.$eval(selector, async (el) => {
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      const before = el.getBoundingClientRect();
      await new Promise((resolve) => setTimeout(resolve, 120));
      const after = el.getBoundingClientRect();
      const x = after.x + after.width / 2;
      const y = after.y + after.height / 2;
      const target = document.elementFromPoint(x, y);
      return {
        x,
        y,
        target: target?.tagName,
        className: target?.getAttribute('class'),
        ready:
          before.x === after.x && before.y === after.y && el.contains(target),
      };
    });
    if (hit.ready) return page.mouse.click(hit.x, hit.y);
    if (attempt === 0) console.log('Waiting for', selector, hit);
  }
  throw new Error('Obstructed control ' + selector + ' ' + JSON.stringify(hit));
}

const tile = readFileSync(
  'node_modules/cesium/Build/Cesium/Assets/Textures/NaturalEarthII/0/0/0.jpg',
);
const browser = await puppeteer.launch({
  headless: true,
  args: [
    '--no-sandbox',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
  ],
});
let server;
try {
  server = await preview({
    preview: { host: '127.0.0.1', port: 4192, strictPort: true },
  });
  const url = new URL('/?welcome=1', server.resolvedUrls.local[0]);
  for (const [width, height] of [
    [390, 844],
    [1280, 800],
  ]) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    console.log('Opening production Welcome at width', width);
    await page.setViewport({ width, height });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const target = new URL(request.url());
      if (target.origin === url.origin && target.pathname.startsWith('/api/')) {
        return request.respond({
          status: 200,
          contentType: 'application/json',
          body:
            target.pathname === '/api/layer-counts'
              ? JSON.stringify({ now: Date.now(), counts: [], warming: [] })
              : '{}',
        });
      }
      if (target.origin === url.origin || !target.protocol.startsWith('http'))
        return request.continue();
      if (target.hostname === 'terrain.reearth.land')
        return request.respond(trafficFixtureResponse(request));
      if (request.resourceType() === 'image')
        return request.respond({
          status: 200,
          contentType: 'image/jpeg',
          headers: { 'Access-Control-Allow-Origin': '*' },
          body: tile,
        });
      return request.respond({ status: 204 });
    });
    await page.goto(url.href, {
      waitUntil: 'domcontentloaded',
      timeout: 90000,
    });
    const panel = '#first-run-launcher.visible .explorer--compact';
    await page.waitForSelector(panel + ' summary', {
      visible: true,
      timeout: 90000,
    });
    await page.waitForFunction(
      () =>
        window.__godsEyeView?.viewer?.scene &&
        document.querySelector('#loading-screen.hidden'),
      { timeout: 90000 },
    );
    await page.evaluate(() => {
      window.__godsEyeView.viewer.resolutionScale = 0.25;
    });
    await click(page, panel + ' summary');
    const answers = panel + ' .explorer__answers button';
    await page.waitForSelector(answers, { visible: true });
    const mission = missionForDay(
      utcDay(await page.evaluate(() => Date.now())),
    );
    const choices = await page.$$(answers);
    assert.equal(choices.length, mission.choices.length);
    const choose = (index) =>
      click(page, answers + ':nth-child(' + (index + 1) + ')');
    await choose((mission.answer + 1) % choices.length);
    await page.waitForSelector(panel + ' .explorer__result', { visible: true });
    assert.equal(await page.$(panel + ' .explorer__fly'), null);
    await choose(mission.answer);
    await page.waitForSelector(panel + ' .explorer__fly', { visible: true });
    const profile = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('gev:explorer-profile:v1')),
    );
    assert.deepEqual(profile.completed, [mission.id]);
    assert.equal(profile.streak, 1);
    console.log('Saved mission', mission.id, 'navigating to its destination');
    await click(page, panel + ' .explorer__fly');
    await page.waitForSelector(panel, { hidden: true });
    const arrived = await page.evaluate(async ({ lon, lat, height }) => {
      const viewer = window.__godsEyeView.viewer;
      const deadline = performance.now() + 60000;
      let position;
      do {
        viewer.scene.requestRender();
        await new Promise((resolve) => setTimeout(resolve, 300));
        const camera = viewer.camera.positionCartographic;
        position = {
          lon: (camera.longitude * 180) / Math.PI,
          lat: (camera.latitude * 180) / Math.PI,
          height: camera.height,
        };
        if (
          Math.abs(position.lon - lon) < 0.01 &&
          Math.abs(position.lat - lat) < 0.01 &&
          Math.abs(position.height - height) < 500
        )
          return { ok: true, position };
      } while (performance.now() < deadline);
      return { ok: false, position };
    }, mission.destination);
    assert.ok(
      arrived.ok,
      JSON.stringify({
        expected: mission.destination,
        actual: arrived.position,
      }),
    );
    assert.deepEqual(errors, []);
    await context.close();
    console.log(
      'First-run mission, retry, saved progress and globe handoff passed at width',
      width,
    );
  }
} finally {
  await browser.close();
  await server?.close();
}
