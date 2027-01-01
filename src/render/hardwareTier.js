/**
 * @module render/hardwareTier
 * @description Hardware tier detection and dynamic tile resolution scaling
 * for Low-End GPU Mode & 60 FPS Performance Overhaul (Y1-14).
 *
 * Pure ES module with zero DOM, Vue, or Cesium dependencies so it runs
 * identically in the browser and Node unit tests.
 */

const SOFTWARE_GPU_RE =
  /swiftshader|llvmpipe|softpipe|microsoft basic render|software adapter|mesa offscreen/i;

const INTEGRATED_GPU_RE =
  /\bintel(?:\(r\))?\s+(?:hd|uhd|gma|iris(?:\(r\))?(?:\s+(?:xe|plus|pro))?)\s+graphics\b|\bradeon(?:\(tm\))?\s+(?:(?:[678]\d0m|vega\s+\d+)\s+)?graphics\b/i;
const OTHER_LOW_GPU_RE =
  /mali-[4t]|adreno\s*\(tm\)\s*[345]\d\d|powervr|apple a(?:9|10|11)\b|radeon\s+r[2345]\b/i;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * Classify client hardware into `'low'`, `'balanced'`, or `'high'` from a
 * renderer `quality.probe()` payload.
 *
 * Preserves existing desktop/mobile defaults (`high` for desktop with >4 GB
 * memory, `balanced` for touch-only or <=4 GB memory) while automatically
 * flagging software rasterizers, WebGL 1, small texture limits, very low
 * memory/cores, and constrained integrated laptop GPUs as `'low'`.
 *
 * @param {object} [probe]
 * @returns {{
 *   tier: 'low'|'balanced'|'high',
 *   lowEndGpu: boolean,
 *   integratedGpu: boolean,
 *   recommendedPreset: 'low'|'balanced'|'high',
 *   recommended25d: boolean,
 *   reasons: string[],
 * }}
 */
export function detectHardwareTier(probe) {
  const device = probe?.device ?? {};
  const browser = probe?.browser ?? {};
  const reasons = [];

  const renderer =
    typeof device.gpuRenderer === 'string' ? device.gpuRenderer : '';
  const isSoftware = Boolean(renderer && SOFTWARE_GPU_RE.test(renderer));
  if (isSoftware) reasons.push('software-renderer');

  if (device.backend === 'webgl1') reasons.push('webgl1-backend');

  const maxTex = Number(device.maxTextureSize);
  if (Number.isFinite(maxTex) && maxTex > 0 && maxTex <= 4096) {
    reasons.push('low-max-texture-size');
  }

  const mem = Number(browser.deviceMemory);
  const hasMem = Number.isFinite(mem) && mem > 0;
  if (hasMem && mem <= 2) reasons.push('low-device-memory');

  const cores = Number(browser.hardwareConcurrency);
  const hasCores = Number.isFinite(cores) && cores > 0;
  if (hasCores && cores <= 2) reasons.push('low-cpu-cores');

  const integratedGpu = INTEGRATED_GPU_RE.test(renderer);
  if (
    (integratedGpu || OTHER_LOW_GPU_RE.test(renderer)) &&
    ((hasMem && mem <= 4) || (hasCores && cores <= 4))
  ) {
    reasons.push('constrained-integrated-gpu');
  }

  if (reasons.length > 0) {
    return {
      tier: 'low',
      integratedGpu,
      lowEndGpu: true,
      recommendedPreset: 'low',
      recommended25d: isSoftware || device.backend === 'webgl1',
      reasons,
    };
  }

  const highCapable = browser.touchOnly === false && (hasMem ? mem > 4 : true);
  if (highCapable) {
    return {
      tier: 'high',
      integratedGpu,
      lowEndGpu: false,
      recommendedPreset: 'high',
      recommended25d: false,
      reasons: [],
    };
  }

  return {
    tier: 'balanced',
    integratedGpu,
    lowEndGpu: false,
    recommendedPreset: 'balanced',
    recommended25d: false,
    reasons: [],
  };
}

/**
 * Dynamic tile resolution scaler that watches per-frame CPU/GPU timings from
 * a renderer's `quality` port and smoothly lowers `tiles3dDetail` /
 * `terrainDetail` when frames miss the 60 FPS budget, then restores detail
 * once frame times recover.
 *
 * @param {object} options
 * @param {object} options.quality Renderer quality port (`set`, `signals.on`).
 * @param {{ tiles3dDetail?: number, terrainDetail?: number, pixelRatio?: number }} [options.baseline]
 * @param {boolean} [options.enabled=true]
 * @param {number} [options.targetFps=60]
 * @param {number} [options.minDetail=0.2]
 * @param {number} [options.stepDown=0.12]
 * @param {number} [options.stepUp=0.06]
 * @param {number} [options.windowSize=8]
 * @param {number} [options.cooldownMs=1500]
 * @param {() => number} [options.now]
 * @param {(state: object) => void} [options.onScaleChange]
 */
export function createDynamicTileScaler({
  quality,
  baseline = { tiles3dDetail: 0.85, terrainDetail: 0.85 },
  enabled = true,
  targetFps = 60,
  minDetail = 0.2,
  stepDown = 0.12,
  stepUp = 0.06,
  windowSize = 8,
  cooldownMs = 1500,
  now = () => Date.now(),
  onScaleChange = null,
} = {}) {
  const budgetMs = 1000 / Math.max(15, Number(targetFps) || 60);
  const downThresholdMs = budgetMs * 1.2; // >20ms for 60 FPS
  const upThresholdMs = budgetMs * 0.72; // <12ms for 60 FPS
  const samples = [];

  let active = Boolean(enabled);
  let destroyed = false;
  let baseTiles = clamp(Number(baseline.tiles3dDetail ?? 0.85), minDetail, 1);
  let baseTerrain = clamp(Number(baseline.terrainDetail ?? 0.85), minDetail, 1);
  let scale = 1; // 1.0 = full baseline detail; lower = scaled down
  let lastAdjustAt = -Infinity;
  let scaleDownCount = 0;
  let scaleUpCount = 0;

  function currentDetails() {
    const tiles3dDetail = Number(
      clamp(baseTiles * scale, minDetail, baseTiles).toFixed(3),
    );
    const terrainDetail = Number(
      clamp(baseTerrain * scale, minDetail, baseTerrain).toFixed(3),
    );
    return { tiles3dDetail, terrainDetail };
  }

  function applyScale() {
    if (destroyed || typeof quality?.set !== 'function') return;
    const patch = currentDetails();
    quality.set(patch);
    onScaleChange?.(diagnostics());
  }

  function onFrame(signal) {
    if (destroyed || !active || !signal) return;
    const cpuMs = Number(signal.cpuMs);
    const gpuMs = Number(signal.gpuMs);
    const frameMs = Math.max(
      Number.isFinite(cpuMs) ? cpuMs : 0,
      Number.isFinite(gpuMs) ? gpuMs : 0,
    );
    if (frameMs <= 0) return;

    const tNow = now();
    if (tNow - lastAdjustAt < cooldownMs) return;

    samples.push(frameMs);
    if (samples.length > windowSize) samples.shift();
    if (samples.length < Math.min(4, windowSize)) return;

    const avgMs = samples.reduce((a, b) => a + b, 0) / samples.length;

    const minScale = Math.min(
      1,
      minDetail / Math.max(baseTiles, baseTerrain, minDetail),
    );
    if (avgMs > downThresholdMs && scale > minScale + 1e-4) {
      scale = clamp(scale - stepDown, minScale, 1);
      lastAdjustAt = tNow;
      scaleDownCount += 1;
      samples.length = 0;
      applyScale();
    } else if (avgMs < upThresholdMs && scale < 1 - 1e-4) {
      scale = clamp(scale + stepUp, minScale, 1);
      lastAdjustAt = tNow;
      scaleUpCount += 1;
      samples.length = 0;
      applyScale();
    }
  }

  const unsubscribe =
    typeof quality?.signals?.on === 'function'
      ? quality.signals.on('frame', onFrame)
      : () => {};

  function setBaseline(next = {}) {
    if (Number.isFinite(Number(next.tiles3dDetail))) {
      baseTiles = clamp(Number(next.tiles3dDetail), minDetail, 1);
    }
    if (Number.isFinite(Number(next.terrainDetail))) {
      baseTerrain = clamp(Number(next.terrainDetail), minDetail, 1);
    }
    scale = 1;
    samples.length = 0;
    lastAdjustAt = -Infinity;
    onScaleChange?.(diagnostics());
  }

  function setEnabled(next) {
    const flag = Boolean(next);
    if (flag === active) return;
    active = flag;
    lastAdjustAt = -Infinity;
    samples.length = 0;
    if (!active && scale < 1) {
      scale = 1;
      applyScale();
    } else {
      onScaleChange?.(diagnostics());
    }
  }

  function diagnostics() {
    const details = currentDetails();
    return {
      enabled: active,
      scale: Number(scale.toFixed(3)),
      tiles3dDetail: details.tiles3dDetail,
      terrainDetail: details.terrainDetail,
      scaleDownCount,
      scaleUpCount,
      budgetMs: Number(budgetMs.toFixed(2)),
    };
  }

  return {
    onFrame,
    setBaseline,
    setEnabled,
    diagnostics,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribe?.();
      samples.length = 0;
    },
  };
}
