import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveStreamReader } from './watchZoneStreams.js';
import { createModel } from '../layers/firms/model.js';
import { createQueries } from '../layers/firms/queries.js';
import {
  createWatchZoneEngine,
  normalizeWatchRule,
  entityMatchesRule,
} from './watchZones.js';

test('enabled hazard feeds use analyst records and news uses placed pins', () => {
  const loc = { lat: 10, lon: 20 };
  const layers = new Map([
    [
      'local-firms',
      {
        module: {
          getAnalystRecords: () => [
            { ...loc, id: 'f', frp: 88, confidence: 0.9 },
            { lat: null, lon: 0 },
          ],
        },
      },
    ],
    [
      'earthquakes',
      {
        module: {
          getAnalystRecords: () => [
            { ...loc, id: 'q', magnitude: 4.9, depthKm: 14 },
          ],
        },
      },
    ],
    [
      'news',
      {
        module: {
          getWatchReports: () => [
            { ...loc, id: 'n:1', title: 'Flood warning' },
          ],
        },
      },
    ],
  ]);
  const snapshot = createLiveStreamReader({ layers })();
  assert.deepEqual(Object.keys(snapshot), ['fire', 'earthquake', 'news']);
  assert.equal(snapshot.fire.length, 1);
  assert.equal(
    entityMatchesRule(
      normalizeWatchRule({ kind: 'fire', minConfidence: 'high' }),
      snapshot.fire[0],
    ),
    true,
  );
  assert.equal(snapshot.earthquake[0].mag, 4.9);
  assert.equal(snapshot.news[0].id, 'n:1');
  assert.equal(normalizeWatchRule({ kind: 'unsupported' }), null);
});

test('disabled, missing and unavailable sources yield empty lists', () => {
  const layers = new Map([
    [
      'earthquakes',
      {
        enabled: false,
        module: { getAnalystRecords: () => [{ lat: 0, lon: 0, magnitude: 9 }] },
      },
    ],
    [
      'local-firms',
      {
        module: {
          getAnalystRecords: () => {
            throw Error('unavailable');
          },
        },
      },
    ],
  ]);
  assert.deepEqual(createLiveStreamReader({ layers })(), {
    fire: [],
    earthquake: [],
    news: [],
  });
});

const geometry = {
  type: 'Polygon',
  coordinates: [
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
      [0, 0],
    ],
  ],
};

test('FIRMS selects by region before mapping records at and beyond the former global limit', () => {
  const outside = { lon: 30, lat: 15, frp: 100, confidence: 1, acqMs: 12345 };
  const inside = { ...outside, lon: 0.5, lat: 0.5, frp: 55 };
  for (const size of [4999, 5000, 5001, 200001]) {
    const layerState = {
      _enabled: true,
      _firesByFrp: Array(size - 1)
        .fill(outside)
        .concat(inside),
    };
    const options = {
      services: { anchors: {} },
      config: { id: 'local-firms' },
      feed: {},
      layerState,
      components: {},
    };
    const model = createModel(options);
    let mapped = 0;
    options.components.model = {
      ...model,
      mapAnalystRecord(fire) {
        mapped++;
        return model.mapAnalystRecord(fire);
      },
    };
    const entry = { enabled: true, module: createQueries(options).methods };
    const readStreams = createLiveStreamReader({
      layers: new Map([['local-firms', entry]]),
    });
    const engine = createWatchZoneEngine({ storage: null, readStreams });
    const zone = engine.upsertZone({
      geometry,
      rules: [{ kind: 'fire', minFrpMw: 50, minConfidence: 'high' }],
    });
    const events = engine.evaluateNow();
    assert.equal(events.length, 1, 'Missing local match at rank ' + size);
    assert.equal(events[0].lon, inside.lon);
    assert.equal(mapped, 1);
    engine.setZoneEnabled(zone.id, false);
    assert.equal(engine.evaluateNow().length, 0);
    assert.equal(mapped, 1);
    engine.destroy();
  }
});

test('coverage identifies stale, disabled, historical and failing sources independently', () => {
  const fire = { lon: 0.5, lat: 0.5, frp: 60, confidence: 1 };
  let stats = { stale: true };
  const layers = new Map([
    [
      'local-firms',
      { module: { getStats: () => stats, getAnalystRecords: () => [fire] } },
    ],
    [
      'earthquakes',
      { enabled: false, module: { getAnalystRecords: () => [] } },
    ],
    [
      'news',
      {
        module: {
          getWatchReports: () => {
            throw new Error('offline');
          },
        },
      },
    ],
  ]);
  const readStreams = createLiveStreamReader({ layers });
  const engine = createWatchZoneEngine({ storage: null, readStreams });
  engine.upsertZone({
    geometry,
    rules: [{ kind: 'fire' }, { kind: 'news' }, { kind: 'earthquake' }],
  });
  assert.deepEqual(engine.evaluateNow(), []);
  assert.deepEqual(engine.snapshot().coverage, {
    fire: 'stale',
    earthquake: 'disabled',
    news: 'unavailable',
  });
  for (const [next, state] of [
    [{ at: 123 }, 'historical'],
    [{ loading: true }, 'loading'],
    [{ keyRequired: true }, 'unavailable'],
  ]) {
    stats = next;
    assert.deepEqual(engine.evaluateNow(), []);
    assert.equal(engine.snapshot().coverage.fire, state);
  }
  stats = { total: 2, count: 1 };
  layers.get('news').module.getWatchReports = () => [{ title: 'no location' }];
  assert.equal(engine.evaluateNow().length, 1);
  assert.equal(engine.snapshot().coverage.news, 'incomplete');
  assert.equal(engine.snapshot().coverage.fire, 'incomplete');
  engine.destroy();
});

test('layer activity, poll fallback and teardown handle late reports and coalesce identical updates', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let reports = [],
    reads = 0,
    callback;
  const entry = {
    enabled: true,
    module: {
      getWatchReports: () => {
        reads++;
        return reports;
      },
    },
  };
  const readStreams = createLiveStreamReader({
    layers: new Map([['news', entry]]),
    subscribeActivity(cb) {
      callback = cb;
      return () => {
        callback = null;
      };
    },
  });
  const engine = createWatchZoneEngine({ storage: null, readStreams });
  engine.upsertZone({ geometry, rules: [{ kind: 'news', keywords: 'rain' }] });
  engine.start();
  assert.equal(reads, 1);
  const update = { type: 'data-updated', layerId: 'news' };
  reports = [{ id: 'first', title: 'rain', lat: 0.5, lon: 0.5 }];
  callback({ ...update, layerId: 'other' });
  await Promise.resolve();
  assert.equal(reads, 1);
  callback(update);
  callback(update);
  await Promise.resolve();
  assert.equal(reads, 2);
  assert.equal(engine.snapshot().unreadCount, 1);
  reports.push({ ...reports[0], id: 'second' });
  t.mock.timers.tick(10000);
  assert.equal(engine.snapshot().unreadCount, 2);
  callback(update);
  engine.destroy();
  await Promise.resolve();
  t.mock.timers.tick(30000);
  assert.equal(callback, null);
  assert.equal(reads, 3);
});

test('live aircraft and AIS filters match exact identifiers and types, reject replays and retain a retry key', () => {
  const point = { lon: 0.4, lat: 0.5 };
  let historical = true;
  const feed = (rows) => ({
    module: {
      getAnalystRecords: () => rows,
      getStats: () => (historical ? { atMs: 10 } : {}),
    },
  });
  const flight = {
    ...point,
    icao24: 'abc012',
    callsign: ' AB12 ',
    typeCode: 'A320',
  };
  const ship = {
    ...point,
    vesselId: 'ship21',
    mmsi: '012345678',
    vesselCategory: 'cargo',
  };
  const readStreams = createLiveStreamReader({
    layers: new Map([
      [
        'flights',
        feed([
          flight,
          { ...flight, icao24: 'bad', callsign: 'AB123' },
          { ...flight, icao24: 'sim', simulated: true },
        ]),
      ],
      [
        'ais-live-vessels',
        feed([
          ship,
          { ...ship, mmsi: '012345679' },
          { ...ship, vesselCategory: 'tanker' },
        ]),
      ],
    ]),
  });
  const engine = createWatchZoneEngine({
    storage: null,
    readStreams,
    now: () => 100,
  });
  engine.upsertZone({
    geometry,
    rules: [
      { kind: 'aircraft', identifier: 'ab12', category: 'a320' },
      { kind: 'vessel', identifier: '012345678', category: 'Cargo' },
    ],
  });
  assert.deepEqual(engine.evaluateNow(), []);
  historical = false;
  const events = engine.evaluateNow();
  assert.deepEqual(
    events.map((e) => e.entityId),
    ['abc012', '012345678'],
  );
  assert.deepEqual(engine.evaluateNow(), []);
  assert.equal(engine.snapshot().events[0].deliveryKey, events[1].deliveryKey);
  assert.ok(events[0].deliveryKey);
  assert.equal(normalizeWatchRule({ kind: 'vessel', identifier: '123' }), null);
  assert.equal(normalizeWatchRule({ kind: 'aircraft' }), null);
  engine.destroy();
});
