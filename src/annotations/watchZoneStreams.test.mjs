import assert from 'node:assert/strict';
import test from 'node:test';
import { createLiveStreamReader } from './watchZoneStreams.js';
import { normalizeWatchRule, entityMatchesRule } from './watchZones.js';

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
