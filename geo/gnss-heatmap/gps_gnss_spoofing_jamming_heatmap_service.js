import { isValidCell, cellToBoundary, cellToLatLng } from 'h3-js';
import crypto from 'node:crypto';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  F42_CONTRACT,
  F42_EVENT_TYPE,
  createF42Adapter,
} from './gps_gnss_spoofing_jamming_heatmap_adapter.js';

const FRESH_MS = 30_000;

function makeHttpError(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

function buildCloudEventEnvelope({ tenantId, subject, data }) {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    type: F42_EVENT_TYPE,
    source: '/gods-eye/r32-f42',
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * Compute GNSS interference severity from NIC, NACp, and AIS jump metrics.
 * High/critical thresholds trigger when nicScore <= 4 || nacpScore <= 4 || aisJumpKm >= 50.
 */
function computeSeverity({ nicScore, nacpScore, aisJumpKm }) {
  if (nicScore <= 2 || nacpScore <= 2 || aisJumpKm >= 100) {
    return 'critical';
  }
  if (nicScore <= 4 || nacpScore <= 4 || aisJumpKm >= 50) {
    return 'high';
  }
  if (nicScore <= 6 || nacpScore <= 6 || aisJumpKm >= 15) {
    return 'medium';
  }
  return 'low';
}

function invalid(code) {
  throw makeHttpError(400, code, code);
}

function pageBounds(limit, offset) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 1000000
  )
    invalid('INVALID_PAGE');
}

export function createF42Service({ db, now = Date.now }) {
  const adapter = createF42Adapter(db);
  const flat = ({ record, audit }) => ({
    ...record,
    auditChecksum: audit?.eventHash ?? record.checksum,
    cloudEvent:
      audit?.envelope ??
      buildCloudEventEnvelope({
        tenantId: record.tenantId,
        subject: record.id + ':state',
        data: {
          id: record.id,
          version: record.version,
          checksum: record.checksum,
          contract: F42_CONTRACT,
        },
      }),
  });
  // Keep the audit entry, usage and replay receipt in the same transaction as the change.
  function write(tenantId, actorId, key, operation, input, change) {
    const receipt = key ? sha256Json([actorId, key]) : null;
    const fingerprint = sha256Json([operation, input]);
    db.exec('BEGIN IMMEDIATE');
    try {
      const cached =
        receipt && adapter.getIdempotent({ tenantId, idempotencyKey: receipt });
      if (cached) {
        if (cached.fingerprint !== fingerprint)
          throw makeHttpError(409, 'KEY_REUSED', 'Request changed');
        db.exec('COMMIT');
        return { ...cached.result, idempotentReplay: true };
      }
      const result = change();
      adapter.repo.recordUsage({ tenantId, actorId, action: operation });
      if (receipt)
        adapter.saveIdempotent({
          tenantId,
          idempotencyKey: receipt,
          response: { fingerprint, result },
        });
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return {
    contract: F42_CONTRACT,
    eventType: F42_EVENT_TYPE,
    create(tenantId, actorId, input = {}, key) {
      return write(tenantId, actorId, key, 'create', input, () =>
        flat(
          adapter.create({
            tenantId,
            actorId,
            title: input.title,
            status: input.status ?? 'active',
            payload: input.payload ?? {},
          }),
        ),
      );
    },
    get(tenantId, id) {
      const record = adapter.getById({ tenantId, id });
      return record ? flat({ record }) : null;
    },
    list(tenantId, { status, limit = 50, offset = 0 } = {}) {
      pageBounds(limit, offset);
      const page = adapter.list({ tenantId, status, limit, offset });
      return { ...page, items: page.items.map((record) => flat({ record })) };
    },
    update(tenantId, actorId, id, input, { expectedVersion, key } = {}) {
      return write(
        tenantId,
        actorId,
        key,
        'update',
        { id, input, expectedVersion },
        () =>
          flat(
            adapter.update({
              tenantId,
              actorId,
              id,
              expectedVersion,
              title: input.title,
              status: input.status,
              payload: input.payload,
            }),
          ),
      );
    },
    remove(tenantId, id, actorId, { expectedVersion, key } = {}) {
      return write(
        tenantId,
        actorId,
        key,
        'delete',
        { id, expectedVersion },
        () => {
          adapter.delete({ tenantId, id, actorId, expectedVersion });
          adapter.deleteSamplesByCell({ tenantId, cellId: id });
          return { id, deleted: true };
        },
      );
    },
    ingestSample(tenantId, actorId, input, key) {
      return write(tenantId, actorId, key, 'sample', input, () => {
        const {
          cellId,
          h3Index,
          nicScore,
          nacpScore,
          aisJumpKm,
          sampleCount = 1,
        } = input;
        if (
          typeof cellId !== 'string' ||
          typeof h3Index !== 'string' ||
          !/^[0-9a-f]{15}$/.test(h3Index) ||
          !isValidCell(h3Index)
        )
          invalid('INVALID_CELL');
        if (
          ![nicScore, nacpScore].every(
            (n) => Number.isInteger(n) && n >= 0 && n <= 11,
          ) ||
          !Number.isFinite(aisJumpKm) ||
          aisJumpKm < 0 ||
          !Number.isSafeInteger(sampleCount) ||
          sampleCount < 1
        )
          invalid('INVALID_SAMPLE');
        const stamp = now();
        const ms =
          input.sampledAt === undefined
            ? stamp
            : typeof input.sampledAt === 'string'
              ? Date.parse(input.sampledAt)
              : NaN;
        if (!Number.isFinite(ms) || ms > stamp || ms <= stamp - FRESH_MS)
          invalid('SAMPLE_TIME');
        const cell = adapter.getById({ tenantId, id: cellId });
        if (!cell) throw makeHttpError(404, 'NOT_FOUND', 'Unknown cell');
        if (cell.status !== 'active')
          throw makeHttpError(409, 'PAUSED', 'Paused');
        const sample = adapter.insertSample({
          tenantId,
          cellId,
          h3Index,
          nicScore,
          nacpScore,
          aisJumpKm,
          sampleCount,
          severity: computeSeverity(input),
          sampledAt: new Date(ms).toISOString(),
          feederHash: sha256Json([tenantId, actorId]),
        });
        return {
          ...sample,
          auditChecksum: sample.checksum,
          cloudEvent: buildCloudEventEnvelope({
            tenantId,
            subject: cellId + ':sample',
            data: {
              sampleId: sample.id,
              checksum: sample.checksum,
              severity: sample.severity,
            },
          }),
        };
      });
    },
    listSamples(tenantId, cellId, limit = 50) {
      pageBounds(limit, 0);
      return adapter.listSamples({ tenantId, cellId, limit });
    },
    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F42',
        tenantId,
        totalSamples: adapter.countSamples({ tenantId }),
        usage: adapter.repo.getUsageSummary({ tenantId }),
        timestamp: new Date(now()).toISOString(),
      };
    },
    heatmap(tenantId) {
      const stamp = now(),
        groups = new Map();
      for (const row of adapter.recent(
        tenantId,
        new Date(stamp - FRESH_MS).toISOString(),
        new Date(stamp).toISOString(),
      )) {
        const group = groups.get(row.h3_index) ?? [];
        group.push(row);
        groups.set(row.h3_index, group);
      }
      const features = [];
      for (const [index, rows] of groups) {
        const signals = rows.filter((r) =>
          ['critical', 'high'].includes(r.severity),
        );
        if (signals.length < 2 || signals.length * 2 <= rows.length) continue;
        const severity =
          signals.filter((r) => r.severity === 'critical').length >
          rows.length / 2
            ? 'critical'
            : 'high';
        const [lat, lon] = cellToLatLng(index);
        features.push({
          type: 'Feature',
          id: index,
          geometry: {
            type: 'Polygon',
            coordinates: [cellToBoundary(index, true)],
          },
          properties: {
            severity,
            lat,
            lon,
            feeders: rows.length,
            agreeing: signals.length,
            uncertainty: 1 - signals.length / rows.length,
            observedAt: signals[0].sampled_at,
            expiresAt: new Date(
              Date.parse(rows.at(-1).sampled_at) + FRESH_MS,
            ).toISOString(),
          },
        });
      }
      return { type: 'FeatureCollection', features };
    },
  };
}
