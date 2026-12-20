import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  F43_CONTRACT,
  F43_EVENT_TYPE,
  createF43Adapter,
} from './multi_domain_time_scrubber_engine_adapter.js';

const VALID_DOMAINS = new Set(['air', 'sea', 'satellite', 'ground']);
const LAT_SLA_MS = 150;
const BREAKER_FAILURE_THRESHOLD = 5;
const BREAKER_WINDOW_MS = 30_000;
const BREAKER_OPEN_COOLDOWN_MS = 30_000;
const MORTON_BITS = 16;
const MORTON_MAX = (1 << MORTON_BITS) - 1;

/**
 * Interleaves quantized (lat, lon) 16-bit integers into a deterministic
 * 32-bit Z-order / Morton hex key (8 hex characters).
 */
export function computeZOrderKey(lat, lon) {
  const numLat = Number(lat);
  const numLon = Number(lon);
  if (!Number.isFinite(numLat) || numLat < -90 || numLat > 90) {
    throw new RangeError(
      `lat must be a finite number in [-90, 90], got ${lat}`,
    );
  }
  if (!Number.isFinite(numLon) || numLon < -180 || numLon > 180) {
    throw new RangeError(
      `lon must be a finite number in [-180, 180], got ${lon}`,
    );
  }

  const qLat = Math.max(
    0,
    Math.min(MORTON_MAX, Math.round(((numLat + 90) / 180) * MORTON_MAX)),
  );
  const qLon = Math.max(
    0,
    Math.min(MORTON_MAX, Math.round(((numLon + 180) / 360) * MORTON_MAX)),
  );

  let morton = 0n;
  for (let i = 0; i < MORTON_BITS; i++) {
    const bitLat = BigInt((qLat >> i) & 1);
    const bitLon = BigInt((qLon >> i) & 1);
    morton |= (bitLon << BigInt(2 * i)) | (bitLat << BigInt(2 * i + 1));
  }

  return morton.toString(16).padStart(8, '0');
}

function buildCloudEvent({ tenantId, actorId, action, subject, data }) {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    source: `urn:gods-eye:geo:time-scrubber:${tenantId}`,
    type: F43_EVENT_TYPE,
    subject: subject || action,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    aethercontract: F43_CONTRACT,
    aetheractor: actorId || 'system',
    aetheraction: action,
    data,
  };
}

function createCircuitBreaker({
  threshold = BREAKER_FAILURE_THRESHOLD,
  windowMs = BREAKER_WINDOW_MS,
  cooldownMs = BREAKER_OPEN_COOLDOWN_MS,
} = {}) {
  let failureTimestamps = [];
  let openedAt = null;

  const prune = (now) => {
    const cutoff = now - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts >= cutoff);
  };

  return {
    isOpen(now = Date.now()) {
      if (openedAt !== null) {
        if (now - openedAt < cooldownMs) {
          return true;
        }
        openedAt = null;
        failureTimestamps = [];
      }
      prune(now);
      return false;
    },
    recordSuccess() {
      failureTimestamps = [];
      openedAt = null;
    },
    recordFailure(now = Date.now()) {
      prune(now);
      failureTimestamps.push(now);
      if (failureTimestamps.length >= threshold) {
        openedAt = now;
      }
    },
    getState(now = Date.now()) {
      const open = this.isOpen(now);
      return {
        state: open ? 'open' : 'closed',
        recentFailures: failureTimestamps.length,
        threshold,
        windowMs,
        openedAt,
      };
    },
  };
}

function formatRecordResult(res, { tenantId, actorId, action }) {
  const record = res.record || res;
  const auditChecksum =
    res.audit?.checksum ||
    res.auditChecksum ||
    sha256Json({ id: record.id, tenantId, action, version: record.version });
  const cloudEvent = buildCloudEvent({
    tenantId,
    actorId,
    action,
    subject: record.id,
    data: { id: record.id, status: record.status, version: record.version },
  });
  return {
    ...record,
    auditChecksum,
    cloudEvent,
  };
}

/**
 * Creates the R32-F43 4D Multi-Domain Time-Scrubber Engine service.
 */
export function createF43Service({ db }) {
  const adapter = createF43Adapter(db);
  const breaker = createCircuitBreaker();
  const telemetry = {
    indexedKeyframes: 0,
    windowQueries: 0,
    fallbackInvocations: 0,
    slaBreaches: 0,
    latencySamplesMs: [],
    lastLatencyMs: 0,
    lastIndexedAt: null,
  };

  const recordLatency = (ms) => {
    const rounded = Number(ms.toFixed(3));
    telemetry.lastLatencyMs = rounded;
    telemetry.latencySamplesMs.push(rounded);
    if (telemetry.latencySamplesMs.length > 200) {
      telemetry.latencySamplesMs.shift();
    }
    if (rounded >= LAT_SLA_MS) {
      telemetry.slaBreaches += 1;
    }
    return rounded;
  };

  function validateKeyframeInput(input) {
    if (!input || typeof input !== 'object') {
      const err = new Error('Keyframe input must be an object');
      err.statusCode = 400;
      throw err;
    }
    const timelineId =
      typeof input.timelineId === 'string' ? input.timelineId.trim() : '';
    if (!timelineId) {
      const err = new Error('timelineId is required');
      err.statusCode = 400;
      throw err;
    }
    const domain =
      typeof input.domain === 'string' ? input.domain.trim().toLowerCase() : '';
    if (!VALID_DOMAINS.has(domain)) {
      const err = new Error(
        `domain must be one of: ${Array.from(VALID_DOMAINS).join(', ')}`,
      );
      err.statusCode = 400;
      throw err;
    }
    const entityId =
      typeof input.entityId === 'string' ? input.entityId.trim() : '';
    if (!entityId) {
      const err = new Error('entityId is required');
      err.statusCode = 400;
      throw err;
    }
    const tsMs = Number(input.tsMs);
    if (!Number.isFinite(tsMs) || tsMs < 0) {
      const err = new Error('tsMs must be a non-negative finite number');
      err.statusCode = 400;
      throw err;
    }
    const lat = Number(input.lat);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      const err = new Error('lat must be a finite number between -90 and 90');
      err.statusCode = 400;
      throw err;
    }
    const lon = Number(input.lon);
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) {
      const err = new Error('lon must be a finite number between -180 and 180');
      err.statusCode = 400;
      throw err;
    }
    const altM =
      input.altM === undefined || input.altM === null ? 0 : Number(input.altM);
    if (!Number.isFinite(altM)) {
      const err = new Error('altM must be a finite number');
      err.statusCode = 400;
      throw err;
    }

    return {
      timelineId,
      domain,
      entityId,
      tsMs: Math.trunc(tsMs),
      lat,
      lon,
      altM,
    };
  }

  return {
    contract: F43_CONTRACT,
    eventType: F43_EVENT_TYPE,
    computeZOrderKey,

    create(
      tenantId,
      actorId,
      { title, status = 'active', payload = {}, idempotencyKey } = {},
    ) {
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }
      const res = adapter.create({ tenantId, actorId, title, status, payload });
      const formatted = formatRecordResult(res, {
        tenantId,
        actorId,
        action: 'timeline.created',
      });
      if (idempotencyKey) {
        adapter.saveIdempotent({
          tenantId,
          idempotencyKey,
          response: formatted,
        });
      }
      return formatted;
    },

    getById(tenantId, id) {
      const record = adapter.getById({ tenantId, id });
      if (!record) return null;
      return formatRecordResult(record, {
        tenantId,
        actorId: 'system',
        action: 'timeline.read',
      });
    },

    list(tenantId, { status, limit, offset } = {}) {
      const rows = adapter.list({ tenantId, status, limit, offset });
      if (Array.isArray(rows)) {
        return rows.map((row) =>
          formatRecordResult(row, {
            tenantId,
            actorId: 'system',
            action: 'timeline.listed',
          }),
        );
      }
      return rows;
    },

    update(
      tenantId,
      id,
      actorId,
      { expectedVersion, title, status, payload } = {},
    ) {
      const res = adapter.update({
        tenantId,
        id,
        actorId,
        expectedVersion,
        title,
        status,
        payload,
      });
      if (!res) return null;
      return formatRecordResult(res, {
        tenantId,
        actorId,
        action: 'timeline.updated',
      });
    },

    delete(tenantId, id, actorId) {
      const existing = adapter.getById({ tenantId, id });
      if (!existing) return null;
      adapter.deleteKeyframesByTimeline({ tenantId, timelineId: id });
      const res = adapter.delete({ tenantId, id, actorId });
      const record = res?.record || existing;
      return formatRecordResult(
        { record, audit: res?.audit },
        { tenantId, actorId, action: 'timeline.deleted' },
      );
    },

    indexKeyframe(tenantId, actorId, input) {
      const startedAt = performance.now();
      const validated = validateKeyframeInput(input);
      const zOrderKey = computeZOrderKey(validated.lat, validated.lon);
      const indexedAt = new Date().toISOString();
      const id = input.id || `kf_${crypto.randomUUID()}`;

      if (breaker.isOpen()) {
        telemetry.fallbackInvocations += 1;
        const latencyMs = recordLatency(performance.now() - startedAt);
        const fallbackChecksum = sha256Json({
          tag: 'SES-2',
          tenantId,
          timelineId: validated.timelineId,
          domain: validated.domain,
          entityId: validated.entityId,
          zOrderKey,
          tsMs: validated.tsMs,
        });
        return {
          id,
          tenantId,
          timelineId: validated.timelineId,
          domain: validated.domain,
          entityId: validated.entityId,
          zOrderKey,
          tsMs: validated.tsMs,
          lat: validated.lat,
          lon: validated.lon,
          altM: validated.altM,
          checksum: fallbackChecksum,
          indexedAt,
          degraded: true,
          fallbackCode: 'SES-2',
          latencyMs,
          slaMet: latencyMs < LAT_SLA_MS,
          auditChecksum: fallbackChecksum,
          cloudEvent: buildCloudEvent({
            tenantId,
            actorId,
            action: 'keyframe.fallback_ses2',
            subject: id,
            data: {
              timelineId: validated.timelineId,
              zOrderKey,
              fallbackCode: 'SES-2',
            },
          }),
        };
      }

      try {
        const persisted = adapter.insertKeyframe({
          id,
          tenant_id: tenantId,
          timeline_id: validated.timelineId,
          domain: validated.domain,
          entity_id: validated.entityId,
          z_order_key: zOrderKey,
          ts_ms: validated.tsMs,
          lat: validated.lat,
          lon: validated.lon,
          alt_m: validated.altM,
          indexed_at: indexedAt,
        });

        breaker.recordSuccess();
        telemetry.indexedKeyframes += 1;
        telemetry.lastIndexedAt = indexedAt;
        const latencyMs = recordLatency(performance.now() - startedAt);

        const cloudEvent = buildCloudEvent({
          tenantId,
          actorId,
          action: 'keyframe.indexed',
          subject: id,
          data: {
            timelineId: validated.timelineId,
            domain: validated.domain,
            entityId: validated.entityId,
            zOrderKey,
            tsMs: validated.tsMs,
            latencyMs,
          },
        });

        return {
          id: persisted.id,
          tenantId: persisted.tenant_id,
          timelineId: persisted.timeline_id,
          domain: persisted.domain,
          entityId: persisted.entity_id,
          zOrderKey: persisted.z_order_key,
          tsMs: persisted.ts_ms,
          lat: persisted.lat,
          lon: persisted.lon,
          altM: persisted.alt_m,
          checksum: persisted.checksum,
          indexedAt: persisted.indexed_at,
          degraded: false,
          latencyMs,
          slaMet: latencyMs < LAT_SLA_MS,
          auditChecksum: persisted.checksum,
          cloudEvent,
        };
      } catch (err) {
        breaker.recordFailure();
        telemetry.fallbackInvocations += 1;
        const latencyMs = recordLatency(performance.now() - startedAt);
        const fallbackChecksum = sha256Json({
          tag: 'SES-2',
          tenantId,
          timelineId: validated.timelineId,
          zOrderKey,
          tsMs: validated.tsMs,
          error: err.message,
        });
        return {
          id,
          tenantId,
          timelineId: validated.timelineId,
          domain: validated.domain,
          entityId: validated.entityId,
          zOrderKey,
          tsMs: validated.tsMs,
          lat: validated.lat,
          lon: validated.lon,
          altM: validated.altM,
          checksum: fallbackChecksum,
          indexedAt,
          degraded: true,
          fallbackCode: 'SES-2',
          error: err.message,
          latencyMs,
          slaMet: latencyMs < LAT_SLA_MS,
          auditChecksum: fallbackChecksum,
          cloudEvent: buildCloudEvent({
            tenantId,
            actorId,
            action: 'keyframe.fallback_ses2',
            subject: id,
            data: {
              timelineId: validated.timelineId,
              zOrderKey,
              fallbackCode: 'SES-2',
              error: err.message,
            },
          }),
        };
      }
    },

    queryWindow(tenantId, timelineId, { startMs, endMs, domain, limit } = {}) {
      const startedAt = performance.now();
      const normalizedDomain = domain
        ? String(domain).trim().toLowerCase()
        : undefined;
      if (normalizedDomain && !VALID_DOMAINS.has(normalizedDomain)) {
        const err = new Error(
          `domain must be one of: ${Array.from(VALID_DOMAINS).join(', ')}`,
        );
        err.statusCode = 400;
        throw err;
      }

      const parsedStart =
        startMs !== undefined && startMs !== null && startMs !== ''
          ? Number(startMs)
          : undefined;
      const parsedEnd =
        endMs !== undefined && endMs !== null && endMs !== ''
          ? Number(endMs)
          : undefined;

      const rows = adapter.listKeyframesInWindow({
        tenantId,
        timelineId,
        startMs: Number.isFinite(parsedStart) ? parsedStart : undefined,
        endMs: Number.isFinite(parsedEnd) ? parsedEnd : undefined,
        domain: normalizedDomain,
        limit,
      });

      telemetry.windowQueries += 1;
      const latencyMs = recordLatency(performance.now() - startedAt);

      const keyframes = rows.map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        timelineId: row.timeline_id,
        domain: row.domain,
        entityId: row.entity_id,
        zOrderKey: row.z_order_key,
        tsMs: row.ts_ms,
        lat: row.lat,
        lon: row.lon,
        altM: row.alt_m,
        checksum: row.checksum,
        indexedAt: row.indexed_at,
      }));

      return {
        tenantId,
        timelineId,
        startMs: Number.isFinite(parsedStart) ? parsedStart : null,
        endMs: Number.isFinite(parsedEnd) ? parsedEnd : null,
        domain: normalizedDomain || null,
        count: keyframes.length,
        latencyMs,
        slaMet: latencyMs < LAT_SLA_MS,
        keyframes,
      };
    },

    getTelemetry(tenantId) {
      const stats = adapter.countKeyframesByTenant(tenantId);
      const samples = telemetry.latencySamplesMs;
      const avgLatencyMs =
        samples.length > 0
          ? Number(
              (samples.reduce((sum, v) => sum + v, 0) / samples.length).toFixed(
                3,
              ),
            )
          : 0;
      const maxLatencyMs = samples.length > 0 ? Math.max(...samples) : 0;

      return {
        tenantId,
        contract: F43_CONTRACT,
        eventType: F43_EVENT_TYPE,
        slaMs: LAT_SLA_MS,
        totalKeyframesPersisted: stats.count || 0,
        minTsMs: stats.min_ts_ms ?? null,
        maxTsMs: stats.max_ts_ms ?? null,
        indexedKeyframes: telemetry.indexedKeyframes,
        windowQueries: telemetry.windowQueries,
        fallbackInvocations: telemetry.fallbackInvocations,
        slaBreaches: telemetry.slaBreaches,
        lastLatencyMs: telemetry.lastLatencyMs,
        avgLatencyMs,
        maxLatencyMs,
        lastIndexedAt: telemetry.lastIndexedAt,
        circuitBreaker: breaker.getState(),
      };
    },
  };
}
