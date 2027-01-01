// The application panel and the standalone draw tool share these pure
// rule helpers. Keep the view independent of the engine and its storage.
import { formatNumber, t } from '../i18n/index.js';

/** Normalize raw keywords (array or comma/semicolon-delimited string). */
export function parseKeywords(input) {
  if (Array.isArray(input)) {
    return input
      .map((item) =>
        typeof item === 'string' ? item.trim().toLowerCase() : '',
      )
      .filter(Boolean);
  }
  if (typeof input === 'string') {
    return input
      .split(/[,;\n]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

// Translate at display time so a locale change also updates existing rows.
export function formatWatchRuleSummary(rule) {
  if (!rule) return '';
  if (rule.kind === 'aircraft' || rule.kind === 'vessel') {
    return [
      rule.kind === 'aircraft' ? t('Flights') : t('Vessels'),
      rule.identifier,
      rule.category,
    ]
      .filter(Boolean)
      .join(' · ');
  }
  if (rule.kind === 'fire') {
    const parts = [t('Active Fires')];
    if (rule.minFrpMw > 0)
      parts.push('FRP ≥ ' + formatNumber(rule.minFrpMw) + ' MW');
    if (rule.minConfidence) {
      const confidence =
        rule.minConfidence === 'high'
          ? t('High only')
          : rule.minConfidence === 'nominal'
            ? t('Nominal+')
            : t('Low+');
      parts.push(t('Confidence') + ' · ' + confidence);
    }
    return parts.join(' · ');
  }
  if (rule.kind === 'earthquake') {
    const parts = [t('Earthquake'), 'M ≥ ' + formatNumber(rule.minMagnitude)];
    if (rule.maxDepthKm != null)
      parts.push(t('Depth') + ' ≤ ' + formatNumber(rule.maxDepthKm) + ' km');
    return parts.join(' · ');
  }
  if (rule.kind === 'news') {
    const words = parseKeywords(rule.keywords);
    if (!words.length) return t('Any geotagged news');
    return (
      t('News') +
      ' · ' +
      words.join(' ' + (rule.matchAll ? t('AND') : t('OR')) + ' ')
    );
  }
  return '';
}

export function formatWatchEntity(kind, entity) {
  if (kind === 'fire') {
    return Number.isFinite(entity.frp)
      ? t('Active Fires') + ' · ' + formatNumber(entity.frp) + ' MW'
      : t('Active Fires');
  }
  if (kind === 'earthquake') {
    const mag = Number(entity.mag ?? entity.magnitude);
    return (
      t('M{mag} earthquake', {
        mag: formatNumber(mag, { minimumFractionDigits: 1 }),
      }) + (entity.place ? ' · ' + entity.place : '')
    );
  }
  if (kind === 'news') return entity.title || t('News');
  return String(entity.id || kind);
}
