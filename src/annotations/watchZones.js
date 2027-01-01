/**
 * Custom Watch Zones — Geofence & Real-Time Rule Engine (Y1-10).
 *
 * Turns any drawn GeoJSON Polygon / MultiPolygon into a persistent Watch Zone
 * with one or more trigger rules evaluated continuously against live streams
 * (active fires, earthquakes, and geotagged news).
 *
 * Evaluates local layer snapshots without requiring a mounted UI or viewer.
 */

import {
  formatWatchEntity,
  formatWatchRuleSummary,
  parseKeywords,
} from './watchZoneRules.js';
import { wrapLongitude } from '../geo/vector.js';
import { DRAW_COLORS } from './drawMarks.js';

export { formatWatchRuleSummary, parseKeywords };

export const WATCH_ZONE_STORAGE_KEY = 'gev:watch-zones:v1';
export const DEFAULT_EVAL_INTERVAL_MS = 10_000; // < 30s SLA (Issue #1 Y1-10)
export const MAX_EVAL_INTERVAL_MS = 30_000;
export const DEFAULT_COOLDOWN_MS = 60_000;
export const DEFAULT_MAX_EVENTS = 200;

export const WATCH_RULE_KINDS = Object.freeze([
  'fire',
  'earthquake',
  'news',
  'aircraft',
  'vessel',
]);

const CONFIDENCE_RANK = Object.freeze({
  low: 1,
  l: 1,
  nominal: 2,
  n: 2,
  medium: 2,
  high: 3,
  h: 3,
});

let idSerial = 0;
function nextId(prefix) {
  if (prefix === 'wz' && globalThis.crypto?.randomUUID) {
    return prefix + '-' + globalThis.crypto.randomUUID();
  }
  idSerial += 1;
  return `${prefix}-${Date.now().toString(36)}-${idSerial.toString(36)}`;
}

// ---------------------------------------------------------------------------
// Geofence Geometry (GeoJSON Polygon / MultiPolygon in [lon, lat] degrees)
// ---------------------------------------------------------------------------

/** Normalize longitude into [-180, 180]. */
function normLon(lon) {
  const n = Number(lon);
  if (!Number.isFinite(n)) return NaN;
  return n >= -180 && n <= 180 ? n : wrapLongitude(n);
}

/** Validate a GeoJSON Polygon or MultiPolygon geometry. */
export function isValidWatchGeometry(geometry) {
  const validRing = (ring) =>
    Array.isArray(ring) &&
    ring.length >= 4 &&
    ring.every(
      (p) =>
        Array.isArray(p) &&
        Number.isFinite(p[0]) &&
        Number.isFinite(p[1]) &&
        Math.abs(p[1]) <= 90,
    ) &&
    ring[0][0] === ring.at(-1)[0] &&
    ring[0][1] === ring.at(-1)[1];
  const validPolygon = (rings) =>
    Array.isArray(rings) && rings.length > 0 && rings.every(validRing);
  if (geometry?.type === 'Polygon') return validPolygon(geometry.coordinates);
  return (
    geometry?.type === 'MultiPolygon' &&
    Array.isArray(geometry.coordinates) &&
    geometry.coordinates.length > 0 &&
    geometry.coordinates.every(validPolygon)
  );
}

/** Compute axis-aligned bounding box `{ west, south, east, north }` for a geometry. */
export function geometryBounds(geometry) {
  if (!isValidWatchGeometry(geometry)) return null;
  const rings =
    geometry.type === 'Polygon'
      ? geometry.coordinates
      : geometry.coordinates.flat();
  let west = Infinity;
  let south = Infinity;
  let east = -Infinity;
  let north = -Infinity;
  for (const ring of rings) {
    for (const pt of ring) {
      const lon = normLon(pt?.[0]);
      const lat = Number(pt?.[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      if (lon < west) west = lon;
      if (lon > east) east = lon;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
    }
  }
  if (!Number.isFinite(west)) return null;
  return { west, south, east, north };
}

/** Ray-casting point-in-ring test with boundary segment inclusion. */
export function pointInRing(lon, lat, ring) {
  if (!Array.isArray(ring) || ring.length < 3) return false;
  // Unwrap the ring around its first vertex so a zone across 180° remains local.
  const meridian = ring[0][0];
  const unwrap = (x) => meridian + wrapLongitude(x - meridian);
  lon = unwrap(lon);
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = unwrap(Number(ring[i]?.[0]));
    const yi = Number(ring[i]?.[1]);
    const xj = unwrap(Number(ring[j]?.[0]));
    const yj = Number(ring[j]?.[1]);
    if (
      !Number.isFinite(xi) ||
      !Number.isFinite(yi) ||
      !Number.isFinite(xj) ||
      !Number.isFinite(yj)
    ) {
      continue;
    }
    // Check if point lies directly on the segment (within floating-point epsilon).
    const dx = xj - xi;
    const dy = yj - yi;
    const cross = (lon - xi) * dy - (lat - yi) * dx;
    if (
      Math.abs(cross) <= 1e-10 &&
      lon >= Math.min(xi, xj) - 1e-10 &&
      lon <= Math.max(xi, xj) + 1e-10 &&
      lat >= Math.min(yi, yj) - 1e-10 &&
      lat <= Math.max(yi, yj) + 1e-10
    ) {
      return true;
    }
    const intersects =
      yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Point-in-polygon check supporting outer ring + inner holes. */
function pointInPolygonRings(lon, lat, rings) {
  if (!Array.isArray(rings) || rings.length === 0) return false;
  if (!pointInRing(lon, lat, rings[0])) return false;
  for (let h = 1; h < rings.length; h += 1) {
    if (pointInRing(lon, lat, rings[h])) return false;
  }
  return true;
}

/** Whether `(lon, lat)` falls inside a GeoJSON Polygon or MultiPolygon. */
export function pointInGeometry(lon, lat, geometry, precomputedBounds = null) {
  if (lon == null || lat == null || lon === '' || lat === '') return false;
  const x = normLon(lon);
  const y = Number(lat);
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(y) > 90) {
    return false;
  }
  if (!precomputedBounds && !isValidWatchGeometry(geometry)) return false;
  const bounds = precomputedBounds || geometryBounds(geometry);
  if (
    bounds &&
    ((bounds.east - bounds.west <= 180 &&
      (x < bounds.west || x > bounds.east)) ||
      y < bounds.south ||
      y > bounds.north)
  ) {
    return false;
  }
  if (geometry.type === 'Polygon') {
    return pointInPolygonRings(x, y, geometry.coordinates);
  }
  return geometry.coordinates.some((rings) => pointInPolygonRings(x, y, rings));
}

// ---------------------------------------------------------------------------
// Rule Normalization & Matching
// ---------------------------------------------------------------------------

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Normalize a single trigger rule object, or return null if invalid. */
export function normalizeWatchRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = cleanString(raw.kind).toLowerCase();
  if (!WATCH_RULE_KINDS.includes(kind)) return null;
  const id = cleanString(raw.id) || nextId('rule');
  const enabled = raw.enabled !== false;

  if (kind === 'fire') {
    const conf = cleanString(raw.minConfidence).toLowerCase();
    return {
      id,
      kind,
      enabled,
      minFrpMw: Math.max(0, finiteOrNull(raw.minFrpMw) ?? 0),
      minConfidence:
        conf === 'low' || conf === 'nominal' || conf === 'high' ? conf : '',
    };
  }
  if (kind === 'earthquake') {
    return {
      id,
      kind,
      enabled,
      minMagnitude: Math.max(0, finiteOrNull(raw.minMagnitude) ?? 2.5),
      maxDepthKm: finiteOrNull(raw.maxDepthKm),
    };
  }
  if (kind === 'aircraft' || kind === 'vessel') {
    const identifier = cleanString(raw.identifier).toUpperCase();
    const category = cleanString(raw.category).toUpperCase();
    if (
      (!identifier && !category) ||
      (kind === 'vessel' && identifier && !/^\d{9}$/.test(identifier))
    )
      return null;
    return { id, kind, enabled, identifier, category };
  }
  // news
  return {
    id,
    kind: 'news',
    enabled,
    keywords: parseKeywords(raw.keywords),
    matchAll: raw.matchAll === true,
  };
}

/** Normalize a Watch Zone definition, or return null if geometry is invalid. */
export function normalizeWatchZone(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (!isValidWatchGeometry(raw.geometry)) return null;
  const bounds = geometryBounds(raw.geometry);
  if (!bounds) return null;
  const rules = (Array.isArray(raw.rules) ? raw.rules : [])
    .map(normalizeWatchRule)
    .filter(Boolean);
  const now = Date.now();
  return {
    id: cleanString(raw.id) || nextId('wz'),
    markId: cleanString(raw.markId) || null,
    name: cleanString(raw.name) || 'Watch Zone',
    color: DRAW_COLORS.includes(raw.color) ? raw.color : 'amber',
    enabled: raw.enabled !== false,
    geometry: raw.geometry,
    bounds,
    rules,
    cooldownMs: Math.max(
      0,
      finiteOrNull(raw.cooldownMs) ?? DEFAULT_COOLDOWN_MS,
    ),
    createdAt: finiteOrNull(raw.createdAt) ?? now,
    updatedAt: finiteOrNull(raw.updatedAt) ?? now,
  };
}

function confidenceRank(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value >= 80) return 3;
    if (value >= 30) return 2;
    return 1;
  }
  const key = cleanString(String(value ?? '')).toLowerCase();
  return CONFIDENCE_RANK[key] ?? 0;
}

/**
 * Evaluate whether a single normalized live stream entity matches a rule.
 * Spatial containment is checked separately before calling this helper.
 */
export function entityMatchesRule(rule, entity) {
  if (!rule || rule.enabled === false || !entity) return false;

  if (rule.kind === 'fire') {
    const frp = Number(entity.frp ?? 0);
    if (rule.minFrpMw > 0 && (!Number.isFinite(frp) || frp < rule.minFrpMw)) {
      return false;
    }
    if (rule.minConfidence) {
      const minRank = confidenceRank(rule.minConfidence);
      if (confidenceRank(entity.confidence) < minRank) return false;
    }
    return true;
  }

  if (rule.kind === 'earthquake') {
    const mag = Number(entity.mag ?? entity.magnitude);
    if (!Number.isFinite(mag) || mag < rule.minMagnitude) return false;
    if (rule.maxDepthKm !== null) {
      const depth = Number(entity.depthKm);
      if (
        entity.depthKm == null ||
        !Number.isFinite(depth) ||
        depth > rule.maxDepthKm
      )
        return false;
    }
    return true;
  }

  if (rule.kind === 'aircraft' || rule.kind === 'vessel') {
    if (entity.virtual || entity.simulated) return false;
    const air = rule.kind === 'aircraft';
    const exact = (value, filter) =>
      !filter ||
      String(value ?? '')
        .trim()
        .toUpperCase() === filter;
    const categories = air
      ? [entity.typeCode, entity.aircraftClass]
      : [entity.vesselCategory, entity.shipType, entity.typeBroad];
    return (
      exact(air ? entity.callsign : entity.mmsi, rule.identifier) &&
      categories.some((value) => exact(value, rule.category))
    );
  }
  if (rule.kind === 'news') {
    if (!rule.keywords || rule.keywords.length === 0) return true;
    const haystack = [
      entity.title,
      entity.summary,
      entity.category,
      entity.place,
      entity.source,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (!haystack) return false;
    return rule.matchAll
      ? rule.keywords.every((kw) => haystack.includes(kw))
      : rule.keywords.some((kw) => haystack.includes(kw));
  }

  return false;
}

// ---------------------------------------------------------------------------
// Real-Time Watch Zone Engine
// ---------------------------------------------------------------------------

/**
 * Create a Watch Zone manager and real-time rule evaluation engine.
 *
 * @param {object} [options]
 * @param {() => Record<string, object[]>} [options.readStreams]
 *   Returns `{ fire: [], earthquake: [], news: [] }`.
 * @param {number} [options.intervalMs=10000] Evaluation poll interval (clamped <= 30s).
 * @param {number} [options.maxEvents=200] Maximum trigger events retained.
 * @param {Storage|null} [options.storage] Persistence backend (defaults to localStorage).
 * @param {string} [options.storageKey] Key used in storage.
 * @param {() => number} [options.now] Clock function (injectable for tests).
 */
export function createWatchZoneEngine({
  readStreams = () => ({}),
  intervalMs = DEFAULT_EVAL_INTERVAL_MS,
  maxEvents = DEFAULT_MAX_EVENTS,
  storage,
  storageKey = WATCH_ZONE_STORAGE_KEY,
  now = () => Date.now(),
} = {}) {
  // Access to the browser's storage getter can itself be denied. Resolve
  // it again on retry, and never replace an unread or concurrently edited list.
  const backend = () =>
    storage === undefined ? globalThis.localStorage : storage;
  let lastStored = null;
  let storageStatus = 'saved';
  let coverage = {};
  let unsubscribe;
  let queued = false;
  const zones = new Map();
  const events = [];
  const cooldowns = new Map(); // `${zoneId}|${ruleId}|${entityKey}` -> expiresAtMs
  const listeners = new Set();
  const triggerListeners = new Set();
  let timer = null;
  let running = false;
  let destroyed = false;
  let lastEvaluatedAt = null;

  const historyLimit = Number.isFinite(maxEvents)
    ? Math.max(0, Math.floor(maxEvents))
    : DEFAULT_MAX_EVENTS;
  const clampedIntervalMs = Math.max(
    250,
    Math.min(
      MAX_EVAL_INTERVAL_MS,
      Number(intervalMs) || DEFAULT_EVAL_INTERVAL_MS,
    ),
  );

  function loadPersisted() {
    try {
      const store = backend();
      if (!store) {
        storageStatus = 'unavailable';
        return;
      }
      const raw = store.getItem(storageKey);
      if (raw == null) return;
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) {
        storageStatus = 'conflict';
        return;
      }
      for (const entry of parsed) {
        // Annotation identifiers restart with each board. Older v1 entries
        // contain them, but a saved polygon already has all its geometry.
        const zone = normalizeWatchZone({ ...entry, markId: null });
        if (!zone || zones.has(zone.id)) {
          storageStatus = 'conflict';
          continue;
        }
        zones.set(zone.id, zone);
      }
      if (storageStatus === 'saved') lastStored = raw;
    } catch {
      storageStatus = 'unavailable';
    }
  }

  function persist() {
    try {
      const store = backend();
      if (!store) {
        storageStatus = 'unavailable';
        return false;
      }
      if ((store.getItem(storageKey) ?? null) !== lastStored) {
        storageStatus = 'conflict';
        return false;
      }
      const raw = JSON.stringify(
        [...zones.values()].map(({ markId, ...zone }) => zone),
      );
      store.setItem(storageKey, raw);
      lastStored = raw;
      storageStatus = 'saved';
      return true;
    } catch {
      storageStatus = 'unsaved';
      return false;
    }
  }

  function retrySave() {
    if (destroyed) return false;
    const saved = persist();
    emitChange();
    return saved;
  }

  function emitChange() {
    if (destroyed) return;
    const state = snapshot();
    for (const listener of listeners) {
      try {
        listener(state);
      } catch (error) {
        console.warn('[watchZones] listener error', error);
      }
    }
  }

  function snapshot() {
    const zoneList = [...zones.values()].map((zone) => ({
      ...zone,
      rules: zone.rules.map((r) => ({
        ...r,
        summary: formatWatchRuleSummary(r),
      })),
    }));
    const unreadCount = events.reduce(
      (count, ev) => count + (ev.acknowledged ? 0 : 1),
      0,
    );
    return {
      running,
      intervalMs: clampedIntervalMs,
      lastEvaluatedAt,
      storageStatus,
      coverage: { ...coverage },
      zones: zoneList,
      events: events.map((ev) => ({ ...ev })),
      unreadCount,
    };
  }

  function upsertZone(raw) {
    if (destroyed) return null;
    // Only a durable zone ID authorizes an edit. A second create for
    // the same live drawing must not implicitly overwrite its rules.
    const existing = raw?.id ? zones.get(raw.id) : null;
    if (raw?.id && !existing) return null;
    if (!existing && raw?.markId && getZoneByMarkId(raw.markId)) return null;
    if (existing && raw.markId != null && raw.markId !== existing.markId)
      return null;
    const merged = existing
      ? {
          ...existing,
          ...raw,
          id: existing.id,
          createdAt: existing.createdAt,
          updatedAt: now(),
        }
      : { ...raw, createdAt: now(), updatedAt: now() };
    const zone = normalizeWatchZone(merged);
    if (!zone || (!existing && zones.has(zone.id))) return null;
    zones.set(zone.id, zone);
    persist();
    emitChange();
    return zone;
  }

  function removeZone(zoneId) {
    if (destroyed || !zones.has(zoneId)) return false;
    zones.delete(zoneId);
    for (const key of cooldowns.keys()) {
      if (key.startsWith(`${zoneId}|`)) cooldowns.delete(key);
    }
    persist();
    emitChange();
    return true;
  }

  function getZoneByMarkId(markId) {
    if (!markId) return null;
    return [...zones.values()].find((z) => z.markId === markId) ?? null;
  }

  // A board clear (including one issued by voice) ends the live association.
  // The zone remains editable independently by its durable ID.
  function detachMissingMarks(ids) {
    for (const zone of zones.values()) {
      if (zone.markId && !ids.has(zone.markId)) {
        zones.set(zone.id, { ...zone, markId: null });
      }
    }
  }

  function removeByMarkId(markId) {
    const zone = getZoneByMarkId(markId);
    return zone ? removeZone(zone.id) : false;
  }

  function syncMark(markId, patch = {}) {
    if (destroyed || !markId) return false;
    let changed = false;
    for (const zone of zones.values()) {
      if (zone.markId !== markId) continue;
      const next = normalizeWatchZone({
        ...zone,
        ...(typeof patch.name === 'string' && patch.name.trim()
          ? { name: patch.name.trim() }
          : {}),
        ...(DRAW_COLORS.includes(patch.color) ? { color: patch.color } : {}),
        ...(isValidWatchGeometry(patch.geometry)
          ? { geometry: patch.geometry }
          : {}),
        updatedAt: now(),
      });
      if (next) {
        zones.set(zone.id, next);
        changed = true;
      }
    }
    if (changed) {
      persist();
      emitChange();
    }
    return changed;
  }

  function setZoneEnabled(zoneId, enabled) {
    const zone = zones.get(zoneId);
    if (destroyed || !zone) return false;
    const nextEnabled = Boolean(enabled);
    if (zone.enabled === nextEnabled) return true;
    zones.set(zoneId, { ...zone, enabled: nextEnabled, updatedAt: now() });
    persist();
    emitChange();
    return true;
  }

  function evaluateNow(explicitStreams = null) {
    if (destroyed) return [];
    const activeZones = [...zones.values()].filter(
      (z) => z.enabled && z.rules.some((r) => r.enabled !== false),
    );
    const evalTime = now();
    lastEvaluatedAt = evalTime;
    for (const [key, until] of cooldowns) {
      if (until <= evalTime) cooldowns.delete(key);
    }
    const areas = {};
    for (const zone of activeZones) {
      const kinds = new Set(
        zone.rules.filter((r) => r.enabled).map((r) => r.kind),
      );
      for (const kind of kinds) (areas[kind] ??= []).push(zone.bounds);
    }
    const previousCoverage = coverage;
    coverage = {};
    if (activeZones.length === 0) {
      if (Object.keys(previousCoverage).length) emitChange();
      return [];
    }

    let streams = explicitStreams;
    if (!streams) {
      try {
        streams = readStreams(areas) || {};
        coverage = readStreams.coverage ?? {};
      } catch (error) {
        coverage = Object.fromEntries(
          Object.keys(areas).map((kind) => [kind, 'unavailable']),
        );
        emitChange();
        console.warn('[watchZones] stream read failed', error);
        return [];
      }
    }

    const freshEvents = [];

    for (const zone of activeZones) {
      // A feed callback may have removed or replaced the zone during the read.
      if (destroyed || zones.get(zone.id) !== zone) continue;
      for (const rule of zone.rules) {
        if (rule.enabled === false) continue;
        let summary;
        const candidates = Array.isArray(streams[rule.kind])
          ? streams[rule.kind]
          : [];
        for (const entity of candidates) {
          if (
            !pointInGeometry(
              entity?.lon,
              entity?.lat,
              zone.geometry,
              zone.bounds,
            )
          ) {
            continue;
          }
          if (!entityMatchesRule(rule, entity)) continue;

          const entityKey = String(entity.id ?? `${entity.lat},${entity.lon}`);
          const dedupeKey = `${zone.id}|${rule.id}|${entityKey}`;
          if (cooldowns.has(dedupeKey)) continue;
          if (zone.cooldownMs > 0)
            cooldowns.set(dedupeKey, evalTime + zone.cooldownMs);
          // Only retain the display fields, never the full news/feed record.
          const subject =
            rule.kind === 'aircraft' || rule.kind === 'vessel'
              ? { id: entity.callsign || entity.mmsi || entityKey }
              : rule.kind === 'fire'
                ? { frp: entity.frp }
                : rule.kind === 'news'
                  ? { title: entity.title }
                  : {
                      mag: entity.mag ?? entity.magnitude,
                      place: entity.place,
                    };
          const event = {
            id: nextId('wze'),
            deliveryKey: JSON.stringify([
              zone.id,
              rule.id,
              entityKey,
              evalTime,
            ]),
            zoneId: zone.id,
            zoneName: zone.name,
            markId: zone.markId,
            ruleId: rule.id,
            ruleKind: rule.kind,
            rule,
            ruleSummary: (summary ??= formatWatchRuleSummary(rule)),
            entityId: entityKey,
            subject,
            entityLabel: formatWatchEntity(rule.kind, subject),
            layerId: entity.layerId || rule.kind,
            lat: Number(entity.lat),
            lon: Number(entity.lon),
            triggeredAt: evalTime,
            acknowledged: false,
          };
          freshEvents.push(event);
        }
      }
    }

    if (freshEvents.length > 0) {
      // Bound history before prepending. Shifting the entire list once for
      // every detection makes a large matching batch quadratic.
      const keep = Math.min(freshEvents.length, historyLimit);
      events.length = Math.min(events.length, historyLimit - keep);
      for (
        let index = freshEvents.length - keep;
        index < freshEvents.length;
        index++
      ) {
        events.unshift(freshEvents[index]);
      }
      for (const [index, ev] of freshEvents.entries()) {
        for (const cb of triggerListeners) {
          try {
            cb(ev, index, freshEvents.length);
          } catch (error) {
            console.warn('[watchZones] trigger callback error', error);
          }
        }
      }
      emitChange();
    } else if (JSON.stringify(previousCoverage) !== JSON.stringify(coverage)) {
      emitChange();
    }
    return freshEvents;
  }

  function start() {
    if (destroyed || running) return false;
    running = true;
    // Layer update bursts often land together. Read once outside the manager's
    // notification stack and keep polling for providers without notifications.
    unsubscribe = readStreams.subscribe?.(() => {
      if (queued || !running) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (running) evaluateNow();
      });
    });
    timer = setInterval(() => {
      evaluateNow();
    }, clampedIntervalMs);
    if (typeof timer?.unref === 'function') timer.unref();
    if (zones.size) evaluateNow();
    emitChange();
    return true;
  }

  function stop() {
    if (!running && !timer) return false;
    running = false;
    unsubscribe?.();
    unsubscribe = null;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    emitChange();
    return true;
  }

  function acknowledgeEvent(eventId) {
    const ev = events.find((item) => item.id === eventId);
    if (!ev || ev.acknowledged) return false;
    ev.acknowledged = true;
    emitChange();
    return true;
  }

  function acknowledgeAll() {
    let changed = false;
    for (const ev of events) {
      if (!ev.acknowledged) {
        ev.acknowledged = true;
        changed = true;
      }
    }
    if (changed) emitChange();
    return changed;
  }

  function clearEvents() {
    if (events.length === 0) return false;
    events.length = 0;
    emitChange();
    return true;
  }

  loadPersisted();

  return {
    get running() {
      return running;
    },
    get intervalMs() {
      return clampedIntervalMs;
    },
    listZones: () => [...zones.values()],
    getZone: (id) => zones.get(id) ?? null,
    getZoneByMarkId,
    detachMissingMarks,
    retrySave,
    listEvents: () => events.map((ev) => ({ ...ev })),
    snapshot,
    upsertZone,
    removeZone,
    removeByMarkId,
    syncMark,
    setZoneEnabled,
    evaluateNow,
    start,
    stop,
    acknowledgeEvent,
    acknowledgeAll,
    clearEvents,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onTrigger(callback) {
      if (typeof callback !== 'function') return () => {};
      triggerListeners.add(callback);
      return () => triggerListeners.delete(callback);
    },
    destroy() {
      if (destroyed) return;
      stop();
      destroyed = true;
      listeners.clear();
      triggerListeners.clear();
      cooldowns.clear();
    },
  };
}
