import crypto from 'node:crypto';
import { createSqliteRepository } from '../../core/db/sqliteClient.js';

export const F29_TABLE = 'gods_eye_audio_media_sessions_f29';
export const F29_CONTRACT = 'contracts.audio.tts.http.v1';
export const F29_EVENT_TYPE =
  'com.aether.r32.r02_multilingual_tts_r10_voice_command_mode.v1';
export const SUPPORTED_LOCALES = Object.freeze([
  'en-US',
  'es-ES',
  'fr-FR',
  'de-DE',
  'ja-JP',
  'hi-IN',
  'ar-SA',
]);

function hydrateChunk(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    sessionId: row.session_id,
    seq: Number(row.seq),
    locale: row.locale,
    voiceId: row.voice_id,
    codec: row.codec,
    sampleRateHz: Number(row.sample_rate_hz),
    pcmBase64: row.pcm_base64,
    durationMs: Number(row.duration_ms),
    checksum: row.checksum,
    createdAt: row.created_at,
  };
}

function hydrateCommand(row) {
  if (!row) return null;
  let executedAction = {};
  try {
    executedAction = JSON.parse(row.executed_action_json || '{}');
  } catch {
    executedAction = {};
  }
  return {
    id: row.id,
    tenantId: row.tenant_id,
    sessionId: row.session_id,
    transcript: row.transcript,
    locale: row.locale,
    intent: row.intent,
    confidence: Number(row.confidence),
    vadSpeechMs: Number(row.vad_speech_ms),
    executedAction,
    createdAt: row.created_at,
  };
}

/**
 * Layer 1 SQLite persistence adapter for R32-F29
 * (R02 Multilingual TTS & R10 Voice Command Mode).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF29Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F29_TABLE,
    featureId: 'R32-F29',
    eventType: F29_EVENT_TYPE,
  });

  const nextSeqStmt = db.prepare(
    `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq
     FROM gods_eye_f29_tts_chunks
     WHERE tenant_id = ? AND session_id = ?`,
  );

  const insertChunkStmt = db.prepare(
    `INSERT INTO gods_eye_f29_tts_chunks
      (id, tenant_id, session_id, seq, locale, voice_id, codec, sample_rate_hz, pcm_base64, duration_ms, checksum, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const getChunkStmt = db.prepare(
    `SELECT * FROM gods_eye_f29_tts_chunks
     WHERE tenant_id = ? AND session_id = ? AND seq = ?`,
  );

  const listChunksStmt = db.prepare(
    `SELECT * FROM gods_eye_f29_tts_chunks
     WHERE tenant_id = ? AND session_id = ?
     ORDER BY seq ASC`,
  );

  const deleteChunksBySessionStmt = db.prepare(
    `DELETE FROM gods_eye_f29_tts_chunks
     WHERE tenant_id = ? AND session_id = ?`,
  );

  const countChunksStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM gods_eye_f29_tts_chunks
     WHERE tenant_id = ?`,
  );

  const insertCommandStmt = db.prepare(
    `INSERT INTO gods_eye_f29_voice_commands
      (id, tenant_id, session_id, transcript, locale, intent, confidence, vad_speech_ms, executed_action_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const getCommandStmt = db.prepare(
    `SELECT * FROM gods_eye_f29_voice_commands
     WHERE tenant_id = ? AND id = ?`,
  );

  const listCommandsStmt = db.prepare(
    `SELECT * FROM gods_eye_f29_voice_commands
     WHERE tenant_id = ? AND session_id = ?
     ORDER BY created_at ASC, rowid ASC`,
  );

  const deleteCommandsBySessionStmt = db.prepare(
    `DELETE FROM gods_eye_f29_voice_commands
     WHERE tenant_id = ? AND session_id = ?`,
  );

  const countCommandsStmt = db.prepare(
    `SELECT COUNT(*) AS cnt FROM gods_eye_f29_voice_commands
     WHERE tenant_id = ?`,
  );

  return {
    repo,

    getNextChunkSeq(tenantId, sessionId) {
      const row = nextSeqStmt.get(tenantId, sessionId);
      return Number(row?.next_seq || 1);
    },

    insertTtsChunk({
      id = crypto.randomUUID(),
      tenantId,
      sessionId,
      seq,
      locale = 'en-US',
      voiceId = 'neural-default',
      codec = 'pcm16',
      sampleRateHz = 16000,
      pcmBase64,
      durationMs = 0,
      checksum,
      createdAt = new Date().toISOString(),
    }) {
      const resolvedSeq =
        seq !== undefined && seq !== null
          ? Number(seq)
          : this.getNextChunkSeq(tenantId, sessionId);
      insertChunkStmt.run(
        id,
        tenantId,
        sessionId,
        resolvedSeq,
        locale,
        voiceId,
        codec,
        Number(sampleRateHz),
        pcmBase64,
        Number(durationMs),
        checksum,
        createdAt,
      );
      return hydrateChunk(getChunkStmt.get(tenantId, sessionId, resolvedSeq));
    },

    listTtsChunks(tenantId, sessionId) {
      return listChunksStmt.all(tenantId, sessionId).map(hydrateChunk);
    },

    deleteTtsChunksBySession(tenantId, sessionId) {
      const res = deleteChunksBySessionStmt.run(tenantId, sessionId);
      return Number(res.changes || 0);
    },

    countTtsChunks(tenantId) {
      const row = countChunksStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },

    insertVoiceCommand({
      id = crypto.randomUUID(),
      tenantId,
      sessionId,
      transcript,
      locale = 'en-US',
      intent,
      confidence = 0,
      vadSpeechMs = 0,
      executedAction = {},
      createdAt = new Date().toISOString(),
    }) {
      insertCommandStmt.run(
        id,
        tenantId,
        sessionId,
        transcript,
        locale,
        intent,
        Number(confidence),
        Number(vadSpeechMs),
        JSON.stringify(executedAction),
        createdAt,
      );
      return hydrateCommand(getCommandStmt.get(tenantId, id));
    },

    listVoiceCommands(tenantId, sessionId) {
      return listCommandsStmt.all(tenantId, sessionId).map(hydrateCommand);
    },

    deleteVoiceCommandsBySession(tenantId, sessionId) {
      const res = deleteCommandsBySessionStmt.run(tenantId, sessionId);
      return Number(res.changes || 0);
    },

    countVoiceCommands(tenantId) {
      const row = countCommandsStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },

    deleteSessionArtifacts(tenantId, sessionId) {
      const deletedChunks = this.deleteTtsChunksBySession(tenantId, sessionId);
      const deletedCommands = this.deleteVoiceCommandsBySession(
        tenantId,
        sessionId,
      );
      return { deletedChunks, deletedCommands };
    },
  };
}
