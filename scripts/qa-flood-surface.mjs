// Start Vite, then run node scripts/qa-flood-surface.mjs [server URL].
// Controlled camera and opaque rooftops check the real water shader and depth buffer.
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer';
(async () => {
  const browser = await puppeteer.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--enable-unsafe-swiftshader',
      '--use-angle=swiftshader',
      '--disable-dev-shm-usage',
    ],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 500, height: 400 });
    page.on('pageerror', (e) => console.error(String(e)));
    await page.setRequestInterception(true);
    page.on('request', (r) =>
      r.url().endsWith('flood-fixture.html')
        ? r.respond({
            contentType: 'text/html',
            body: '<body style="margin:0"><div id="map" style="width:500px;height:400px"></div></body>',
          })
        : r.continue(),
    );
    const base = (process.argv[2] || 'http://localhost:5173').replace(
      /\/$/,
      '',
    );
    await page.goto(base + '/flood-fixture.html');
    const result = await page.evaluate(async () => {
      const src = await (
        await fetch('/src/render/cesium/floodSurface.js')
      ).text();
      const dep = src.match(/from ["']([^"']*\/cesium\.js[^"']*)["']/)?.[1];
      if (!dep)
        throw Error(
          'Start the Vite development server before running this check.',
        );
      window.CESIUM_BASE_URL = '/cesium/';
      const C = await import(dep);
      const { openFloodSurface } =
        await import('/src/render/cesium/floodSurface.js');
      const viewer = new C.Viewer('map', {
        baseLayer: false,
        animation: false,
        timeline: false,
        baseLayerPicker: false,
        geocoder: false,
        homeButton: false,
        navigationHelpButton: false,
        fullscreenButton: false,
        sceneModePicker: false,
        skyBox: false,
        skyAtmosphere: false,
        infoBox: false,
        selectionIndicator: false,
        useDefaultRenderLoop: false,
        contextOptions: { webgl: { preserveDrawingBuffer: true } },
      });
      const s = viewer.scene;
      const errors = [];
      s.renderError.addEventListener((_, e) =>
        errors.push(String(e.stack || e)),
      );
      viewer.camera.setView({
        destination: C.Cartesian3.fromDegrees(10, 42, 1700),
        orientation: { heading: 0, pitch: -Math.PI / 2, roll: 0 },
      });
      s.globe.baseColor = C.Color.fromCssColorString('#65311a');
      const world = (lon, h) => C.Cartesian3.fromDegrees(lon, 42, h);
      for (const [lon, height] of [
        [9.998, 16],
        [10.002, 90],
      ]) {
        viewer.entities.add({
          position: world(lon, height / 2),
          box: {
            dimensions: new C.Cartesian3(110, 110, height),
            material: C.Color.RED,
          },
        });
      }
      const read = (lon, h) => {
        const p = s.cartesianToCanvasCoordinates(world(lon, h));
        const gl = s.context._gl;
        const bytes = new Uint8Array(4);
        gl.readPixels(
          Math.round(p.x),
          gl.drawingBufferHeight - 1 - Math.round(p.y),
          1,
          1,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          bytes,
        );
        return [...bytes];
      };
      const pixels = () => [read(10, 0), read(9.998, 16), read(10.002, 90)];
      // Cesium builds the box geometries in workers. A fixed delay can read
      // the empty framebuffer before either roof appears on slow machines.
      const isRoof = ([r, g, b]) => r > 60 && g < 20 && b < 20;
      const deadline = performance.now() + 30000;
      let initial;
      let ready = 0;
      while (ready < 2) {
        viewer.render();
        initial = pixels();
        const [[r, g, b], lower, upper] = initial;
        const ground = r > g && g > b && g > 10;
        ready = ground && isRoof(lower) && isRoof(upper) ? ready + 1 : 0;
        if (errors.length || performance.now() > deadline) {
          throw Error(
            'Flood fixture failed to render ground and both roofs: ' +
              JSON.stringify({ initial, errors }),
          );
        }
        if (ready < 2) await new Promise(requestAnimationFrame);
      }
      const count = s.primitives.length;
      let holds = 0;
      const study = openFloodSurface(viewer, {
        holdContinuous() {
          holds++;
          return () => holds--;
        },
      });
      study.setLevel(4);
      viewer.render();
      viewer.render();
      const low = pixels();
      study.setLevel(50);
      viewer.render();
      viewer.render();
      const high = pixels();
      const samples = [];
      const intervals = [];
      const gl = s.context._gl;
      let previous;
      for (let i = 0; i < 60; i++) {
        const tick = await new Promise(requestAnimationFrame);
        if (previous !== undefined) intervals.push(tick - previous);
        previous = tick;
        const start = performance.now();
        study.setLevel(i % 2 ? 4 : 50);
        viewer.render();
        gl.finish();
        samples.push(performance.now() - start);
      }
      samples.sort((a, b) => a - b);
      const one = s.primitives.length === count + 1;
      study.destroy();
      viewer.render();
      const ended = s.primitives.length === count && holds === 0;
      viewer.destroy();
      return {
        initial,
        low,
        high,
        one,
        ended,
        errors,
        fps: (1000 * intervals.length) / intervals.reduce((a, b) => a + b, 0),
        medianMs: samples[30],
        p95Ms: samples[56],
      };
    });
    console.log(JSON.stringify(result));
    assert.equal(result.errors.length, 0);
    assert.ok(result.one && result.ended);
    const d = (a, b) =>
      a.slice(0, 3).reduce((v, x, i) => v + Math.abs(x - b[i]), 0);
    assert.ok(d(result.initial[0], result.low[0]) > 8, 'water covers ground');
    assert.ok(
      d(result.initial[1], result.low[1]) < 8,
      'low rooftop remains dry',
    );
    assert.ok(
      d(result.low[1], result.high[1]) > 8,
      'raising water covers low rooftop',
    );
    assert.ok(
      d(result.initial[2], result.high[2]) < 8,
      'high rooftop remains dry',
    );
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
