// A 1 km square of equal-area cells in the local tangent plane.
export const FLOOD_WIDTH = 1000;
export const FLOOD_GRID = 21;

export function floodOffsets() {
  const cell = FLOOD_WIDTH / FLOOD_GRID;
  return Array.from({ length: FLOOD_GRID ** 2 }, (_, i) => ({
    east: ((i % FLOOD_GRID) + 0.5) * cell - FLOOD_WIDTH / 2,
    north: (Math.floor(i / FLOOD_GRID) + 0.5) * cell - FLOOD_WIDTH / 2,
  }));
}

export function createFloodStudy({ store, open }) {
  if (!open) return { destroy() {} };
  let enabled = false;
  let rise = 1;
  let status = 'idle';
  let study;
  let abort;
  let reference = null;
  let heights = [];

  function publish() {
    // The sampled footprint is fixed during a scrub. Find the upper bound
    // without allocating a filtered copy or reprojecting the terrain.
    let wet = 0;
    const level = reference + rise;
    for (let end = heights.length; wet < end;) {
      const mid = (wet + end) >>> 1;
      if (heights[mid] <= level) wet = mid + 1;
      else end = mid;
    }
    store.publishFlood({
      enabled,
      rise,
      status,
      reference,
      location: study?.location,
      area: (wet * (FLOOD_WIDTH / FLOOD_GRID) ** 2) / 1e6,
      coverage: Math.round((1000 * heights.length) / FLOOD_GRID ** 2) / 10,
    });
  }

  function clear() {
    abort?.abort();
    study?.destroy();
    study = null;
    heights = [];
    reference = null;
  }

  async function locate() {
    clear();
    abort = new AbortController();
    const { signal } = abort;
    status = 'loading';
    publish();
    try {
      study = open(() => {
        if (signal.aborted) return;
        clear();
        status = 'no-centre';
        publish();
      });
      if (!study) {
        status = 'no-centre';
      } else {
        const samples = await study.sample(signal);
        if (signal.aborted) return;
        reference =
          samples.length === FLOOD_GRID ** 2
            ? samples[Math.floor(samples.length / 2)]
            : null;
        if (Number.isFinite(reference)) {
          heights = samples.filter(Number.isFinite).sort((a, b) => a - b);
          study.setLevel(reference + rise);
          status = 'ready';
        } else {
          status = 'no-height';
        }
      }
    } catch {
      if (signal.aborted) return;
      status = 'no-height';
    }
    if (status !== 'ready') clear();
    publish();
  }

  const token = store.connect({
    toggleFlood() {
      enabled = !enabled;
      if (enabled) return locate();
      clear();
      status = 'idle';
      publish();
    },
    recenterFlood() {
      if (enabled) return locate();
    },
    focusFlood() {
      study?.focus();
    },
    setFloodRise(value) {
      if (!Number.isFinite(value) || !enabled) return;
      const next = Math.max(0.5, Math.min(50, Math.round(value * 2) / 2));
      if (next === rise) return;
      rise = next;
      if (status === 'ready') study.setLevel(reference + rise);
      publish();
    },
  });
  publish();
  return {
    destroy() {
      clear();
      store.detach(token);
      store.publishFlood(null);
    },
  };
}
