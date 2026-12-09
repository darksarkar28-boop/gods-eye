// Read a bounded snapshot of the enabled hazard layers and placed news pins.
const MAX_RECORDS = 5000;
function records(dataManager, layerId, method = 'getAnalystRecords') {
  const entry = dataManager?.layers?.get(layerId);
  if (entry?.enabled === false) return [];
  try {
    const items = entry?.module?.[method]?.(MAX_RECORDS);
    return Array.isArray(items)
      ? items.filter(
          (r) =>
            Number.isFinite(r?.lat) &&
            Math.abs(r.lat) <= 90 &&
            Number.isFinite(r?.lon) &&
            Math.abs(r.lon) <= 180,
        )
      : [];
  } catch {
    return [];
  }
}

export function createLiveStreamReader(dataManager) {
  return () => ({
    fire: records(dataManager, 'local-firms').map((r) => ({
      ...r,
      id: r.key || r.id,
      layerId: 'local-firms',
      confidence: Number.isFinite(r.confidence)
        ? r.confidence * 100
        : r.confidence,
    })),
    earthquake: records(dataManager, 'earthquakes')
      .filter((r) => Number.isFinite(r.magnitude))
      .map((r) => ({
        ...r,
        mag: r.magnitude,
        layerId: 'earthquakes',
      })),
    news: records(dataManager, 'news', 'getWatchReports').map((r) => ({
      ...r,
      layerId: 'news',
    })),
  });
}
