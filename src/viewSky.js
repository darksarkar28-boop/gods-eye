/**
 * The sky the user chooses in the Display panel's Sky group: the
 * atmosphere, sun lighting (day and night by scene time), the sun and moon,
 * the stars and the Milky Way's brightness, through the renderer's
 * `globe.sky`. The choice is kept across visits; what the user has not set
 * stays as the renderer draws it. Distance fog is left to the styles that
 * switch it (infrared).
 */
import { groundAtViewCentre } from './render/viewCentre.js';
import { icrfToFixedAxes } from './sky/icrf.js';
import { localSunAngles, sunStudyTime } from './sky/sunStudy.js';
import { setSkyPreviewTime, viewerSkyTime } from './time/viewerClock.js';
import { findCamera, findFrame, findGlobe } from './render/rendererOf.js';

const STORAGE_KEY = 'godsEyeView.viewSky';
/** The switches the panel lists, in its order. */
const SKY_SWITCHES = Object.freeze([
  'atmosphere',
  'lighting',
  'sun',
  'moon',
  'stars',
]);

/** The saved choice: only the settings the user set, each checked. */
function readSaved(storage) {
  try {
    const saved = JSON.parse(storage?.getItem(STORAGE_KEY) ?? 'null');
    if (!saved || typeof saved !== 'object') return {};
    const choice = {};
    for (const key of SKY_SWITCHES)
      if (typeof saved[key] === 'boolean') choice[key] = saved[key];
    const milkyWay = Number(saved.milkyWay);
    if (Number.isFinite(milkyWay))
      choice.milkyWay = Math.min(1, Math.max(0, milkyWay));
    return choice;
  } catch {
    return {};
  }
}

/**
 * @param {object} viewer The scene host a renderer is bound to.
 * @param {object} options
 * @param {{publishSky: Function, connect: Function, detach: Function}} options.store
 *   The Display store: the panel's Sky group and its controls.
 * @param {Storage} [options.storage]
 * @returns {{destroy: () => void}}
 */
export function createViewSky(
  viewer,
  { store, storage = globalThis.localStorage },
) {
  const sky = findGlobe(viewer)?.sky ?? null;
  if (!sky) {
    store.publishSky(null);
    return { destroy() {} };
  }
  const choice = readSaved(storage);
  if (Object.keys(choice).length) sky.set(choice);

  let preview = null;
  let releaseShadows = null;
  let offMove = null;
  let offPrecision = null;

  // A stationary camera never fires moveEnd when Cesium finishes loading
  // its rotation tables. Refresh the fallback angles on the first frame
  // drawn with precise axes for the currently selected instant.
  function previewAt(ms) {
    offPrecision?.();
    offPrecision = null;
    preview = ms;
    setSkyPreviewTime(viewer, ms);
    if (icrfToFixedAxes(ms)) return;
    offPrecision = findFrame(viewer)?.on('postRender', () => {
      if (preview !== ms || !icrfToFixedAxes(ms)) return;
      offPrecision?.();
      offPrecision = null;
      publish();
    });
  }

  function studyView() {
    if (preview === null) return null;
    const date = new Date(preview);
    const iso = date.toISOString();
    const ground = groundAtViewCentre(viewer);
    return {
      date: iso.slice(0, 10),
      time: iso.slice(11, 16),
      minute: date.getUTCHours() * 60 + date.getUTCMinutes(),
      angles: ground ? localSunAngles(ground.position, preview) : null,
    };
  }

  function stopStudy() {
    if (preview === null) return;
    offPrecision?.();
    offPrecision = null;
    offMove?.();
    offMove = null;
    preview = null;
    const release = releaseShadows;
    releaseShadows = null;
    try {
      release();
    } finally {
      setSkyPreviewTime(viewer, null);
    }
  }

  function publish() {
    const shown = sky.get();
    store.publishSky({
      canStudy: Boolean(sky.beginSunStudy),
      study: studyView(),
      switches: Object.fromEntries(
        SKY_SWITCHES.map((key) => [key, Boolean(shown[key])]),
      ),
      milkyWay: Math.round((shown.milkyWay ?? 0) * 100),
    });
  }

  function save() {
    try {
      storage?.setItem(STORAGE_KEY, JSON.stringify(choice));
    } catch {
      // Private mode: the choice lasts the visit.
    }
  }

  function apply(change) {
    Object.assign(choice, change);
    sky.set(change);
    save();
    publish();
  }

  let destroyed = false;
  const token = store.connect({
    toggleSunStudy() {
      if (!sky.beginSunStudy) return;
      if (preview === null) {
        const ms = Math.floor(viewerSkyTime(viewer) / 60000) * 60000;
        releaseShadows = sky.beginSunStudy();
        previewAt(ms);
        offMove = findCamera(viewer)?.on('moveEnd', publish);
      } else stopStudy();
      publish();
    },
    setSunStudyTime(date, minute) {
      const ms = sunStudyTime(date, minute);
      if (preview === null || ms === null || ms === preview) return;
      previewAt(ms);
      publish();
    },
    setSkySwitch(key, on) {
      if (!SKY_SWITCHES.includes(key)) return;
      apply({ [key]: Boolean(on) });
    },
    setSkyMilkyWay(pct) {
      const value = Number(pct) / 100;
      if (!Number.isFinite(value)) return;
      apply({ milkyWay: Math.min(1, Math.max(0, value)) });
    },
  });

  publish();

  return {
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopStudy();
      if (token) store.detach(token);
      store.publishSky(null);
    },
  };
}
