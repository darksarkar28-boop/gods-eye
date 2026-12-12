import { destinationPoint, isGeoPoint, wrapLon } from '../geoDistance.js';

const STEP_M = 500;
const degrees = (east, north) =>
  ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360;

function offset(origin, bearing, distance, height = 0) {
  const point = destinationPoint(origin.lat, origin.lon, bearing, distance);
  return { lat: point.lat, lon: wrapLon(point.lon), height };
}

/** A single DEM batch. Geoid-only fallback heights cannot measure a hillside. */
export async function readSlope(terrain, origin, signal) {
  const points = [
    origin,
    ...[90, 270, 0, 180].map((b) => offset(origin, b, STEP_M)),
  ];
  const samples = await terrain.resolveEllipsoidalGround(points, { signal });
  const [center, east, west, north, south] = points.map((_, i) => {
    const sample = samples[i];
    return sample?.source === 'reearth' && Number.isFinite(sample.ellipsoid)
      ? sample.ellipsoid
      : null;
  });
  if ([east, west, north, south].includes(null))
    return { height: center, slope: null };
  const x = (east - west) / (2 * STEP_M);
  const y = (north - south) / (2 * STEP_M);
  return {
    height: center,
    slope: { east: x, north: y, grade: Math.hypot(x, y) },
  };
}

// A calm field has no preferred bearing. Draw a disc rather than choosing north.
function cone(origin, bearing, distance, halfAngle) {
  const radial = bearing === null;
  const arc = Array.from({ length: radial ? 64 : 33 }, (_, i) =>
    offset(
      origin,
      radial ? (i * 360) / 64 : bearing + halfAngle * (i / 16 - 1),
      distance,
    ),
  );
  const ring = radial ? arc : [{ ...origin, height: 0 }, ...arc];
  return { ring, distance, bearing };
}

/**
 * Illustrative envelopes under a steady local wind. The fire scale, angular
 * widths and smoke lift are visual parameters, not calibrated spread rates,
 * plume heights or confidence intervals. A gradient of 10% has the same
 * directional weight as 2 m/s of wind. Only fire is steered uphill.
 */
export function projectSpread(origin, wind, ground, hours) {
  if (
    !isGeoPoint(origin) ||
    !Number.isInteger(hours) ||
    hours < 6 ||
    hours > 24
  )
    return null;
  const speed = Math.hypot(wind?.u, wind?.v);
  if (!Number.isFinite(wind?.u) || !Number.isFinite(wind?.v) || speed > 120)
    return null;
  const slope = ground?.slope;
  const weight = slope ? 20 / Math.max(1, slope.grade / 0.5) : 0;
  const east = wind.u + weight * (slope?.east ?? 0);
  const north = wind.v + weight * (slope?.north ?? 0);
  const drive = Math.hypot(east, north);
  const fire = cone(
    origin,
    drive < 0.2 ? null : degrees(east, north),
    hours * (150 + 85 * Math.min(drive, 25)),
    25 + 60 / (1 + drive),
  );
  const drift = speed < 0.2 ? null : degrees(wind.u, wind.v);
  const halfAngle = 11 + 15 / (1 + speed);
  const smoke = cone(
    origin,
    drift,
    drift === null ? 1000 * Math.sqrt(hours) : speed * hours * 3600,
    halfAngle,
  );

  // Sample raised streamlines along the globe. A single straight ECEF
  // segment between remote endpoints would tunnel through the planet.
  const paths = [];
  if (drift !== null) {
    const steps = Math.max(12, Math.ceil(smoke.distance / 15000));
    for (const delta of [-0.65, 0, 0.65]) {
      const path = [];
      for (let i = 0; i <= steps; i++) {
        const f = i / steps;
        const height =
          Math.max(0, ground?.height ?? 0) + 100 + 2500 * Math.sqrt(f);
        path.push(
          offset(origin, drift + halfAngle * delta, f * smoke.distance, height),
        );
      }
      paths.push(path);
    }
  }
  return { fire, smoke, paths, speed };
}
