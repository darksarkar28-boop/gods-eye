import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createF19Adapter,
  F19_CONTRACT,
  F19_EVENT_TYPE,
  F19_TABLE,
} from './zero_friction_importer_interactive_templates_adapter.js';

export { F19_CONTRACT, F19_EVENT_TYPE, F19_TABLE };

export const LCP_BUDGET_MS = 1200;

export const ONBOARDING_STEPS = [
  'step_welcome',
  'step_import',
  'step_configure',
  'step_active',
];

const SUPPORTED_FORMATS = new Set(['csv', 'geojson', 'json']);

const INTERACTIVE_TEMPLATES = [
  {
    id: 'maritime-ais',
    name: 'Maritime AIS Vessel Tracker',
    category: 'maritime',
    description:
      'Ingest AIS vessel positions with MMSI, heading, speed, and bounding-box alerts.',
    recommendedFormat: 'csv',
    requiredFields: ['mmsi', 'lat', 'lon'],
    samplePayload:
      'mmsi,vessel_name,lat,lon,sog_knots\n366999111,MV_HORIZON,37.8044,-122.2712,12.4',
    defaultLayers: ['vessels', 'shipping-lanes', 'ais-geofences'],
  },
  {
    id: 'aviation-adsb',
    name: 'Aviation ADS-B Air Picture',
    category: 'aviation',
    description:
      'Track aircraft callsigns, altitude, squawk codes, and airspace corridors.',
    recommendedFormat: 'geojson',
    requiredFields: ['callsign', 'lat', 'lon', 'altitude_ft'],
    samplePayload: JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [-122.375, 37.6213] },
          properties: { callsign: 'UAL101', altitude_ft: 34000 },
        },
      ],
    }),
    defaultLayers: ['aircraft', 'flight-paths', 'airspace-sectors'],
  },
  {
    id: 'rf-spectrum',
    name: 'RF Spectrum Emitter Survey',
    category: 'signals',
    description:
      'Map RF emitters with center frequency, bandwidth, SNR, and sensor coordinates.',
    recommendedFormat: 'json',
    requiredFields: ['emitter_id', 'freq_mhz', 'lat', 'lon'],
    samplePayload: JSON.stringify([
      {
        emitter_id: 'RF-01',
        freq_mhz: 2437,
        snr_db: 28.5,
        lat: 34.05,
        lon: -118.24,
      },
    ]),
    defaultLayers: ['emitters', 'signal-heatmaps', 'sensor-footprints'],
  },
  {
    id: 'crisis-sitrep',
    name: 'Crisis SITREP Operations Board',
    category: 'humanitarian',
    description:
      'Coordinate field incidents, shelter capacity, priority severity, and supply routes.',
    recommendedFormat: 'geojson',
    requiredFields: ['incident_id', 'severity', 'lat', 'lon'],
    samplePayload: JSON.stringify({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          geometry: { type: 'Point', coordinates: [75.8573, 30.901] },
          properties: { incident_id: 'SIT-401', severity: 'high' },
        },
      ],
    }),
    defaultLayers: ['incidents', 'shelters', 'supply-corridors'],
  },
];

function serviceError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function coerceCoordValue(key, value) {
  if (/^(lat|latitude|lon|lng|longitude)$/i.test(key)) {
    if (typeof value === 'string' && value.trim() !== '') {
      const num = Number(value.trim());
      if (Number.isFinite(num)) {
        return num;
      }
    }
  }
  return value;
}

function parseCsvLine(line) {
  const values = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      values.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }

  if (inQuotes) {
    throw serviceError(
      400,
      'IMPORT_VALIDATION_ERROR',
      'Malformed CSV: unterminated quoted field',
    );
  }
  values.push(current.trim());
  return values;
}

function parseCsv(rawContent) {
  if (typeof rawContent !== 'string' || rawContent.trim().length === 0) {
    throw serviceError(
      400,
      'IMPORT_VALIDATION_ERROR',
      'CSV rawContent must be a non-empty string',
    );
  }

  const lines = rawContent
    .split(/\r?\n|\r/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw serviceError(
      400,
      'IMPORT_VALIDATION_ERROR',
      'CSV must include a header row and at least one data row',
    );
  }

  const headers = parseCsvLine(lines[0]);
  if (headers.length === 0 || headers.some((h) => h.length === 0)) {
    throw serviceError(
      400,
      'IMPORT_VALIDATION_ERROR',
      'CSV header row contains empty column names',
    );
  }

  const records = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseCsvLine(lines[i]);
    if (cells.length !== headers.length) {
      throw serviceError(
        400,
        'IMPORT_VALIDATION_ERROR',
        `CSV row ${i} has ${cells.length} columns; expected ${headers.length}`,
      );
    }
    const rowObj = {};
    for (let j = 0; j < headers.length; j += 1) {
      const key = headers[j];
      rowObj[key] = coerceCoordValue(key, cells[j]);
    }
    records.push(rowObj);
  }

  return records;
}

function parseGeoJson(rawContent) {
  let parsed;
  if (typeof rawContent === 'string') {
    if (rawContent.trim().length === 0) {
      throw serviceError(
        400,
        'IMPORT_VALIDATION_ERROR',
        'GeoJSON rawContent must not be empty',
      );
    }
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      throw serviceError(
        400,
        'IMPORT_VALIDATION_ERROR',
        'Malformed GeoJSON: invalid JSON syntax',
      );
    }
  } else {
    parsed = rawContent;
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.type !== 'FeatureCollection' ||
    !Array.isArray(parsed.features)
  ) {
    throw serviceError(
      400,
      'IMPORT_VALIDATION_ERROR',
      'GeoJSON payload must be a FeatureCollection with a features array',
    );
  }

  return parsed.features.map((feature, idx) => {
    if (
      !feature ||
      typeof feature !== 'object' ||
      feature.type !== 'Feature' ||
      !feature.geometry ||
      !Array.isArray(feature.geometry.coordinates)
    ) {
      throw serviceError(
        400,
        'IMPORT_VALIDATION_ERROR',
        `Invalid GeoJSON Feature at index ${idx}: missing geometry.coordinates`,
      );
    }
    const properties =
      feature.properties &&
      typeof feature.properties === 'object' &&
      !Array.isArray(feature.properties)
        ? feature.properties
        : {};
    const coords = feature.geometry.coordinates;
    const isPoint =
      feature.geometry.type === 'Point' &&
      coords.length >= 2 &&
      Number.isFinite(Number(coords[0])) &&
      Number.isFinite(Number(coords[1]));

    return {
      geometryType: feature.geometry.type,
      coordinates: coords,
      ...(isPoint ? { lon: Number(coords[0]), lat: Number(coords[1]) } : {}),
      properties,
    };
  });
}

function parseJsonArray(rawContent) {
  let parsed;
  if (typeof rawContent === 'string') {
    if (rawContent.trim().length === 0) {
      throw serviceError(
        400,
        'IMPORT_VALIDATION_ERROR',
        'JSON rawContent must not be empty',
      );
    }
    try {
      parsed = JSON.parse(rawContent);
    } catch {
      throw serviceError(
        400,
        'IMPORT_VALIDATION_ERROR',
        'Malformed JSON: invalid JSON syntax',
      );
    }
  } else {
    parsed = rawContent;
  }

  if (!Array.isArray(parsed)) {
    throw serviceError(
      400,
      'IMPORT_VALIDATION_ERROR',
      'JSON import payload must be an array of objects',
    );
  }

  return parsed.map((item, idx) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw serviceError(
        400,
        'IMPORT_VALIDATION_ERROR',
        `Invalid JSON record at index ${idx}: expected a plain object`,
      );
    }
    return item;
  });
}

function normalizeDataset(sourceFormat, rawContent) {
  const format = String(sourceFormat || '')
    .trim()
    .toLowerCase();
  if (!SUPPORTED_FORMATS.has(format)) {
    throw serviceError(
      400,
      'IMPORT_VALIDATION_ERROR',
      `Unsupported sourceFormat: ${sourceFormat}. Allowed: csv, geojson, json`,
    );
  }

  if (format === 'csv') {
    return { format, records: parseCsv(rawContent) };
  }
  if (format === 'geojson') {
    return { format, records: parseGeoJson(rawContent) };
  }
  return { format, records: parseJsonArray(rawContent) };
}

export function createF19Service(db) {
  const adapter = createF19Adapter(db);
  const failureTimestamps = [];
  let openUntilMs = 0;

  const breaker = {
    isOpen(now = Date.now()) {
      return openUntilMs > now;
    },
    recordFailure(now = Date.now()) {
      const cutoff = now - 30_000;
      while (failureTimestamps.length > 0 && failureTimestamps[0] < cutoff) {
        failureTimestamps.shift();
      }
      failureTimestamps.push(now);
      if (failureTimestamps.length >= 5) {
        openUntilMs = now + 30_000;
      }
    },
    recordSuccess() {
      failureTimestamps.length = 0;
      openUntilMs = 0;
    },
    snapshot(now = Date.now()) {
      return {
        state: openUntilMs > now ? 'OPEN' : 'CLOSED',
        isOpen: openUntilMs > now,
        failuresInWindow: failureTimestamps.filter((t) => t >= now - 30_000)
          .length,
        failureThreshold: 5,
        windowMs: 30_000,
      };
    },
  };

  function buildCloudEvent(tenantId, subjectId, data) {
    return {
      specversion: '1.0',
      id: `evt_${crypto.randomBytes(8).toString('hex')}`,
      source: `/tenants/${tenantId}/ux/onboarding`,
      type: F19_EVENT_TYPE,
      datacontenttype: 'application/json',
      time: new Date().toISOString(),
      subject: subjectId,
      data,
    };
  }

  function listTemplates() {
    return INTERACTIVE_TEMPLATES.map((tpl) => ({
      ...tpl,
      requiredFields: [...tpl.requiredFields],
      defaultLayers: [...tpl.defaultLayers],
    }));
  }

  function importDataset({
    tenantId,
    actorId,
    sourceFormat,
    rawContent,
    templateId = null,
    simulateFailure = false,
  }) {
    const startMs = performance.now();

    if (simulateFailure) {
      breaker.recordFailure();
      const processingMs = Number((performance.now() - startMs).toFixed(4));
      if (breaker.isOpen()) {
        return {
          degradedFallback: true,
          fallbackCode: 'SES-2',
          circuit: breaker.snapshot(),
          processingMs,
          lcpBudgetCompliant: processingMs < LCP_BUDGET_MS,
        };
      }
      throw serviceError(
        502,
        'IMPORT_PIPELINE_FAILED',
        'Simulated importer pipeline failure',
      );
    }

    if (breaker.isOpen()) {
      const processingMs = Number((performance.now() - startMs).toFixed(4));
      return {
        degradedFallback: true,
        fallbackCode: 'SES-2',
        circuit: breaker.snapshot(),
        processingMs,
        lcpBudgetCompliant: processingMs < LCP_BUDGET_MS,
      };
    }

    const { format, records } = normalizeDataset(sourceFormat, rawContent);
    const dataset = adapter.saveImport({
      tenantId,
      sourceFormat: format,
      templateId,
      records,
      createdBy: actorId,
    });
    breaker.recordSuccess();

    const processingMs = Number((performance.now() - startMs).toFixed(4));
    return {
      degradedFallback: false,
      contract: F19_CONTRACT,
      dataset,
      processingMs,
      lcpBudgetCompliant: processingMs < LCP_BUDGET_MS,
      cloudEvent: buildCloudEvent(tenantId, dataset.id, {
        sourceFormat: format,
        templateId: dataset.templateId,
        recordCount: dataset.recordCount,
        checksum: dataset.checksum,
        processingMs,
      }),
    };
  }

  function advanceOnboardingStep({ tenantId, actorId, id, nextStep }) {
    const existing = adapter.getById({ tenantId, id });
    if (!existing) {
      throw serviceError(
        404,
        'NOT_FOUND',
        `Onboarding record not found: ${id}`,
      );
    }

    const currentStep = existing.payload?.currentStep || 'step_welcome';
    const currentIndex = ONBOARDING_STEPS.indexOf(currentStep);
    const nextIndex = ONBOARDING_STEPS.indexOf(nextStep);

    if (
      nextIndex === -1 ||
      currentIndex === -1 ||
      nextIndex !== currentIndex + 1
    ) {
      throw serviceError(
        400,
        'INVALID_ONBOARDING_TRANSITION',
        `Invalid onboarding transition from '${currentStep}' to '${nextStep}'. Allowed order: ${ONBOARDING_STEPS.join(' -> ')}`,
      );
    }

    const completedSteps = Array.isArray(existing.payload?.completedSteps)
      ? existing.payload.completedSteps
      : [];
    const nextCompletedSteps = completedSteps.includes(currentStep)
      ? [...completedSteps]
      : [...completedSteps, currentStep];

    const updated = adapter.update({
      tenantId,
      actorId: actorId || 'system',
      id,
      expectedVersion: existing.version,
      status: nextStep === 'step_active' ? 'active' : 'in_progress',
      payload: {
        ...existing.payload,
        currentStep: nextStep,
        completedSteps: nextCompletedSteps,
        onboardingComplete: nextStep === 'step_active',
        lastTransitionAt: new Date().toISOString(),
      },
    });

    const record = updated.record || updated;
    return {
      contract: F19_CONTRACT,
      record,
      previousStep: currentStep,
      currentStep: nextStep,
      onboardingComplete: nextStep === 'step_active',
      cloudEvent: buildCloudEvent(tenantId, record.id, {
        previousStep: currentStep,
        currentStep: nextStep,
        version: record.version,
      }),
    };
  }

  return {
    contract: F19_CONTRACT,
    eventType: F19_EVENT_TYPE,
    create({ tenantId, actorId, title, status, idempotencyKey, payload }) {
      if (!title || typeof title !== 'string' || !title.trim()) {
        throw serviceError(400, 'VALIDATION_ERROR', 'title is required');
      }
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return { ...cached, idempotentHit: true };
      }
      const initialStep = payload?.currentStep || 'step_welcome';
      if (!ONBOARDING_STEPS.includes(initialStep)) {
        throw serviceError(
          400,
          'INVALID_ONBOARDING_TRANSITION',
          `Invalid initial onboarding step: '${initialStep}'`,
        );
      }
      const created = adapter.create({
        tenantId,
        actorId,
        title: title.trim(),
        status:
          status || (initialStep === 'step_active' ? 'active' : 'in_progress'),
        payload: {
          contract: F19_CONTRACT,
          ...payload,
          currentStep: initialStep,
          completedSteps: Array.isArray(payload?.completedSteps)
            ? payload.completedSteps
            : [],
          onboardingComplete: initialStep === 'step_active',
        },
      });
      const response = {
        record: created.record,
        idempotentHit: false,
        cloudEvent: buildCloudEvent(tenantId, created.record.id, {
          currentStep: initialStep,
          status: created.record.status,
        }),
      };
      if (idempotencyKey) {
        adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },
    getById: (tenantId, id) => adapter.getById({ tenantId, id }),
    list: (tenantId, opts = {}) => adapter.list({ tenantId, ...opts }).items,
    update: ({
      tenantId,
      actorId,
      id,
      expectedVersion,
      title,
      status,
      payload,
    }) => {
      const res = adapter.update({
        tenantId,
        actorId,
        id,
        expectedVersion,
        title,
        status,
        payload,
      });
      return res.record || res;
    },
    remove: (tenantId, id, actorId = 'system') =>
      Boolean(adapter.delete({ tenantId, id, actorId })?.deleted),
    importDataset,
    listTemplates,
    listImports: (tenantId, opts) => adapter.listImports(tenantId, opts),
    getImportById: (tenantId, id) => adapter.getImportById(tenantId, id),
    advanceOnboardingStep,
    getTelemetry: (tenantId) => ({
      featureId: 'R32-F19',
      contract: F19_CONTRACT,
      circuit: breaker.snapshot(),
      templatesCount: INTERACTIVE_TEMPLATES.length,
      importsCount: adapter.listImports(tenantId, { limit: 100 }).length,
    }),
  };
}
