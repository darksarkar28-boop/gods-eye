// A real first-run visitor must be able to finish a mission without a key.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import puppeteer from 'puppeteer';
import { trafficFixtureResponse } from './traffic-fixtures.mjs';

const { missionForDay, utcDay } = await import('../src/explorer/missions.js');
const url = new URL('/?welcome=1', process.argv[2]);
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
try {
  for (const [width, height] of [
    [390, 844],
    [1280, 800],
  ]) {
    const context = await browser.createBrowserContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewport({ width, height });
    await page.setRequestInterception(true);
    page.on('request', (request) => {
      const target = new URL(request.url());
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
    await page.click(panel + ' summary');
    const answers = panel + ' .explorer__answers button';
    await page.waitForSelector(answers, { visible: true });
    const mission = missionForDay(
      utcDay(await page.evaluate(() => Date.now())),
    );
    const choices = await page.$$(answers);
    assert.equal(choices.length, mission.choices.length);
    await choices[(mission.answer + 1) % choices.length].click();
    await page.waitForSelector(panel + ' .explorer__result', { visible: true });
    assert.equal(await page.$(panel + ' .explorer__fly'), null);
    await choices[mission.answer].click();
    await page.waitForSelector(panel + ' .explorer__fly', { visible: true });
    const profile = await page.evaluate(() =>
      JSON.parse(localStorage.getItem('gev:explorer-profile:v1')),
    );
    assert.deepEqual(profile.completed, [mission.id]);
    assert.equal(profile.streak, 1);
    await page.click(panel + ' .explorer__fly');
    await page.waitForSelector(panel, { hidden: true });
    assert.deepEqual(errors, []);
    await context.close();
    console.log(
      'First-run mission, retry, saved progress and globe handoff passed at width',
      width,
    );
  }
} finally {
  await browser.close();
}
