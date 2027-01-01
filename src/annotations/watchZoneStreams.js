// Watch the enabled layers' local snapshots. Keep the voice query limits
// independent: rank in a global list says nothing about a polygon match.
const layers = {
  fire: 'local-firms',
  earthquake: 'earthquakes',
  news: 'news',
  aircraft: 'flights',
  vessel: 'ais-live-vessels',
};

function sourceState(entry) {
  if (!entry?.module) return 'unavailable';
  if (entry.enabled === false) return 'disabled';
  const stats = entry.module.getStats?.() ?? {};
  if (stats.keyRequired || stats.sourceUnavailable) return 'unavailable';
  if (Number.isFinite(stats.at) || Number.isFinite(stats.atMs))
    return 'historical';
  if (stats.stale) return 'stale';
  if (stats.error || stats.status === 'unavailable') return 'unavailable';
  if (
    (stats.loading && !stats.lastUpdate) ||
    (stats.lastUpdate === null && !stats.count)
  )
    return 'loading';
  // FIRMS may have an active intensity filter. Never label a filtered
  // catalog as complete, even if every available record was evaluated.
  if (
    stats.partial ||
    (Number.isFinite(stats.total) && stats.total > stats.count)
  )
    return 'incomplete';
  return entry.module.getWatchStatus?.() ?? 'ready';
}

function records(entry, kind, accept) {
  const source = entry.module;
  if (kind === 'news') return source.getWatchReports();
  if (typeof source.getWatchRecords === 'function') {
    return source.getWatchRecords(accept);
  }
  // The earthquake catalog is already bounded by its ingest window.
  return source.getAnalystRecords(Number.MAX_SAFE_INTEGER);
}

export function createLiveStreamReader(dataManager) {
  // No argument reads all feeds. The engine passes only active polygons,
  // so an unused fire layer costs nothing even when it holds 200k detections.
  function read(areas) {
    const streams = { fire: [], earthquake: [], news: [] };
    const coverage = {};
    for (const [kind, layerId] of Object.entries(layers)) {
      const bounds = areas?.[kind];
      if (areas && !bounds?.length) continue;
      const accept = (lon, lat) =>
        !bounds ||
        bounds.some(
          ({ west, east, north, south }) =>
            lat >= south &&
            lat <= north &&
            (east - west > 180 || (lon >= west && lon <= east)),
        );
      try {
        const entry = dataManager?.layers?.get(layerId);
        coverage[kind] = sourceState(entry);
        if (coverage[kind] !== 'ready' && coverage[kind] !== 'incomplete')
          continue;
        const items = records(entry, kind, accept);
        if (!Array.isArray(items)) {
          coverage[kind] = 'unavailable';
          continue;
        }
        for (const r of items) {
          if (
            !Number.isFinite(r?.lat) ||
            Math.abs(r.lat) > 90 ||
            !Number.isFinite(r?.lon) ||
            Math.abs(r.lon) > 180 ||
            (kind === 'earthquake' && !Number.isFinite(r.magnitude))
          ) {
            coverage[kind] = 'incomplete';
            continue;
          }
          if (!accept(r.lon, r.lat)) continue;
          if (kind === 'aircraft' || kind === 'vessel') {
            if (r.virtual || r.simulated) continue;
            const id = kind === 'aircraft' ? r.icao24 : r.mmsi || r.vesselId;
            if (!id) {
              coverage[kind] = 'incomplete';
              continue;
            }
            (streams[kind] ??= []).push({ ...r, id, layerId });
          } else if (kind === 'fire') {
            streams.fire.push({
              ...r,
              id: r.key || r.id,
              layerId,
              confidence: Number.isFinite(r.confidence)
                ? r.confidence * 100
                : r.confidence,
            });
          } else if (kind === 'earthquake') {
            streams.earthquake.push({ ...r, mag: r.magnitude, layerId });
          } else {
            streams.news.push({ ...r, layerId });
          }
        }
      } catch {
        coverage[kind] = 'unavailable';
        streams[kind] = [];
      }
    }
    read.coverage = coverage;
    return streams;
  }
  read.subscribe = (changed) =>
    dataManager?.subscribeActivity?.(({ type, layerId }) => {
      if (
        (type === 'data-updated' || type === 'visibility-settled') &&
        Object.values(layers).includes(layerId)
      )
        changed();
    });
  return read;
}
