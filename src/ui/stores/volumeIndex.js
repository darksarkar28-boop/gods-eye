const rad = Math.PI / 180;
// Remove the largest gap around the longitude circle. A drawing spanning
// 179 E to 179 W then covers two degrees instead of the rest of the globe.
export function boundsFromDrawing(mark) {
  if (
    !mark?.manual ||
    mark.type !== 'area' ||
    !Array.isArray(mark.ring) ||
    mark.ring.length < 3
  )
    return null;
  const lon = [],
    lat = [];
  for (const point of mark.ring) {
    const [x, y] = Array.isArray(point) ? point : [point.lon, point.lat];
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      Math.abs(x) > 180 ||
      Math.abs(y) > 90
    )
      return null;
    lon.push(x);
    lat.push(y);
  }
  lon.sort((a, b) => a - b);
  let gap = -1,
    minLon,
    maxLon;
  for (let i = 0; i < lon.length; i++) {
    const j = (i + 1) % lon.length;
    const d = lon[j] - lon[i] + (j === 0 ? 360 : 0);
    if (d > gap) {
      gap = d;
      minLon = lon[j];
      maxLon = lon[i];
    }
  }
  return {
    shape: 'aabb',
    minLat: Math.min(...lat),
    maxLat: Math.max(...lat),
    minLon,
    maxLon,
  };
}

export function containsTrack(g, p) {
  const height = p.altitudeM;
  if (
    !Number.isFinite(height) ||
    height < g.minAltMeters ||
    height > g.maxAltMeters
  )
    return false;
  if (g.shape === 'aabb')
    return (
      p.lat >= g.minLat &&
      p.lat <= g.maxLat &&
      (g.minLon <= g.maxLon
        ? p.lon >= g.minLon && p.lon <= g.maxLon
        : p.lon >= g.minLon || p.lon <= g.maxLon)
    );
  const a =
    Math.sin(((p.lat - g.centerLat) * rad) / 2) ** 2 +
    Math.cos(g.centerLat * rad) *
      Math.cos(p.lat * rad) *
      Math.sin(((p.lon - g.centerLon) * rad) / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(Math.min(1, a))) <= g.radiusMeters;
}

// Index rules by latitude band, then check the exact horizontal footprint
// and altitude. Preserve membership through a missing feed sample.
export function createVolumeIndex(rows) {
  const bands = new Map(),
    members = new Map();
  for (const row of rows) {
    if (row.status !== 'active') continue;
    const g = row.payload.geofence;
    const span = g.radiusMeters / 6371000 / rad;
    const south = Math.max(-90, Math.floor(g.minLat ?? g.centerLat - span));
    const north = Math.min(90, Math.floor(g.maxLat ?? g.centerLat + span));
    for (let i = south; i <= north; i++) {
      if (!bands.has(i)) bands.set(i, new Set());
      bands.get(i).add(row);
    }
  }
  return function update(points) {
    const events = [];
    for (const p of points) {
      if (
        !p.icao24 ||
        ![p.lat, p.lon, p.altitudeM].every(Number.isFinite) ||
        Math.abs(p.lat) > 90 ||
        Math.abs(p.lon) > 180
      )
        continue;
      const old = members.get(p.icao24) ?? new Set();
      const next = new Set();
      for (const row of bands.get(Math.floor(p.lat)) ?? []) {
        if (!containsTrack(row.payload.geofence, p)) continue;
        next.add(row);
        if (!old.has(row)) events.push({ row, track: p, entered: true });
      }
      for (const row of old)
        if (!next.has(row)) events.push({ row, track: p, entered: false });
      if (next.size) members.set(p.icao24, next);
      else members.delete(p.icao24);
    }
    return events;
  };
}
