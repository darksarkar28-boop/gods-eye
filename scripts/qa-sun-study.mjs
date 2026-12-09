#!/usr/bin/env node
// Start the Vite dev server, then run: node scripts/qa-sun-study.mjs [app-url]
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';

const url = new URL(process.argv[2] ?? 'http://127.0.0.1:4173');
url.searchParams.set('intro', '0');
const browser = await puppeteer.launch({
  headless: true,
  args: [
    '--no-sandbox',
    '--use-gl=angle',
    '--use-angle=swiftshader',
    '--disable-dev-shm-usage',
  ],
});
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1100, height: 760 });
  await page.evaluateOnNewDocument(() =>
    localStorage.setItem('gev:first-run-mission:v1', 'suppressed'),
  );
  await page.goto(url.href, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(
    () =>
      window.__godsEyeView?.viewer?.scene &&
      document.querySelector('#sun-study-toggle'),
    { timeout: 120000 },
  );
  console.log('Globe and planner ready');
  const before = await page.evaluate(async () => {
    const source = await fetch('/src/render/cesium/starrySky.js').then((r) =>
      r.text(),
    );
    const cesiumUrl = source.match(
      /from ["']([^"']*\/cesium\.js[^"']*)["']/,
    )?.[1];
    if (!cesiumUrl)
      throw Error('Run the planner check against the Vite dev server');
    const C = await import(cesiumUrl);
    const { worldClock } = await import('/src/time/worldClock.js');
    const { viewer } = window.__godsEyeView;
    viewer.camera.cancelFlight();
    viewer.scene.tweens.removeAll();
    viewer.camera.setView({
      destination: C.Cartesian3.fromDegrees(0, 0, 1500),
      orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
    });
    window.sunStudyQA = { C, worldClock };
    const scene = viewer.scene;
    return {
      lighting: scene.globe.enableLighting,
      mode: scene.globe.shadows,
      shadows: scene.shadowMap.enabled,
      live: worldClock.isLive(),
    };
  });
  await page.evaluate(() =>
    document.querySelector('#pp-toggles.collapsed .pp-collapse-btn')?.click(),
  );
  await page.click('#sun-study-toggle');
  await page.$eval('#sun-study-date', (el) => {
    el.value = '2026-03-20';
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  for (const [minute, expected] of [
    [372, 'Golden hour'],
    [720, 'Daylight'],
    [0, 'Below the horizon'],
  ]) {
    await page.$eval(
      '#sun-study-minute',
      (el, value) => {
        el.value = String(value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      },
      minute,
    );
    await page
      .waitForFunction(
        (minute, phase) => {
          const { C } = window.sunStudyQA;
          const s = window.__godsEyeView.viewer.scene;
          const time = C.JulianDate.toDate(s.frameState.time).getTime();
          return (
            Math.abs(time - Date.UTC(2026, 2, 20, 0, minute)) <= 1 &&
            document
              .querySelector('#sun-study-result')
              ?.innerText.includes(phase)
          );
        },
        { timeout: 20000 },
        minute,
        expected,
      )
      .catch(async (error) => {
        const actual = await page.evaluate(() => {
          const { C } = window.sunStudyQA;
          const s = window.__godsEyeView.viewer.scene;
          return {
            time: C.JulianDate.toIso8601(s.frameState.time),
            camera: [
              s.camera.positionCartographic.longitude,
              s.camera.positionCartographic.latitude,
            ].map(C.Math.toDegrees),
            result: document.querySelector('#sun-study-result')?.textContent,
            date: document.querySelector('#sun-study-date')?.value,
            minute: document.querySelector('#sun-study-minute')?.value,
          };
        });
        throw Error(JSON.stringify({ expected, minute, actual }), {
          cause: error,
        });
      });
    const error = await page.evaluate(() => {
      const { C, worldClock } = window.sunStudyQA;
      const s = window.__godsEyeView.viewer.scene;
      if (
        !worldClock.isLive() ||
        !s.shadowMap.enabled ||
        s.globe.shadows !== C.ShadowMode.ENABLED ||
        !s.globe.enableLighting
      )
        throw Error('Incorrect clock or shadow state');
      // The shadow camera looks away from the sun. Compare the real rendered
      // shadow direction to the azimuth and altitude presented in the panel.
      const direction = C.Cartesian3.negate(
        s._shadowMapCamera.direction,
        new C.Cartesian3(),
      );
      const target = s.camera.pickEllipsoid(
        new C.Cartesian2(s.canvas.clientWidth / 2, s.canvas.clientHeight / 2),
      );
      const enu = C.Matrix4.inverseTransformation(
        C.Transforms.eastNorthUpToFixedFrame(target),
        new C.Matrix4(),
      );
      const local = C.Matrix4.multiplyByPointAsVector(
        enu,
        direction,
        new C.Cartesian3(),
      );
      const alt = C.Math.toDegrees(
        Math.atan2(local.z, Math.hypot(local.x, local.y)),
      );
      const az = C.Math.toDegrees(Math.atan2(local.x, local.y));
      const nums = document
        .querySelector('#sun-study-result')
        .innerText.match(/-?\d+\.\d+/g)
        .map(Number);
      return {
        alt: Math.abs(nums[0] - alt),
        az: Math.abs(((nums[1] - az + 540) % 360) - 180),
      };
    });
    assert.ok(
      error.alt < 0.15 && error.az < 0.15,
      JSON.stringify({ expected, error }),
    );
    console.log(expected, 'matches the rendered solar direction');
  }
  await page.click('#sun-study-toggle');
  await page.waitForFunction(() => {
    const { C } = window.sunStudyQA;
    return (
      Math.abs(
        C.JulianDate.toDate(
          window.__godsEyeView.viewer.scene.frameState.time,
        ).getTime() - Date.now(),
      ) < 60000
    );
  });
  const after = await page.evaluate(() => {
    const scene = window.__godsEyeView.viewer.scene;
    return {
      lighting: scene.globe.enableLighting,
      mode: scene.globe.shadows,
      shadows: scene.shadowMap.enabled,
      live: window.sunStudyQA.worldClock.isLive(),
    };
  });
  assert.deepEqual(after, before);
  console.log('Original lighting, shadows and live sky restored');
} finally {
  await browser.close();
}
