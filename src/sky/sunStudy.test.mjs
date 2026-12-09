import assert from 'node:assert/strict';
import test from 'node:test';
import { fromDegrees } from '../geo/ellipsoid.js';
import { localSunAngles, sunStudyTime } from './sunStudy.js';

test('a UTC slider day includes leap day, midnight and 23:59 without rollover', () => {
  assert.equal(
    sunStudyTime('2024-02-29', 1439) + 60000,
    sunStudyTime('2024-03-01', 0),
  );
  assert.equal(
    sunStudyTime('2026-12-31', 1439),
    Date.parse('2026-12-31T23:59Z'),
  );
  for (const date of ['2023-02-29', '2026-04-31', '', '2026-1-1']) {
    assert.equal(sunStudyTime(date, 1), null);
  }
  for (const minute of [-1, 1440, 1.5, NaN, '10']) {
    assert.equal(sunStudyTime('2026-03-20', minute), null);
  }
});

test('the sun rises in the east, sets in the west and enters both golden hours', () => {
  const angles = (minute) =>
    localSunAngles(fromDegrees(0, 0), sunStudyTime('2026-03-20', minute));
  const east = angles(6 * 60 + 12);
  const west = angles(18 * 60 + 2);
  assert.ok(east.golden && Math.abs(east.azimuth - 90) < 2);
  assert.ok(west.golden && Math.abs(west.azimuth - 270) < 2);
  assert.ok(angles(12 * 60).altitude > 85);
  assert.ok(angles(0).altitude < -85);
  assert.equal(angles(0).golden, false);
});

test('solstice illumination reverses between the poles and wraps at the dateline', () => {
  for (const [month, sign] of [
    ['06', 1],
    ['12', -1],
  ]) {
    for (const minute of [0, 720, 1439]) {
      const ms = sunStudyTime('2026-' + month + '-21', minute);
      for (const pole of [-1, 1]) {
        const angles = localSunAngles(fromDegrees(0, pole * 90), ms);
        assert.ok(Math.abs(angles.altitude - sign * pole * 23.4) < 0.6);
        assert.ok(Number.isFinite(angles.azimuth));
        assert.equal(angles.golden, false);
      }
      const west = localSunAngles(fromDegrees(-180, -35), ms);
      const east = localSunAngles(fromDegrees(180, -35), ms);
      assert.ok(Math.abs(east.altitude - west.altitude) < 1e-8);
    }
  }
});
