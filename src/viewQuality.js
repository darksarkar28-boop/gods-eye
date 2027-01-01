/**
 * Graphics quality, Low-End GPU Mode, Dynamic Tile Resolution Scaling, and
 * 2.5D Fallback in the Display panel (Y1-14). Auto resolves once per renderer boot.
 */
import {
  createDynamicTileScaler,
  detectHardwareTier,
} from './render/hardwareTier.js';
import { recordFrameTiming, setLowEndMode } from './renderGovernor.js';

const STORAGE_KEY = 'godsEyeView.qualityPreset';
const MODE_25D_KEY = 'godsEyeView.mode25d';
const DYNAMIC_SCALE_KEY = 'godsEyeView.dynamicScaling';

export const PRESETS = Object.freeze({
  low: Object.freeze({
    dprCap: 1,
    msaa: 0,
    tiles3dDetail: 0.25,
    terrainDetail: 0.3,
    shadows: false,
  }),
  balanced: Object.freeze({
    dprCap: 1.5,
    msaa: 2,
    tiles3dDetail: 0.55,
    terrainDetail: 0.6,
  }),
  high: Object.freeze({
    dprCap: 2,
    msaa: 4,
    tiles3dDetail: 0.85,
    terrainDetail: 0.85,
  }),
  ultra: Object.freeze({
    dprCap: Infinity,
    msaa: 4,
    tiles3dDetail: 1,
    terrainDetail: 1,
  }),
});

const isPreset = (value) =>
  typeof value === 'string' &&
  (value === 'auto' || Object.hasOwn(PRESETS, value));

/**
 * @param {object} options
 * @param {import('./render/contract/quality').QualityPort} [options.quality]
 * @param {object} options.store The Display store.
 * @param {Storage} [options.storage]
 */
export function createViewQuality({ quality, store, storage }) {
  let preset = 'auto';
  let savedMode25d;
  let dynamicScaling = true;
  try {
    storage ??= globalThis.localStorage;
    const saved = storage?.getItem(STORAGE_KEY);
    if (isPreset(saved)) preset = saved;
    const saved25d = storage?.getItem(MODE_25D_KEY);
    if (saved25d === 'true' || saved25d === 'false') {
      savedMode25d = saved25d === 'true';
    }
    const savedDyn = storage?.getItem(DYNAMIC_SCALE_KEY);
    if (savedDyn === 'true' || savedDyn === 'false') {
      dynamicScaling = savedDyn === 'true';
    }
  } catch {
    // Storage can be inaccessible in embedded or private browsing.
  }

  let probe;
  try {
    probe = quality?.probe?.();
  } catch {
    // The device facts can be inaccessible even when quality can be set.
  }
  const hardware = detectHardwareTier(probe);
  const browser = probe?.browser;
  const auto = hardware.recommendedPreset;
  const dpr = browser?.devicePixelRatio ?? globalThis.devicePixelRatio;
  const nativeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const knobs = probe?.knobs ?? quality?.knobs?.();
  let available = typeof quality?.set === 'function';
  const modeKnob = knobs?.find((item) => item.key === 'mode25d');
  let mode25dSupported = available && Boolean(modeKnob);
  let mode25d = modeKnob?.default === true;
  const hasTiming = typeof quality?.signals?.on === 'function';
  const dynamicScalingSupported =
    available &&
    hasTiming &&
    (!knobs ||
      knobs.some(
        ({ key }) => key === 'tiles3dDetail' || key === 'terrainDetail',
      ));

  let scaler = null;

  function publishPerf() {
    store.publishPerformance?.({
      tier: hardware.tier,
      lowEndGpu: hardware.lowEndGpu,
      reasons: hardware.reasons,
      mode25d,
      mode25dSupported,
      dynamicScaling,
      dynamicScalingSupported,
      tileScale: scaler ? scaler.diagnostics().scale : 1,
    });
  }

  function apply() {
    const resolved = preset === 'auto' ? auto : preset;
    const { dprCap, ...details } = PRESETS[resolved];
    const patch = { pixelRatio: Math.min(nativeDpr, dprCap), ...details };
    if (knobs) {
      for (const key of Object.keys(patch)) {
        const knob = knobs.find((item) => item.key === key);
        if (!knob) delete patch[key];
        else if (key === 'msaa' && knob.options) {
          const allowed = knob.options.filter((n) => n <= patch.msaa);
          if (allowed.length) patch.msaa = Math.max(...allowed);
          else delete patch.msaa;
        }
      }
    }
    const keys = Object.keys(patch);
    if (available && keys.length) {
      const ignored = quality.set(patch) ?? [];
      available = keys.some((key) => !ignored.includes(key));
    } else available = false;

    setLowEndMode(resolved === 'low');
    scaler?.setBaseline({
      tiles3dDetail: details.tiles3dDetail,
      terrainDetail: details.terrainDetail,
    });
    store.publishQuality({ preset, resolved, available });
    publishPerf();
  }

  if (dynamicScalingSupported) {
    scaler = createDynamicTileScaler({
      quality,
      enabled: dynamicScaling,
      onScaleChange: () => publishPerf(),
    });
  }

  const offFrameTiming = hasTiming
    ? quality.signals.on('frame', (signal) => {
        const frameMs = Math.max(
          Number(signal?.cpuMs) || 0,
          Number(signal?.gpuMs) || 0,
        );
        if (frameMs > 0) recordFrameTiming(frameMs);
      })
    : () => {};

  function applyMode25d(next) {
    if (!mode25dSupported || next === mode25d) return false;
    const ignored = quality.set({ mode25d: next }) ?? [];
    if (ignored.includes('mode25d')) {
      mode25dSupported = false;
      publishPerf();
      return false;
    }
    mode25d = next;
    publishPerf();
    return true;
  }

  const token = store.connect({
    setQualityPreset(next) {
      if (!available || !isPreset(next) || preset === next) return;
      preset = next;
      apply();
      try {
        storage?.setItem(STORAGE_KEY, preset);
      } catch {
        // The choice lasts this visit.
      }
    },
    setMode25d(next) {
      if (!applyMode25d(Boolean(next))) return;
      try {
        storage?.setItem(MODE_25D_KEY, String(mode25d));
      } catch {
        // The choice lasts this visit.
      }
    },
    setDynamicScaling(next) {
      const flag = Boolean(next);
      if (!dynamicScalingSupported || flag === dynamicScaling) return;
      dynamicScaling = flag;
      scaler?.setEnabled(dynamicScaling);
      publishPerf();
      try {
        storage?.setItem(DYNAMIC_SCALE_KEY, String(dynamicScaling));
      } catch {
        // The choice lasts this visit.
      }
    },
  });

  apply();
  applyMode25d(savedMode25d ?? hardware.recommended25d);

  return {
    // Decide once at boot. A capable integrated GPU can skip the globe
    // fly-in without lowering its steady-state graphics quality.
    fastStart:
      mode25d ||
      preset === 'low' ||
      (preset === 'auto' && (hardware.lowEndGpu || hardware.integratedGpu)),
    destroy() {
      offFrameTiming?.();
      scaler?.destroy();
      setLowEndMode(false);
      store.detach(token);
      store.publishQuality(null);
      store.publishPerformance?.(null);
    },
  };
}
