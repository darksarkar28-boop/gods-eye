import { claimPointer, releasePointer } from '../data/inputOwnership.js';
import { exclusiveSurfaceActive } from '../exclusiveSurfaces.js';
import { isGeoPoint } from '../geoDistance.js';
import { projectSpread, readSlope } from './spread.js';

/**
 * One session-local preview. Only the current point owns a request. The
 * slider reuses its two small readings and never retains the global grid.
 */
export function createWildfireTool({
  publish,
  input,
  pick,
  readWind,
  terrain,
  createDrawing,
  frameCone,
  closeSheet,
  documentRef = globalThis.document,
  windowRef = globalThis.window,
}) {
  let disposed = false;
  let lease = null;
  let unbind = null;
  let request = null;
  let drawing = null;
  let hours = 6;
  let point = null;
  let wind = null;
  let ground = null;
  let preview = null;
  let missed = false;
  let collapsed = false;

  // A synthetic footprint must not remain on an unlabelled globe, or
  // become part of an unrelated presentation. Observe only while in use.
  const hidden = () =>
    exclusiveSurfaceActive(documentRef) ||
    documentRef.body.classList.contains('stories-mode');
  const modes = new windowRef.MutationObserver(() => {
    if (hidden()) clear();
  });

  function present() {
    if (point || lease)
      modes.observe(documentRef.body, {
        attributes: true,
        attributeFilter: ['class'],
      });
    else modes.disconnect();
    publish({
      collapsed,
      placing: !!lease,
      missed,
      point,
      hours,
      loading: !!request,
      wind,
      grade: ground?.slope?.grade ?? null,
      fire: preview?.fire.bearing ?? null,
      smoke: preview?.smoke.bearing ?? null,
      speed: preview?.speed ?? null,
    });
  }

  function redraw() {
    preview = projectSpread(point, wind, ground, hours);
    drawing.show(point, preview);
    present();
  }

  function release() {
    if (!lease) return;
    unbind();
    unbind = null;
    releasePointer(lease);
    lease = null;
    missed = false;
  }

  function stopPlacement() {
    release();
    present();
  }

  function onKey(event) {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    event.stopImmediatePropagation();
    stopPlacement();
  }

  function place(position) {
    if (!lease) return;
    const picked = pick(position);
    if (!isGeoPoint(picked)) {
      missed = true;
      present();
      return;
    }
    void start(picked, 'test');
  }

  function togglePlacement() {
    if (disposed || hidden()) return;
    if (lease) return stopPlacement();
    closeSheet?.();
    const token = claimPointer('wildfire', {
      onLost: () => {
        if (lease === token) stopPlacement();
      },
    });
    lease = token;
    const dispatcher = input();
    const off = dispatcher.onPointer(
      'click',
      (event) => place(event.position),
      { lease },
    );
    const restore = dispatcher.suppressStockClicks();
    documentRef.addEventListener('keydown', onKey, true);
    documentRef.body.classList.add('gev-wildfire-pick');
    unbind = () => {
      off();
      restore();
      documentRef.removeEventListener('keydown', onKey, true);
      documentRef.body.classList.remove('gev-wildfire-pick');
    };
    present();
  }

  async function start(origin, source, refresh = false) {
    if (disposed || hidden() || !isGeoPoint(origin)) return;
    if (source === 'firms' && !refresh) closeSheet?.();
    collapsed = false;
    release();
    request?.abort();
    const current = new AbortController();
    request = current;
    point = { lat: origin.lat, lon: origin.lon, source };
    wind = ground = preview = null;
    drawing ??= createDrawing();
    drawing.show(point, null);
    present();

    // A missing DEM leaves a labelled wind-only scenario. A missing wind
    // produces no footprint unless the user explicitly selects an example.
    const [field, relief] = await Promise.allSettled([
      readWind(point, { signal: current.signal, refresh }),
      readSlope(terrain, point, current.signal),
    ]);
    if (request !== current) return;
    request = null;
    wind = field.status === 'fulfilled' ? field.value : null;
    ground = relief.status === 'fulfilled' ? relief.value : null;
    redraw();
  }

  function clear() {
    if (disposed) return;
    release();
    request?.abort();
    request = null;
    drawing?.destroy();
    drawing = null;
    point = wind = ground = preview = null;
    hours = 6;
    collapsed = false;
    present();
  }

  const actions = {
    foldWildfire(value) {
      if (!point || lease) return;
      collapsed = Boolean(value);
      present();
    },
    placeWildfire: togglePlacement,
    useWildfireCenter: () => place(null),
    previewFire: (origin) => start(origin, 'firms'),
    refreshWildfire: () => point && start(point, point.source, true),
    exampleWildfire() {
      if (!point || preview || request) return;
      wind = { u: 4, v: 3, model: 'example' };
      redraw();
    },
    wildfireHours(value) {
      if (
        !preview ||
        !Number.isInteger(value) ||
        value < 6 ||
        value > 24 ||
        value === hours
      )
        return;
      hours = value;
      redraw();
    },
    frameWildfire(kind) {
      if (preview && (kind === 'fire' || kind === 'smoke'))
        frameCone(preview[kind].ring, ground?.height ?? 0);
    },
    clearWildfire: clear,
  };
  windowRef.addEventListener('gev:globe-reset', clear);
  present();
  return {
    actions,
    destroy() {
      if (disposed) return;
      clear();
      disposed = true;
      windowRef.removeEventListener('gev:globe-reset', clear);
      publish(null);
    },
  };
}
