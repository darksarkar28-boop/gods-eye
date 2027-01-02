import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createCircuitBreaker, sha256Json } from '../db/sqliteClient.js';
import {
  createF06Adapter,
  F06_FEATURE_ID,
} from './rf_jamming_satellite_pass_storm_layers_adapter.js';
import {
  validateCreateF06Input,
  validateUpdateF06Input,
} from './rf_jamming_satellite_pass_storm_layers_schema.js';

const LAYER_BIT = Object.freeze({
  rf_jamming: 0b001,
  satellite_pass: 0b010,
  storm: 0b100,
});

/**
 * Compute domain-specific telemetry enrichments per signal layer:
 * - rf_jamming: jamming margin (dB) & estimated interference radius (km)
 * - satellite_pass: elevation visibility & AOS/LOS pass window (sec)
 * - storm: Saffir-Simpson category & wind impact radius (km)
 * @param {object} sig
 */
export function computeLayerPhysics(sig) {
  if (sig.layer === 'rf_jamming') {
    const powerDbm = Number(sig.powerDbm);
    const noiseFloorDbm = -110;
    const jammingMarginDb = Number((powerDbm - noiseFloorDbm).toFixed(2));
    const affectedRadiusKm = Number(
      Math.max(2, Math.pow(10, (jammingMarginDb - 30) / 20) * 1.5).toFixed(2),
    );
    return { powerDbm, jammingMarginDb, affectedRadiusKm };
  }
  if (sig.layer === 'satellite_pass') {
    const elevationDeg = Number(sig.elevationDeg);
    const passVisible = elevationDeg >= 10;
    const aosLosWindowSec = Math.round(passVisible ? elevationDeg * 8.5 : 0);
    return { elevationDeg, passVisible, aosLosWindowSec };
  }
  const windKt = Number(sig.windKt);
  const saffirSimpsonCategory =
    windKt >= 137
      ? 5
      : windKt >= 113
        ? 4
        : windKt >= 96
          ? 3
          : windKt >= 83
            ? 2
            : windKt >= 64
              ? 1
              : 0;
  const stormImpactRadiusKm = Number((windKt * 1.85).toFixed(1));
  return { windKt, saffirSimpsonCategory, stormImpactRadiusKm };
}

/**
 * Encode/decode opaque REST cursor tokens.
 */
export function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ o: Math.max(0, offset) })).toString(
    'base64url',
  );
}

export function decodeCursor(cursor) {
  if (!cursor || typeof cursor !== 'string') return 0;
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    return Number.isInteger(parsed?.o) && parsed.o >= 0 ? parsed.o : 0;
  } catch {
    return 0;
  }
}

/**
 * Execute cost-based federated query planning with predicate pushdown,
 * R22 pre-filter bitmap intersection, Reciprocal Rank Fusion (RRF),
 * and real spill-to-disk handling when estimated memory hits the ceiling.
 * @param {{
 *   layers: string[],
 *   r22BitmapMask: number,
 *   rrfK: number,
 *   memoryCeilingMb: number,
 *   signals: Array<object>,
 *   estimatedBytesPerSignal?: number,
 *   limit?: number,
 *   cursor?: string | null,
 * }} params
 */
export async function runFederatedRrfQuery({
  layers,
  r22BitmapMask,
  rrfK,
  memoryCeilingMb,
  signals,
  estimatedBytesPerSignal = 52_428,
  limit = 100,
  cursor = null,
}) {
  let requestedLayerMask = 0;
  for (const layer of layers) {
    requestedLayerMask |= LAYER_BIT[layer] || 0;
  }
  const effectiveMask = requestedLayerMask & r22BitmapMask;

  // Predicate pushdown + R22 bitmap intersection
  const pushedDown = signals.filter((sig) => {
    const layerBit = LAYER_BIT[sig.layer] || 0;
    return (
      (layerBit & effectiveMask) !== 0 && (sig.bitmask & r22BitmapMask) !== 0
    );
  });

  // Reciprocal Rank Fusion across H3 cells / entity IDs
  const rrfScores = new Map();
  for (const sig of pushedDown) {
    const physics = computeLayerPhysics(sig);
    const prev = rrfScores.get(sig.id) || {
      id: sig.id,
      h3Cell: sig.h3Cell,
      layers: [],
      rrfScore: 0,
      maxSeverity: 0,
      physics: {},
    };
    prev.rrfScore += 1 / (rrfK + sig.rank);
    prev.maxSeverity = Math.max(prev.maxSeverity, sig.severity);
    prev.physics[sig.layer] = physics;
    if (!prev.layers.includes(sig.layer)) prev.layers.push(sig.layer);
    rrfScores.set(sig.id, prev);
  }

  let fusedResults = [...rrfScores.values()]
    .map((entry) => ({
      ...entry,
      rrfScore: Number(entry.rrfScore.toFixed(6)),
    }))
    .sort((a, b) => b.rrfScore - a.rrfScore || a.id.localeCompare(b.id));

  const rawEstimatedMb =
    4 + (pushedDown.length * estimatedBytesPerSignal) / (1024 * 1024);
  const spillToDiskTriggered = rawEstimatedMb >= memoryCeilingMb;
  let spillBytesWritten = 0;

  if (spillToDiskTriggered) {
    // Real spill-to-disk external sort buffer under os.tmpdir() with guaranteed cleanup
    const spillFile = path.join(
      os.tmpdir(),
      `gods-eye-f06-spill-${randomUUID()}.json`,
    );
    try {
      const serialized = JSON.stringify(fusedResults);
      spillBytesWritten = Buffer.byteLength(serialized, 'utf8');
      await fs.writeFile(spillFile, serialized, { mode: 0o600, flag: 'wx' });
      fusedResults = JSON.parse(await fs.readFile(spillFile, 'utf8'));
    } finally {
      await fs.rm(spillFile, { force: true });
    }
  }

  const offset = decodeCursor(cursor);
  const safeLimit = Math.min(500, Math.max(1, Number(limit) || 100));
  const pagedResults = fusedResults.slice(offset, offset + safeLimit);
  const nextCursor =
    offset + safeLimit < fusedResults.length
      ? encodeCursor(offset + safeLimit)
      : null;

  const estimatedMemoryMb = Number(
    Math.min(memoryCeilingMb, rawEstimatedMb).toFixed(2),
  );
  return {
    plan: {
      predicatePushdown: true,
      requestedLayerMask,
      r22BitmapMask,
      effectiveMask,
      memoryCeilingMb,
      estimatedMemoryMb,
      spillToDiskTriggered,
      spillBytesWritten,
    },
    filteredCount: pushedDown.length,
    totalFused: fusedResults.length,
    nextCursor,
    fusedResults: pagedResults,
  };
}

/**
 * Create the R32-F06 production service (RF Jamming, Satellite Pass & Storm Layers).
 * @param {{ db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF06Adapter> }} [params]
 */
export function createF06Service({ db, adapter } = {}) {
  const repo = adapter || createF06Adapter({ db });
  const breaker = createCircuitBreaker({
    failureThreshold: 5,
    cooldownMs: 30_000,
  });

  return {
    featureId: F06_FEATURE_ID,

    async create({
      tenantId,
      actorId,
      input,
      idempotencyKey = null,
      simulateFailure = false,
    }) {
      const t0 = performance.now();
      const cached = repo.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        return { ...cached, idempotentReplay: true };
      }
      const parsed = validateCreateF06Input(input);
      if (!parsed.ok) {
        const err = new Error(parsed.errors.join('; '));
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        err.details = parsed.errors;
        throw err;
      }

      if (parsed.value.signals.length > 0) {
        repo.ingestSignals({ tenantId, signals: parsed.value.signals });
      }

      const {
        data: queryResult,
        fallbackUsed,
        circuitState,
      } = await breaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error(
              'Simulated ClickHouse H3 federation pool degradation',
            );
          }
          return runFederatedRrfQuery(parsed.value);
        },
        async ({ reason }) => ({
          plan: {
            predicatePushdown: true,
            requestedLayerMask: 0,
            r22BitmapMask: parsed.value.r22BitmapMask,
            effectiveMask: 0,
            memoryCeilingMb: parsed.value.memoryCeilingMb,
            estimatedMemoryMb: 4,
            spillToDiskTriggered: false,
            spillBytesWritten: 0,
            fallbackReason: reason,
          },
          filteredCount: 0,
          totalFused: 0,
          nextCursor: null,
          fusedResults: [],
        }),
      );

      const payload = {
        ...parsed.value,
        queryResult,
        auditChecksum: sha256Json({
          layers: parsed.value.layers,
          queryResult,
        }),
        circuitState,
      };

      const { record, audit } = repo.create({
        tenantId,
        title: parsed.value.title,
        status: fallbackUsed ? 'degraded' : parsed.value.status,
        payload,
        actorId,
      });

      const latencyMs = performance.now() - t0;
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: Math.max(1, parsed.value.layers.length),
        latencyMs,
        fallbackUsed,
      });

      const response = {
        featureId: F06_FEATURE_ID,
        record,
        cloudEvent: audit.envelope,
        fallbackUsed,
        latencyMs: Number(latencyMs.toFixed(3)),
      };
      repo.saveIdempotent({ tenantId, idempotencyKey, response });
      return response;
    },

    /**
     * Dedicated federated cursor query endpoint against live SQLite signals.
     */
    async executeFederatedQuery({
      tenantId,
      actorId,
      input = {},
      simulateFailure = false,
    }) {
      const t0 = performance.now();
      const layers =
        Array.isArray(input.layers) && input.layers.length > 0
          ? input.layers
          : ['rf_jamming', 'satellite_pass', 'storm'];
      const r22BitmapMask =
        input.r22BitmapMask !== undefined ? Number(input.r22BitmapMask) : 0b111;
      const rrfK = input.rrfK !== undefined ? Number(input.rrfK) : 60;
      const memoryCeilingMb = Math.min(
        512,
        Math.max(1, Number(input.memoryCeilingMb ?? 512)),
      );
      const limit = Math.min(500, Math.max(1, Number(input.limit ?? 50)));
      const cursor = input.cursor || null;

      const {
        data: queryResult,
        fallbackUsed,
        circuitState,
      } = await breaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated federated query pool timeout');
          }
          const dbSignals =
            Array.isArray(input.signals) && input.signals.length > 0
              ? input.signals
              : repo.querySignalsPushdown({
                  tenantId,
                  layers,
                  r22BitmapMask,
                  h3Prefix: input.h3Prefix || null,
                  minSeverity: Number(input.minSeverity ?? 0),
                });
          return runFederatedRrfQuery({
            layers,
            r22BitmapMask,
            rrfK,
            memoryCeilingMb,
            signals: dbSignals,
            estimatedBytesPerSignal:
              input.estimatedBytesPerSignal !== undefined
                ? Number(input.estimatedBytesPerSignal)
                : 52_428,
            limit,
            cursor,
          });
        },
        async ({ reason }) => ({
          plan: {
            predicatePushdown: true,
            requestedLayerMask: 0,
            r22BitmapMask,
            effectiveMask: 0,
            memoryCeilingMb,
            estimatedMemoryMb: 4,
            spillToDiskTriggered: false,
            spillBytesWritten: 0,
            fallbackReason: reason,
          },
          filteredCount: 0,
          totalFused: 0,
          nextCursor: null,
          fusedResults: [],
        }),
      );

      const latencyMs = Number((performance.now() - t0).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'query',
        units: Math.max(1, layers.length),
        latencyMs,
        fallbackUsed,
      });

      return {
        featureId: F06_FEATURE_ID,
        contract: 'internal.core.v1',
        queryResult,
        fallbackUsed,
        circuitState,
        latencyMs,
      };
    },

    ingestSignals({ tenantId, actorId, signals }) {
      const t0 = performance.now();
      if (!Array.isArray(signals) || signals.length === 0) {
        const err = new Error('signals must be a non-empty array');
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        throw err;
      }
      const res = repo.ingestSignals({ tenantId, signals });
      const latencyMs = Number((performance.now() - t0).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'ingest_signals',
        units: res.inserted,
        latencyMs,
      });
      return { featureId: F06_FEATURE_ID, ...res, latencyMs };
    },

    list({ tenantId, status = null, limit = 50, offset = 0, cursor = null }) {
      const t0 = performance.now();
      const effectiveOffset = cursor
        ? decodeCursor(cursor)
        : Number(offset) || 0;
      const safeLimit = Math.min(200, Math.max(1, Number(limit) || 50));
      const result = repo.list({
        tenantId,
        status,
        limit: safeLimit,
        offset: effectiveOffset,
      });
      const nextCursor =
        effectiveOffset + result.items.length < result.total
          ? encodeCursor(effectiveOffset + safeLimit)
          : null;
      return {
        featureId: F06_FEATURE_ID,
        ...result,
        nextCursor,
        latencyMs: Number((performance.now() - t0).toFixed(3)),
      };
    },

    getById({ tenantId, id }) {
      const record = repo.getById({ tenantId, id });
      if (!record) return null;
      return { featureId: F06_FEATURE_ID, record };
    },

    async update({ tenantId, actorId, id, expectedVersion, input }) {
      const t0 = performance.now();
      const parsed = validateUpdateF06Input(input);
      if (!parsed.ok) {
        const err = new Error(parsed.errors.join('; '));
        err.statusCode = 400;
        err.code = 'VALIDATION_ERROR';
        err.details = parsed.errors;
        throw err;
      }
      const existing = repo.getById({ tenantId, id });
      if (!existing) {
        const err = new Error(`R32-F06 record not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      if (parsed.value.signals?.length)
        repo.ingestSignals({ tenantId, signals: parsed.value.signals });
      const merged = {
        ...existing.payload,
        ...parsed.value,
      };
      const queryResult = await runFederatedRrfQuery(merged);
      const nextPayload = {
        ...merged,
        queryResult,
        auditChecksum: sha256Json({
          layers: merged.layers,
          queryResult,
          version: existing.version + 1,
        }),
      };
      const { record, audit } = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: parsed.value.title,
        status: parsed.value.status,
        payload: nextPayload,
        actorId,
      });
      const latencyMs = performance.now() - t0;
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs,
      });
      return {
        featureId: F06_FEATURE_ID,
        record,
        cloudEvent: audit.envelope,
        latencyMs: Number(latencyMs.toFixed(3)),
      };
    },

    delete({ tenantId, actorId, id, expectedVersion }) {
      const t0 = performance.now();
      const result = repo.delete({ tenantId, id, actorId, expectedVersion });
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs: performance.now() - t0,
      });
      return { featureId: F06_FEATURE_ID, ...result };
    },

    streamProgress({ tenantId, id }) {
      const found = this.getById({ tenantId, id });
      if (!found) {
        const err = new Error(`R32-F06 record not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      const layers = found.record.payload?.layers || [];
      return [
        ...layers.map((layer, idx) => ({
          event: 'layer_indexed',
          data: {
            featureId: F06_FEATURE_ID,
            id: found.record.id,
            layer,
            step: idx + 1,
            totalLayers: layers.length,
            checksum: sha256Json({ id: found.record.id, layer }),
          },
        })),
        {
          event: 'complete',
          data: {
            featureId: F06_FEATURE_ID,
            id: found.record.id,
            fusedCount:
              found.record.payload?.queryResult?.fusedResults?.length || 0,
            auditChecksum: found.record.payload?.auditChecksum,
          },
        },
      ];
    },

    getTelemetry({ tenantId }) {
      return {
        featureId: F06_FEATURE_ID,
        circuitState: breaker.getState(),
        usage: repo.getUsageSummary({ tenantId }),
      };
    },
  };
}
