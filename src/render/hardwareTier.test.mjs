import assert from 'node:assert/strict';
import test from 'node:test';
import { createDynamicTileScaler, detectHardwareTier } from './hardwareTier.js';

test('detectHardwareTier identifies software, WebGL1, low-spec, and constrained integrated GPUs as low', () => {
  const sw = detectHardwareTier({
    device: {
      backend: 'webgl2',
      gpuRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))',
      maxTextureSize: 8192,
    },
    browser: { touchOnly: false, deviceMemory: 8, hardwareConcurrency: 8 },
  });
  assert.equal(sw.tier, 'low');
  assert.equal(sw.lowEndGpu, true);
  assert.equal(sw.recommendedPreset, 'low');
  assert.equal(sw.recommended25d, true);
  assert.ok(sw.reasons.includes('software-renderer'));

  const webgl1 = detectHardwareTier({
    device: { backend: 'webgl1', maxTextureSize: 8192 },
    browser: { touchOnly: false, deviceMemory: 8, hardwareConcurrency: 8 },
  });
  assert.equal(webgl1.tier, 'low');
  assert.equal(webgl1.recommended25d, true);
  assert.ok(webgl1.reasons.includes('webgl1-backend'));

  const smallTex = detectHardwareTier({
    device: { backend: 'webgl2', maxTextureSize: 4096 },
    browser: { touchOnly: false, deviceMemory: 8, hardwareConcurrency: 8 },
  });
  assert.equal(smallTex.tier, 'low');
  assert.ok(smallTex.reasons.includes('low-max-texture-size'));

  const lowRam = detectHardwareTier({
    device: { backend: 'webgl2', maxTextureSize: 16384 },
    browser: { touchOnly: false, deviceMemory: 2, hardwareConcurrency: 8 },
  });
  assert.equal(lowRam.tier, 'low');
  assert.ok(lowRam.reasons.includes('low-device-memory'));

  const intelLaptop = detectHardwareTier({
    device: {
      backend: 'webgl2',
      gpuRenderer: 'Intel(R) UHD Graphics 620',
      maxTextureSize: 16384,
    },
    browser: { touchOnly: false, deviceMemory: 4, hardwareConcurrency: 4 },
  });
  assert.equal(intelLaptop.tier, 'low');
  assert.equal(intelLaptop.recommended25d, false);
  assert.ok(intelLaptop.reasons.includes('constrained-integrated-gpu'));
});

test('detectHardwareTier preserves balanced and high defaults for normal and discrete-GPU desktops', () => {
  const desktop = detectHardwareTier({
    device: {
      backend: 'webgl2',
      gpuRenderer: 'NVIDIA GeForce RTX 4070',
      maxTextureSize: 16384,
    },
    browser: { touchOnly: false, deviceMemory: 8, hardwareConcurrency: 12 },
  });
  assert.equal(desktop.tier, 'high');
  assert.equal(desktop.lowEndGpu, false);
  assert.equal(desktop.recommendedPreset, 'high');

  const mobile = detectHardwareTier({
    device: { backend: 'webgl2', maxTextureSize: 8192 },
    browser: { touchOnly: true, deviceMemory: 8, hardwareConcurrency: 8 },
  });
  assert.equal(mobile.tier, 'balanced');
  assert.equal(mobile.recommendedPreset, 'balanced');

  const fourGb = detectHardwareTier({
    browser: { touchOnly: false, deviceMemory: 4 },
  });
  assert.equal(fourGb.tier, 'balanced');
});

test('createDynamicTileScaler steps down tile detail on >20ms frames and recovers on <12ms frames', () => {
  let clock = 10_000;
  let listener = null;
  const patches = [];
  const quality = {
    set(patch) {
      patches.push(patch);
      return [];
    },
    signals: {
      on(event, cb) {
        if (event === 'frame') listener = cb;
        return () => {
          listener = null;
        };
      },
    },
  };

  const scaler = createDynamicTileScaler({
    quality,
    baseline: { tiles3dDetail: 0.85, terrainDetail: 0.85 },
    targetFps: 60,
    minDetail: 0.2,
    stepDown: 0.15,
    stepUp: 0.1,
    windowSize: 4,
    cooldownMs: 1000,
    now: () => clock,
  });

  // Sustained slow frames (28ms > 20ms threshold) trigger a step-down
  for (let i = 0; i < 4; i += 1) listener({ cpuMs: 28 });
  assert.equal(patches.length, 1);
  assert.ok(patches[0].tiles3dDetail < 0.85);
  assert.equal(scaler.diagnostics().scaleDownCount, 1);

  // Cooldown suppresses immediate second step-down
  clock += 400;
  for (let i = 0; i < 4; i += 1) listener({ cpuMs: 32 });
  assert.equal(patches.length, 1);

  // After cooldown, GPU-bound slow frames (gpuMs=30) step down again
  clock += 1000;
  for (let i = 0; i < 4; i += 1) listener({ cpuMs: 5, gpuMs: 30 });
  assert.equal(patches.length, 2);
  assert.ok(patches[1].tiles3dDetail < patches[0].tiles3dDetail);

  // Fast frames (<12ms) after cooldown smoothly step back up
  clock += 1200;
  for (let i = 0; i < 4; i += 1) listener({ cpuMs: 8, gpuMs: 7 });
  assert.equal(patches.length, 3);
  assert.ok(patches[2].tiles3dDetail > patches[1].tiles3dDetail);
  assert.equal(scaler.diagnostics().scaleUpCount, 1);

  // Disabling dynamic scaling restores full baseline detail immediately
  scaler.setEnabled(false);
  assert.equal(patches.length, 4);
  assert.equal(patches[3].tiles3dDetail, 0.85);
  assert.equal(scaler.diagnostics().scale, 1);

  scaler.destroy();
  assert.equal(listener, null);
});

test('terrain adapts when tiles already sit at the floor and a fresh enable resets cooldown', () => {
  const changes = [];
  const scaler = createDynamicTileScaler({
    quality: { set: (patch) => changes.push(patch) },
    baseline: { tiles3dDetail: 0.2, terrainDetail: 1 },
    now: () => 300,
  });
  const burst = () => {
    for (let i = 0; i < 8; i++) scaler.onFrame({ gpuMs: 33 });
  };
  burst();
  assert.deepEqual(changes, [{ tiles3dDetail: 0.2, terrainDetail: 0.88 }]);
  burst();
  assert.equal(changes.length, 1);
  scaler.setEnabled(false);
  assert.equal(changes.at(-1).terrainDetail, 1);
  scaler.setEnabled(true);
  burst();
  assert.equal(changes.at(-1).terrainDetail, 0.88);
  scaler.destroy();
});
