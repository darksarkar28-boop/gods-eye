import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F72_TABLE = 'gods_eye_voice_ops_f72';
export const F72_COMMANDS_TABLE = 'gods_eye_f72_voice_commands';
export const F72_CONTRACT = 'internal.core.v1';
export const F72_EVENT_TYPE =
  'com.aether.r32.voice_commanded_hands_free_ops_globe.v1';

/**
 * SQLite persistence adapter for R32-F72 (Voice-Commanded Hands-Free Ops Globe).
 */
export function createF72Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F72_TABLE,
    featureId: 'R32-F72',
    eventType: F72_EVENT_TYPE,
  });

  const insertCommandStmt = db.prepare(`
    INSERT INTO ${F72_COMMANDS_TABLE} (
      id,
      tenant_id,
      session_id,
      transcript,
      intent,
      camera_target,
      activation_mode,
      confidence,
      camera_latency_ms,
      checksum,
      executed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listCommandsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      session_id,
      transcript,
      intent,
      camera_target,
      activation_mode,
      confidence,
      camera_latency_ms,
      checksum,
      executed_at
    FROM ${F72_COMMANDS_TABLE}
    WHERE tenant_id = ? AND session_id = ?
    ORDER BY executed_at DESC
    LIMIT ?
  `);

  const deleteCommandsStmt = db.prepare(`
    DELETE FROM ${F72_COMMANDS_TABLE}
    WHERE tenant_id = ? AND session_id = ?
  `);

  const countCommandsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F72_COMMANDS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F72_TABLE,
    commandsTable: F72_COMMANDS_TABLE,
    contract: F72_CONTRACT,
    eventType: F72_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteCommandsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertCommand({
      tenantId,
      sessionId,
      transcript,
      intent,
      cameraTarget,
      activationMode,
      confidence,
      cameraLatencyMs,
      executedAt,
    }) {
      const id = `f72_cmd_${crypto.randomUUID().slice(0, 12)}`;
      const safeTenantId = String(tenantId || 'default-tenant');
      const safeSessionId = String(sessionId || 'default-session');
      const safeTranscript = String(transcript || '').trim();
      const safeIntent = String(intent || 'query_globe');
      const safeCameraTarget = String(cameraTarget || 'red-sea');
      const safeActivationMode = String(activationMode || 'local_wake_word');
      const safeConfidence = Number.isFinite(Number(confidence))
        ? Number(confidence)
        : 0;
      const safeCameraLatencyMs = Number.isFinite(Number(cameraLatencyMs))
        ? Number(cameraLatencyMs)
        : 0;
      const ts = executedAt ? String(executedAt) : new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId: safeTenantId,
        sessionId: safeSessionId,
        transcript: safeTranscript,
        intent: safeIntent,
        cameraTarget: safeCameraTarget,
        activationMode: safeActivationMode,
        confidence: safeConfidence,
        cameraLatencyMs: safeCameraLatencyMs,
        executedAt: ts,
      });
      insertCommandStmt.run(
        id,
        safeTenantId,
        safeSessionId,
        safeTranscript,
        safeIntent,
        safeCameraTarget,
        safeActivationMode,
        safeConfidence,
        safeCameraLatencyMs,
        checksum,
        ts,
      );
      return {
        id,
        tenantId: safeTenantId,
        sessionId: safeSessionId,
        transcript: safeTranscript,
        intent: safeIntent,
        cameraTarget: safeCameraTarget,
        activationMode: safeActivationMode,
        confidence: safeConfidence,
        cameraLatencyMs: safeCameraLatencyMs,
        checksum,
        executedAt: ts,
      };
    },
    listCommands(tenantId, sessionId, limit = 50) {
      const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
      return listCommandsStmt
        .all(tenantId, sessionId, safeLimit)
        .map((row) => ({
          id: row.id,
          tenantId: row.tenant_id,
          sessionId: row.session_id,
          transcript: row.transcript,
          intent: row.intent,
          cameraTarget: row.camera_target,
          activationMode: row.activation_mode,
          confidence: row.confidence,
          cameraLatencyMs: row.camera_latency_ms,
          checksum: row.checksum,
          executedAt: row.executed_at,
        }));
    },
    countCommands(tenantId) {
      const row = countCommandsStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },
    recordUsageLedger({
      tenantId,
      actorId,
      action,
      units = 1,
      latencyMs = 0,
      fallbackUsed = false,
    }) {
      repo.recordUsage({
        tenantId,
        actorId,
        action,
        units,
        latencyMs,
        fallbackUsed,
      });
    },
  };
}
