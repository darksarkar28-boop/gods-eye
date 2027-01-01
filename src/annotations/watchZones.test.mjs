import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_EVAL_INTERVAL_MS,
  MAX_EVAL_INTERVAL_MS,
  WATCH_ZONE_STORAGE_KEY,
  createWatchZoneEngine,
  entityMatchesRule,
  formatWatchRuleSummary,
  geometryBounds,
  normalizeWatchRule,
  normalizeWatchZone,
  pointInGeometry,
} from './watchZones.js';

const BAY_BOX = {
  type: 'Polygon',
  coordinates: [
    [
      [-122.6, 37.6],
      [-122.2, 37.6],
      [-122.2, 37.9],
      [-122.6, 37.9],
      [-122.6, 37.6],
    ],
  ],
};

const POLYGON_WITH_HOLE = {
  type: 'Polygon',
  coordinates: [
    [
      [0, 0],
      [10, 0],
      [10, 10],
      [0, 10],
      [0, 0],
    ],
    [
      [3, 3],
      [7, 3],
      [7, 7],
      [3, 7],
      [3, 3],
    ],
  ],
};

const MULTI_POLY = {
  type: 'MultiPolygon',
  coordinates: [
    [
      [
        [10, 10],
        [12, 10],
        [12, 12],
        [10, 12],
        [10, 10],
      ],
    ],
    [
      [
        [20, 20],
        [22, 20],
        [22, 22],
        [20, 22],
        [20, 20],
      ],
    ],
  ],
};

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('pointInGeometry handles polygons, edges, holes, multipolygons, and invalid coords', () => {
  assert.equal(pointInGeometry(-122.4, 37.75, BAY_BOX), true);
  assert.equal(pointInGeometry(-122.6, 37.75, BAY_BOX), true); // on edge
  assert.equal(pointInGeometry(-122.0, 37.75, BAY_BOX), false);
  assert.equal(pointInGeometry(NaN, 37.75, BAY_BOX), false);
  assert.equal(pointInGeometry(-122.4, 95, BAY_BOX), false);

  // Polygon with hole
  assert.equal(pointInGeometry(1, 1, POLYGON_WITH_HOLE), true);
  assert.equal(pointInGeometry(5, 5, POLYGON_WITH_HOLE), false); // inside hole

  // MultiPolygon
  assert.equal(pointInGeometry(11, 11, MULTI_POLY), true);
  assert.equal(pointInGeometry(21, 21, MULTI_POLY), true);
  assert.equal(pointInGeometry(15, 15, MULTI_POLY), false);

  assert.deepEqual(geometryBounds(BAY_BOX), {
    west: -122.6,
    south: 37.6,
    east: -122.2,
    north: 37.9,
  });
});

test('fire, earthquake, and news rules match thresholds and keywords', () => {
  const fireRule = normalizeWatchRule({
    kind: 'fire',
    minFrpMw: 50,
    minConfidence: 'nominal',
  });
  assert.equal(
    entityMatchesRule(fireRule, { frp: 75, confidence: 'high' }),
    true,
  );
  assert.equal(
    entityMatchesRule(fireRule, { frp: 75, confidence: 'low' }),
    false,
  );
  assert.equal(
    entityMatchesRule(fireRule, { frp: 20, confidence: 'high' }),
    false,
  );

  const quakeRule = normalizeWatchRule({
    kind: 'earthquake',
    minMagnitude: 4.5,
    maxDepthKm: 30,
  });
  assert.equal(entityMatchesRule(quakeRule, { mag: 5.1, depthKm: 12 }), true);
  assert.equal(entityMatchesRule(quakeRule, { mag: 4.0, depthKm: 12 }), false);
  assert.equal(entityMatchesRule(quakeRule, { mag: 5.1, depthKm: 80 }), false);

  const newsAny = normalizeWatchRule({
    kind: 'news',
    keywords: 'wildfire, evacuation',
    matchAll: false,
  });
  assert.equal(
    entityMatchesRule(newsAny, { title: 'Evacuation ordered near ridge' }),
    true,
  );
  assert.equal(
    entityMatchesRule(newsAny, { title: 'Harbor ferry schedule updated' }),
    false,
  );

  const newsAll = normalizeWatchRule({
    kind: 'news',
    keywords: ['port', 'strike'],
    matchAll: true,
  });
  assert.equal(
    entityMatchesRule(newsAll, {
      title: 'Port workers begin strike',
    }),
    true,
  );
  assert.equal(
    entityMatchesRule(newsAll, {
      title: 'Port congestion eases',
    }),
    false,
  );
  assert.match(formatWatchRuleSummary(newsAll), /port AND strike/);
});

test('rule engine evaluates live streams, enforces cooldown dedupe, and triggers within 30s SLA', () => {
  let clock = 1_000_000;
  const storage = memoryStorage();
  const triggered = [];
  const streams = {
    fire: [
      { id: 'a1', frp: 80, lat: 37.75, lon: -122.4 },
      { id: 'a2', frp: 95, lat: 34, lon: -118.2 },
    ],
    earthquake: [
      {
        id: 'eq1',
        mag: 5.2,
        depthKm: 10,
        place: 'San Francisco Bay',
        lat: 37.78,
        lon: -122.42,
        layerId: 'earthquakes',
      },
    ],
  };

  const engine = createWatchZoneEngine({
    readStreams: () => streams,
    intervalMs: 45_000, // should clamp to <= 30_000 ms SLA
    storage,
    now: () => clock,
  });
  assert.equal(engine.intervalMs, MAX_EVAL_INTERVAL_MS);
  assert.ok(DEFAULT_EVAL_INTERVAL_MS <= MAX_EVAL_INTERVAL_MS);

  engine.onTrigger((ev) => triggered.push(ev));

  const zone = engine.upsertZone({
    markId: 'mark-1',
    name: 'SF Bay Watch',
    geometry: BAY_BOX,
    cooldownMs: 30_000,
    rules: [
      { kind: 'fire', minFrpMw: 50 },
      { kind: 'earthquake', minMagnitude: 4.5 },
    ],
  });
  assert.ok(zone);

  // First evaluation triggers both inside-polygon matches (not outside a2)
  const first = engine.evaluateNow();
  assert.equal(first.length, 2);
  assert.equal(triggered.length, 2);
  assert.equal(engine.snapshot().unreadCount, 2);

  // Second evaluation 10s later is suppressed by 30s cooldown
  clock += 10_000;
  assert.equal(engine.evaluateNow().length, 0);

  // After cooldown expires (35s total), triggers again
  clock += 25_000;
  assert.equal(engine.evaluateNow().length, 2);

  // Acknowledge and verify unreadCount drops
  engine.acknowledgeEvent(first[0].id);
  assert.equal(engine.snapshot().unreadCount, 3);
  engine.acknowledgeAll();
  assert.equal(engine.snapshot().unreadCount, 0);

  // Persistence check: new engine restores saved zone from storage
  const rawSaved = storage.getItem(WATCH_ZONE_STORAGE_KEY);
  assert.ok(rawSaved);
  const restored = createWatchZoneEngine({ storage });
  assert.equal(restored.listZones().length, 1);
  assert.equal(restored.listZones()[0].name, 'SF Bay Watch');

  // Mark sync & removal
  engine.syncMark('mark-1', { name: 'Bay Area Alert Zone', color: 'red' });
  assert.equal(engine.getZoneByMarkId('mark-1').name, 'Bay Area Alert Zone');
  assert.equal(engine.getZoneByMarkId('mark-1').color, 'red');

  engine.removeByMarkId('mark-1');
  assert.equal(engine.listZones().length, 0);

  engine.destroy();
  restored.destroy();
});

test('start() runs real-time polling loop and stop()/destroy() clears timer cleanly', async () => {
  let polls = 0;
  const engine = createWatchZoneEngine({
    readStreams: () => {
      polls += 1;
      return {
        fire: [
          {
            id: `f-${polls}`,
            frp: 120,
            confidence: 'high',
            lat: 37.75,
            lon: -122.4,
          },
        ],
      };
    },
    intervalMs: 250,
    storage: null,
  });
  engine.upsertZone({
    name: 'Fast Poll Zone',
    geometry: BAY_BOX,
    cooldownMs: 0,
    rules: [{ kind: 'fire', minFrpMw: 50 }],
  });

  engine.start();
  assert.equal(engine.running, true);
  await new Promise((resolve) => setTimeout(resolve, 350));
  engine.stop();
  assert.equal(engine.running, false);
  assert.ok(
    polls >= 1,
    'real-time polling loop should have evaluated at least once',
  );
  assert.ok(
    engine.listEvents().length >= 1,
    'real-time fire event should have triggered',
  );

  const countAfterStop = polls;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(polls, countAfterStop, 'stopped engine must not poll further');
  engine.destroy();
});

test('normalizeWatchZone rejects invalid geometry', () => {
  assert.equal(
    normalizeWatchZone({
      name: 'Bad',
      geometry: { type: 'Point', coordinates: [0, 0] },
    }),
    null,
  );
  assert.equal(normalizeWatchZone(null), null);
});

test('a small zone spanning the dateline excludes Greenwich', () => {
  const geometry = {
    type: 'Polygon',
    coordinates: [
      [
        [179, -1],
        [-179, -1],
        [-179, 1],
        [179, 1],
        [179, -1],
      ],
    ],
  };
  for (const lon of [179.8, -179.8, 180])
    assert.equal(pointInGeometry(lon, 0, geometry), true);
  for (const lon of [0, 170, -170])
    assert.equal(pointInGeometry(lon, 0, geometry), false);
});

test('legacy board IDs detach on every reload without losing prior zones or rules', () => {
  const storage = memoryStorage();
  const legacy = normalizeWatchZone({
    name: 'Legacy',
    markId: 'anno-1',
    geometry: BAY_BOX,
    rules: [{ kind: 'news', keywords: 'rain' }],
  });
  storage.setItem(WATCH_ZONE_STORAGE_KEY, JSON.stringify([legacy]));
  const saved = [{ ...legacy, markId: null }];
  for (let i = 1; i <= 6; i++) {
    const engine = createWatchZoneEngine({ storage });
    assert.deepEqual(engine.listZones(), saved);
    assert.equal(engine.getZoneByMarkId('anno-1'), null);
    const b = engine.upsertZone({
      markId: 'anno-1',
      name: 'Visit ' + i,
      geometry: MULTI_POLY,
      rules: [{ kind: 'fire' }],
    });
    assert.ok(b);
    assert.equal(
      engine.upsertZone({ markId: 'anno-1', geometry: BAY_BOX }),
      null,
    );
    assert.equal(engine.upsertZone({ id: 'deleted', geometry: BAY_BOX }), null);
    assert.equal(
      engine.upsertZone({
        id: legacy.id,
        markId: 'anno-1',
        geometry: MULTI_POLY,
      }),
      null,
    );
    if (i < 6) saved.push({ ...b, markId: null });
    else assert.equal(engine.removeByMarkId('anno-1'), true);
    engine.destroy();
  }
  const restored = createWatchZoneEngine({ storage });
  assert.equal(restored.listZones().length, 6);
  assert.deepEqual(restored.listZones(), saved);
  assert.ok(
    JSON.parse(storage.getItem(WATCH_ZONE_STORAGE_KEY)).every(
      (z) => !('markId' in z),
    ),
  );
  restored.destroy();
});

test('denied reads, failed writes and failed deletions remain visible until a successful retry', () => {
  const storage = memoryStorage();
  const { getItem, setItem } = storage;
  storage.getItem = () => {
    throw new Error('denied');
  };
  const engine = createWatchZoneEngine({ storage });
  assert.equal(engine.snapshot().storageStatus, 'unavailable');
  storage.getItem = getItem;
  storage.setItem = () => {
    throw new Error('quota');
  };
  const zone = engine.upsertZone({
    geometry: BAY_BOX,
    rules: [{ kind: 'earthquake' }],
  });
  assert.ok(zone);
  assert.equal(engine.snapshot().storageStatus, 'unsaved');
  assert.equal(engine.retrySave(), false);
  storage.setItem = setItem;
  assert.equal(engine.retrySave(), true);
  assert.equal(engine.snapshot().storageStatus, 'saved');
  assert.equal(JSON.parse(getItem(WATCH_ZONE_STORAGE_KEY))[0].id, zone.id);
  storage.setItem = () => {
    throw new Error('quota');
  };
  engine.removeZone(zone.id);
  assert.equal(engine.snapshot().storageStatus, 'unsaved');
  storage.setItem = setItem;
  assert.equal(engine.retrySave(), true);
  assert.equal(getItem(WATCH_ZONE_STORAGE_KEY), '[]');
  engine.destroy();
});

test('a stale tab or malformed saved data cannot overwrite previously stored zones', () => {
  const storage = memoryStorage();
  const first = createWatchZoneEngine({ storage });
  const second = createWatchZoneEngine({ storage });
  const a = first.upsertZone({ name: 'first', geometry: BAY_BOX });
  second.upsertZone({ name: 'second', geometry: MULTI_POLY });
  assert.equal(second.snapshot().storageStatus, 'conflict');
  assert.equal(second.retrySave(), false);
  assert.equal(JSON.parse(storage.getItem(WATCH_ZONE_STORAGE_KEY))[0].id, a.id);
  first.destroy();
  second.destroy();
  storage.setItem(WATCH_ZONE_STORAGE_KEY, '{');
  const invalid = createWatchZoneEngine({ storage });
  assert.equal(invalid.retrySave(), false);
  assert.equal(storage.getItem(WATCH_ZONE_STORAGE_KEY), '{');
  invalid.destroy();
});

test('a burst notifies each match once, caps the visible history and retains cooldown after clearing', () => {
  let clock = 100;
  const engine = createWatchZoneEngine({ storage: null, now: () => clock });
  engine.upsertZone({
    geometry: BAY_BOX,
    rules: [{ kind: 'fire' }],
    cooldownMs: 1000,
  });
  const fire = Array.from({ length: 501 }, (_, id) => ({
    id,
    lon: -122.4,
    lat: 37.75,
    frp: 80,
  }));
  let calls = 0,
    firstInBatch = 0;
  engine.onTrigger((event, index, total) => {
    calls++;
    if (index === 0 && total === fire.length) firstInBatch++;
  });
  assert.equal(engine.evaluateNow({ fire }).length, 501);
  assert.equal(calls, 501);
  assert.equal(firstInBatch, 1);
  assert.equal(engine.snapshot().unreadCount, 200);
  assert.equal(engine.listEvents()[0].entityId, '500');
  assert.equal(engine.listEvents().at(-1).entityId, '301');
  engine.clearEvents();
  clock += 999;
  assert.deepEqual(engine.evaluateNow({ fire }), []);
  clock++;
  assert.equal(engine.evaluateNow({ fire }).length, 501);
  assert.equal(firstInBatch, 2);
  engine.destroy();
});

test('removing or pausing a zone during a stream read suppresses stale alerts', () => {
  for (const action of ['removeZone', 'setZoneEnabled']) {
    const engine = createWatchZoneEngine({
      storage: null,
      readStreams: () => {
        engine[action](zone.id, false);
        return { fire: [{ id: 'fire', lon: -122.4, lat: 37.75, frp: 75 }] };
      },
    });
    const zone = engine.upsertZone({
      geometry: BAY_BOX,
      rules: [{ kind: 'fire' }],
    });
    assert.deepEqual(engine.evaluateNow(), []);
    assert.equal(engine.snapshot().unreadCount, 0);
    engine.destroy();
  }
});
