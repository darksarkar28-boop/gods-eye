// Only the CI tracking browser uses these keyless, same-origin GET fixtures.
// Keep the entire terrain request, batching and caching path in the app.
export function trackingFixture(url, origin, method) {
  if (method !== 'GET' || url.origin !== origin) return null;
  if (url.pathname === '/api/terrain/heights') {
    const points = url.searchParams.get('points');
    if (!points) throw new Error('Missing terrain coordinates');
    const results = points.split(';').map((point) => {
      const pair = point.split(',');
      const [lon, lat] = pair.map(Number);
      if (
        pair.length !== 2 ||
        pair.some((value) => !value.trim()) ||
        !(Math.abs(lon) <= 180 && Math.abs(lat) <= 90)
      ) {
        throw new Error('Invalid terrain coordinate');
      }
      // Same flat datum as the bundled mesh. The display floor tests add
      // their own raised surfaces and verify cold, warm and unvisited cells.
      return { lon, lat, ellipsoid: 0, elevation: 0, geoid: 0 };
    });
    return { results };
  }
  if (/^\/api\/transit\/vehicles\/[\w-]+$/.test(url.pathname))
    return { fetchedAt: Date.now(), vehicles: [] };
  if (/^\/api\/rail\/trains\/[\w-]+$/.test(url.pathname))
    return { fetchedAt: Date.now(), trains: [] };
  if (url.pathname === '/api/weather-effects') {
    const now = new Date().toISOString();
    return {
      status: 'ready',
      retrievedAt: now,
      coordinates: {
        latitude: Number(url.searchParams.get('latitude')),
        longitude: Number(url.searchParams.get('longitude')),
      },
      weather: {
        observedAt: now,
        timeZone: 'UTC',
        utcOffsetSeconds: 0,
        temperatureC: 20,
        apparentTemperatureC: 20,
        precipitationMm: 0,
        cloudCoverPct: 0,
        windKph: 10,
        windDirectionDeg: 0,
        visibilityM: 10000,
        weatherCode: 0,
      },
    };
  }
  return null;
}
