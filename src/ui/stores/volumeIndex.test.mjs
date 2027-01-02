import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundsFromDrawing, createVolumeIndex } from './volumeIndex.js';
test('a drawn box crosses the date line and retains membership at both altitude limits', () => {
  const box = boundsFromDrawing({
    manual: true,
    type: 'area',
    ring: [
      [179, -1],
      [-179, 1],
      [179, 1],
    ],
  });
  assert.deepEqual([box.minLon, box.maxLon], [179, -179]);
  const scan = createVolumeIndex([
    {
      status: 'active',
      payload: { geofence: { ...box, minAltMeters: 50, maxAltMeters: 75 } },
    },
  ]);
  const p = { icao24: 'one', altitudeM: 50, lat: 1, lon: 179 };
  assert.deepEqual(
    scan([p, p]).map((e) => e.entered),
    [true],
  );
  assert.deepEqual(scan([]), []);
  assert.deepEqual(scan([{ ...p, altitudeM: 75, lon: -179 }]), []);
  assert.deepEqual(
    scan([{ ...p, altitudeM: 76 }]).map((e) => e.entered),
    [false],
  );
  assert.deepEqual(scan([{ ...p, lon: 0 }]), []);
  assert.equal(scan([p]).length, 1);
  assert.equal(scan([{ ...p, lat: 80 }])[0].entered, false);
});
