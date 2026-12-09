import { sunPositionInertial, temeToPseudoFixed } from '../geo/celestial.js';
import { eastNorthUp, frameVector, inverseFramePoint } from '../geo/frames.js';
import { norm360, toDegrees } from '../geo/vector.js';
import { icrfToFixedAxes } from './icrf.js';

/** Resolve the two UTC form fields without host time zone or date rollover. */
export function sunStudyTime(date, minute) {
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute >= 1440
  )
    return null;
  const day = Date.parse(date + 'T00:00:00Z');
  if (
    !Number.isFinite(day) ||
    new Date(day).toISOString().slice(0, 10) !== date
  )
    return null;
  return day + minute * 60000;
}

/** Geometric solar altitude and azimuth clockwise from true north at the map centre. */
export function localSunAngles(position, ms) {
  const fixed = frameVector(
    icrfToFixedAxes(ms) ?? temeToPseudoFixed(ms),
    sunPositionInertial(ms),
  );
  const local = inverseFramePoint(eastNorthUp(position), fixed);
  const altitude = toDegrees(Math.atan2(local.z, Math.hypot(local.x, local.y)));
  const azimuth = norm360(toDegrees(Math.atan2(local.x, local.y)));
  return { altitude, azimuth, golden: altitude >= -4 && altitude <= 6 };
}
