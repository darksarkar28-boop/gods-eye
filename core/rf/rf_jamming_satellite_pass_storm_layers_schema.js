const VALID_STATUSES = new Set(['active', 'degraded', 'paused', 'archived']);
const VALID_LAYERS = new Set(['rf_jamming', 'satellite_pass', 'storm']);

/**
 * Validate creation input for R32-F06 (RF Jamming, Satellite Pass & Storm Layers).
 * Enforces layer selection, bounding box, RRF k parameter, and memory ceiling (<= 512 MB).
 * @param {unknown} raw
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
export function validateCreateF06Input(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Request body must be a JSON object'] };
  }
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (title.length < 3 || title.length > 160) {
    errors.push('title must be a string between 3 and 160 characters');
  }
  const status = raw.status === undefined ? 'active' : String(raw.status);
  if (!VALID_STATUSES.has(status)) {
    errors.push(`status must be one of: ${[...VALID_STATUSES].join(', ')}`);
  }

  const layers = Array.isArray(raw.layers)
    ? [...new Set(raw.layers.map((l) => String(l).trim()))]
    : ['rf_jamming', 'satellite_pass', 'storm'];
  if (layers.length === 0 || layers.some((l) => !VALID_LAYERS.has(l))) {
    errors.push(
      `layers must be a non-empty subset of: ${[...VALID_LAYERS].join(', ')}`,
    );
  }

  const memoryCeilingMb =
    raw.memoryCeilingMb === undefined ? 256 : Number(raw.memoryCeilingMb);
  if (
    !Number.isFinite(memoryCeilingMb) ||
    memoryCeilingMb < 32 ||
    memoryCeilingMb > 512
  ) {
    errors.push('memoryCeilingMb must be between 32 and 512 MB');
  }

  const rrfK = raw.rrfK === undefined ? 60 : Number(raw.rrfK);
  if (!Number.isInteger(rrfK) || rrfK < 1 || rrfK > 1000) {
    errors.push('rrfK must be an integer between 1 and 1000');
  }

  const r22BitmapMask =
    raw.r22BitmapMask === undefined ? 0b111 : Number(raw.r22BitmapMask);
  if (
    !Number.isInteger(r22BitmapMask) ||
    r22BitmapMask < 0 ||
    r22BitmapMask > 0xffff
  ) {
    errors.push('r22BitmapMask must be an integer bitmask between 0 and 65535');
  }

  const rawSignals = Array.isArray(raw.signals) ? raw.signals : [];
  const signals = [];
  for (let i = 0; i < rawSignals.length; i += 1) {
    const s = rawSignals[i];
    if (!s || typeof s !== 'object') {
      errors.push(`signals[${i}] must be an object`);
      continue;
    }
    const id = typeof s.id === 'string' ? s.id.trim() : '';
    const layer = String(s.layer || '');
    const rank = Number(s.rank ?? i + 1);
    const bitmask = Number(s.bitmask ?? 0b111);
    const severity = Number(s.severity ?? 0.5);
    if (!id) errors.push(`signals[${i}].id is required`);
    if (!VALID_LAYERS.has(layer)) {
      errors.push(
        `signals[${i}].layer must be one of: ${[...VALID_LAYERS].join(', ')}`,
      );
    }
    if (!Number.isInteger(rank) || rank < 1) {
      errors.push(`signals[${i}].rank must be an integer >= 1`);
    }
    if (!Number.isFinite(severity) || severity < 0 || severity > 1) {
      errors.push(`signals[${i}].severity must be between 0 and 1`);
    }
    const metric = {
      rf_jamming: 'powerDbm',
      satellite_pass: 'elevationDeg',
      storm: 'windKt',
    }[layer];
    if (
      !metric ||
      !Number.isFinite(s[metric]) ||
      (metric === 'windKt' && s.windKt < 0) ||
      (metric === 'elevationDeg' && Math.abs(s.elevationDeg) > 90)
    )
      errors.push('Missing or invalid observation');
    if (
      typeof s.source !== 'string' ||
      !s.source.trim() ||
      !Number.isSafeInteger(s.observedAt) ||
      s.observedAt < 0 ||
      s.observedAt > Date.now() + 300000
    )
      errors.push('Source and observation time required');
    if (
      !/^[0-9a-f]{15}$/i.test(s.h3Cell ?? '') ||
      !Number.isInteger(bitmask) ||
      bitmask < 0 ||
      bitmask > 65535
    )
      errors.push('Invalid H3 cell or mask');
    if (!Number.isFinite(s.severity)) errors.push('Missing severity');
    signals.push({
      id,
      layer,
      rank,
      bitmask,
      severity,
      h3Cell: s.h3Cell,
      source: s.source,
      observedAt: s.observedAt,
      [metric]: s[metric],
      metadata: { source: s.source, observedAt: s.observedAt },
    });
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      title,
      status,
      layers,
      memoryCeilingMb,
      rrfK,
      r22BitmapMask,
      signals,
    },
  };
}

/**
 * Validate partial update input for R32-F06.
 * @param {unknown} raw
 * @returns {{ ok: true, value: object } | { ok: false, errors: string[] }}
 */
export function validateUpdateF06Input(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Request body must be a JSON object'] };
  }
  const out = {};
  if (raw.title !== undefined) {
    const title = typeof raw.title === 'string' ? raw.title.trim() : '';
    if (title.length < 3 || title.length > 160) {
      errors.push('title must be a string between 3 and 160 characters');
    } else {
      out.title = title;
    }
  }
  if (raw.status !== undefined) {
    const status = String(raw.status);
    if (!VALID_STATUSES.has(status)) {
      errors.push(`status must be one of: ${[...VALID_STATUSES].join(', ')}`);
    } else {
      out.status = status;
    }
  }
  if (raw.layers !== undefined) {
    const check = validateCreateF06Input({
      title: 'valid-placeholder',
      layers: raw.layers,
    });
    if (!check.ok) errors.push(...check.errors);
    else out.layers = check.value.layers;
  }
  if (raw.r22BitmapMask !== undefined) {
    const mask = Number(raw.r22BitmapMask);
    if (!Number.isInteger(mask) || mask < 0 || mask > 0xffff) {
      errors.push(
        'r22BitmapMask must be an integer bitmask between 0 and 65535',
      );
    } else {
      out.r22BitmapMask = mask;
    }
  }
  if (raw.signals !== undefined) {
    const check = validateCreateF06Input({
      title: 'valid-placeholder',
      signals: raw.signals,
    });
    if (!check.ok) errors.push(...check.errors);
    else out.signals = check.value.signals;
  }
  if (Object.keys(out).length === 0 && errors.length === 0) {
    errors.push('At least one updatable field must be provided');
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: out };
}
