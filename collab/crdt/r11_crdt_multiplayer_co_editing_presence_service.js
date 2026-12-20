import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';
import {
  F22_CONTRACT,
  F22_CONTRACT_SCHEMA,
  F22_EVENT_TYPE,
  F22_FEATURE_ID,
  F22_SLA_TARGET_MS,
  createF22Adapter,
} from './r11_crdt_multiplayer_co_editing_presence_adapter.js';

const SNAPSHOT_TABLE = 'gods_eye_collab_crdt_snapshots_f22';
const DELTAS_TABLE = 'gods_eye_f22_crdt_deltas';
const PRESENCE_TABLE = 'gods_eye_f22_presence_states';

/**
 * Create the Layer 2 service for R32-F22 (R11 CRDT Multiplayer Co-Editing & Presence).
 * Zero in-memory primary storage — all snapshots, deltas, and presence states live in SQLite.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF22Service(db) {
  if (!db) {
    throw new Error(
      'SQLite database instance (db) is required for createF22Service',
    );
  }

  const adapter = createF22Adapter();
  const repo = createSqliteRepository({
    db,
    tableName: SNAPSHOT_TABLE,
    featureId: F22_FEATURE_ID,
    eventType: F22_EVENT_TYPE,
  });

  const insertDeltaStmt = db.prepare(`
    INSERT INTO ${DELTAS_TABLE}
      (id, tenant_id, doc_id, client_id, clock, delta_json, checksum, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const maxClockStmt = db.prepare(`
    SELECT COALESCE(MAX(clock), 0) AS max_clock
    FROM ${DELTAS_TABLE}
    WHERE tenant_id = ? AND doc_id = ? AND client_id = ?
  `);

  const listDocDeltasStmt = db.prepare(`
    SELECT id, tenant_id, doc_id, client_id, clock, delta_json, checksum, created_at
    FROM ${DELTAS_TABLE}
    WHERE tenant_id = ? AND doc_id = ?
    ORDER BY clock ASC, client_id ASC, created_at ASC
  `);

  const upsertPresenceStmt = db.prepare(`
    INSERT INTO ${PRESENCE_TABLE}
      (tenant_id, doc_id, client_id, actor_id, cursor_json, status, last_seen_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, doc_id, client_id) DO UPDATE SET
      actor_id = excluded.actor_id,
      cursor_json = excluded.cursor_json,
      status = excluded.status,
      last_seen_ms = excluded.last_seen_ms
  `);

  const listPresenceStmt = db.prepare(`
    SELECT tenant_id, doc_id, client_id, actor_id, cursor_json, status, last_seen_ms
    FROM ${PRESENCE_TABLE}
    WHERE tenant_id = ? AND doc_id = ?
    ORDER BY last_seen_ms DESC
  `);

  const tenantTelemetryDeltasStmt = db.prepare(`
    SELECT COUNT(*) AS delta_count,
           COUNT(DISTINCT doc_id) AS doc_count,
           COUNT(DISTINCT client_id) AS client_count,
           COALESCE(MAX(clock), 0) AS max_clock
    FROM ${DELTAS_TABLE}
    WHERE tenant_id = ?
  `);

  const tenantTelemetryPresenceStmt = db.prepare(`
    SELECT COUNT(*) AS presence_count,
           SUM(CASE WHEN status = 'online' THEN 1 ELSE 0 END) AS online_count
    FROM ${PRESENCE_TABLE}
    WHERE tenant_id = ?
  `);

  const tenantTelemetrySnapshotsStmt = db.prepare(`
    SELECT COUNT(*) AS snapshot_count
    FROM ${SNAPSHOT_TABLE}
    WHERE tenant_id = ?
  `);

  const tenantLatencySamplesStmt = db.prepare(`
    SELECT latency_ms, fallback_used
    FROM usage_ledger
    WHERE tenant_id = ? AND feature_id = ?
    ORDER BY created_at DESC
    LIMIT 200
  `);

  const hydrateDelta = (row) => ({
    id: row.id,
    tenantId: row.tenant_id,
    docId: row.doc_id,
    clientId: row.client_id,
    clock: Number(row.clock),
    operations: JSON.parse(row.delta_json),
    checksum: row.checksum,
    createdAt: row.created_at,
  });

  const hydratePresence = (row) => ({
    tenantId: row.tenant_id,
    docId: row.doc_id,
    clientId: row.client_id,
    actorId: row.actor_id,
    cursor: JSON.parse(row.cursor_json || '{}'),
    status: row.status,
    lastSeenMs: Number(row.last_seen_ms),
  });

  return {
    contract: F22_CONTRACT,
    contractSchema: F22_CONTRACT_SCHEMA,
    eventType: F22_EVENT_TYPE,

    create({
      tenantId,
      actorId,
      title,
      status = 'active',
      idempotencyKey,
      payload = {},
    }) {
      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          return { ...cached, idempotentReplay: true };
        }
      }
      const start = performance.now();
      const { record, audit } = repo.create({
        tenantId,
        actorId,
        title,
        status,
        payload,
      });
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'snapshot.create',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      const response = {
        record,
        audit,
        event: adapter.buildCloudEvent({
          subject: `${record.id}:created`,
          tenantId,
          data: { id: record.id, title: record.title, status: record.status },
        }),
        latencyMs,
        slaCompliant: latencyMs < F22_SLA_TARGET_MS,
      };
      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }
      return response;
    },

    getById(tenantId, id) {
      return repo.getById({ tenantId, id });
    },

    list(tenantId, opts = {}) {
      return repo.list({
        tenantId,
        status: opts.status ?? null,
        limit: opts.limit,
        offset: opts.offset,
      });
    },

    update({ tenantId, actorId, id, expectedVersion, title, status, payload }) {
      const start = performance.now();
      const { record, audit } = repo.update({
        tenantId,
        actorId,
        id,
        expectedVersion,
        title,
        status,
        payload,
      });
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'snapshot.update',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return {
        record,
        audit,
        event: adapter.buildCloudEvent({
          subject: `${record.id}:updated`,
          tenantId,
          data: {
            id: record.id,
            version: record.version,
            status: record.status,
          },
        }),
        latencyMs,
        slaCompliant: latencyMs < F22_SLA_TARGET_MS,
      };
    },

    remove(tenantId, id, actorId) {
      return repo.delete({ tenantId, id, actorId });
    },

    applyDelta({
      tenantId,
      actorId = 'system',
      docId,
      clientId,
      clock,
      operations,
      simulateFailure = false,
    }) {
      adapter.validateDeltaInput({
        tenantId,
        docId,
        clientId,
        clock,
        operations,
      });

      const start = performance.now();
      const execution = adapter.breaker.execute(
        () => {
          if (simulateFailure) {
            throw new Error('Simulated CRDT propagation failure');
          }
          const nextClock =
            clock !== undefined
              ? Number(clock)
              : Number(
                  maxClockStmt.get(tenantId, docId, clientId)?.max_clock || 0,
                ) + 1;
          const id = crypto.randomUUID();
          const createdAt = new Date().toISOString();
          const checksum = sha256Json({
            tenantId,
            docId,
            clientId,
            clock: nextClock,
            operations,
          });
          insertDeltaStmt.run(
            id,
            tenantId,
            docId,
            clientId,
            nextClock,
            JSON.stringify(operations),
            checksum,
            createdAt,
          );
          return {
            id,
            tenantId,
            docId,
            clientId,
            clock: nextClock,
            operations,
            checksum,
            createdAt,
          };
        },
        ({ reason, protocol, circuitState }) => ({
          degraded: true,
          protocol,
          reason,
          circuitState,
          docId,
          clientId,
          operationsCount: operations.length,
          queuedAt: new Date().toISOString(),
        }),
      );

      const latencyMs = Number((performance.now() - start).toFixed(3));
      const slaCompliant = latencyMs < F22_SLA_TARGET_MS;

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'crdt.applyDelta',
        units: operations.length,
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      const event = adapter.buildCloudEvent({
        subject: `${docId}:delta:${execution.fallbackUsed ? 'fallback' : 'applied'}`,
        tenantId,
        data: execution.fallbackUsed
          ? {
              docId,
              clientId,
              fallbackUsed: true,
              protocol: 'SES-2',
              circuitState: execution.circuitState,
              reason: execution.error || 'circuit_open',
            }
          : {
              id: execution.result.id,
              docId,
              clientId,
              clock: execution.result.clock,
              checksum: execution.result.checksum,
              operationsCount: operations.length,
            },
      });

      return {
        applied: execution.ok,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
        delta: execution.ok ? execution.result : null,
        fallback: execution.fallbackUsed ? execution.result : null,
        checksum: execution.ok ? execution.result.checksum : null,
        latencyMs,
        slaTargetMs: F22_SLA_TARGET_MS,
        slaCompliant,
        event,
      };
    },

    syncStateVector({ tenantId, docId, stateVector = {} }) {
      if (!tenantId || typeof tenantId !== 'string') {
        const err = new Error('tenantId is required');
        err.statusCode = 400;
        err.code = 'INVALID_TENANT';
        throw err;
      }
      if (!docId || typeof docId !== 'string') {
        const err = new Error('docId is required');
        err.statusCode = 400;
        err.code = 'INVALID_DOC_ID';
        throw err;
      }

      const start = performance.now();
      const rows = listDocDeltasStmt.all(tenantId, docId);
      const allDeltas = rows.map(hydrateDelta);

      const updatedStateVector = { ...stateVector };
      const missingDeltas = [];

      for (const delta of allDeltas) {
        const knownClock = Number(stateVector[delta.clientId] || 0);
        if (delta.clock > knownClock) {
          missingDeltas.push(delta);
        }
        const currentMax = Number(updatedStateVector[delta.clientId] || 0);
        if (delta.clock > currentMax) {
          updatedStateVector[delta.clientId] = delta.clock;
        }
      }

      const state = adapter.mergeDeltas(allDeltas);
      const stateChecksum = adapter.computeChecksum(state);
      const latencyMs = Number((performance.now() - start).toFixed(3));

      return {
        docId,
        state,
        stateChecksum,
        missingDeltas,
        missingCount: missingDeltas.length,
        totalDeltas: allDeltas.length,
        stateVector: updatedStateVector,
        latencyMs,
        slaTargetMs: F22_SLA_TARGET_MS,
        slaCompliant: latencyMs < F22_SLA_TARGET_MS,
      };
    },

    updatePresence({
      tenantId,
      actorId,
      docId,
      clientId,
      cursor = {},
      status = 'online',
    }) {
      if (!tenantId || !docId || !clientId || !actorId) {
        const err = new Error(
          'tenantId, actorId, docId, and clientId are required',
        );
        err.statusCode = 400;
        err.code = 'INVALID_PRESENCE';
        throw err;
      }
      const lastSeenMs = Date.now();
      upsertPresenceStmt.run(
        tenantId,
        docId,
        clientId,
        actorId,
        JSON.stringify(cursor),
        status,
        lastSeenMs,
      );
      return {
        tenantId,
        docId,
        clientId,
        actorId,
        cursor,
        status,
        lastSeenMs,
      };
    },

    listPresence(tenantId, docId) {
      const rows = listPresenceStmt.all(tenantId, docId);
      return rows.map(hydratePresence);
    },

    getTelemetry(tenantId) {
      const deltaStats = tenantTelemetryDeltasStmt.get(tenantId);
      const presenceStats = tenantTelemetryPresenceStmt.get(tenantId);
      const snapshotStats = tenantTelemetrySnapshotsStmt.get(tenantId);
      const usageSummary = repo.getUsageSummary({ tenantId });
      const latencyRows = tenantLatencySamplesStmt.all(
        tenantId,
        F22_FEATURE_ID,
      );
      const latencySamples = latencyRows.map((row) =>
        Number(row.latency_ms || 0),
      );
      const p95LatencyMs = adapter.computePercentile(latencySamples, 95);

      return {
        featureId: F22_FEATURE_ID,
        contract: F22_CONTRACT,
        contractSchema: F22_CONTRACT_SCHEMA,
        eventType: F22_EVENT_TYPE,
        tenantId,
        snapshots: Number(snapshotStats?.snapshot_count || 0),
        deltas: Number(deltaStats?.delta_count || 0),
        documents: Number(deltaStats?.doc_count || 0),
        activeClients: Number(deltaStats?.client_count || 0),
        maxClock: Number(deltaStats?.max_clock || 0),
        presenceEntries: Number(presenceStats?.presence_count || 0),
        onlinePresence: Number(presenceStats?.online_count || 0),
        p95LatencyMs,
        slaTargetMs: F22_SLA_TARGET_MS,
        slaCompliant: p95LatencyMs < F22_SLA_TARGET_MS,
        usage: usageSummary,
        circuitBreaker: adapter.breaker.getMetrics(),
      };
    },
  };
}
