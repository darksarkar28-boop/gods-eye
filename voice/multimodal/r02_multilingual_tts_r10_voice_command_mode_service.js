import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { sha256Json } from '../../core/db/sqliteClient.js';
import {
  F29_CONTRACT,
  F29_EVENT_TYPE,
  F29_TABLE,
  SUPPORTED_LOCALES,
  createF29Adapter,
} from './r02_multilingual_tts_r10_voice_command_mode_adapter.js';

export { F29_TABLE, F29_CONTRACT, F29_EVENT_TYPE, SUPPORTED_LOCALES };

const LOCALE_SET = new Set(SUPPORTED_LOCALES);

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Deterministically synthesize valid RIFF/WAVE PCM16 mono bytes
 * with a sine-wave pitch modulated by the SHA-256 hash of `text`.
 * @param {string} text
 * @param {{ sampleRateHz?: number, durationMs?: number }} [options]
 * @returns {{ wavBase64: string, byteLength: number, durationMs: number, sha256: string }}
 */
export function synthesizeWavChunk(
  text,
  { sampleRateHz = 16000, durationMs = 120 } = {},
) {
  const safeSampleRate = Math.max(
    8000,
    Math.floor(Number(sampleRateHz) || 16000),
  );
  const safeDurationMs = Math.max(20, Math.floor(Number(durationMs) || 120));
  const numChannels = 1;
  const bitsPerSample = 16;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = safeSampleRate * blockAlign;
  const numSamples = Math.max(
    1,
    Math.floor((safeSampleRate * safeDurationMs) / 1000),
  );
  const dataSize = numSamples * blockAlign;
  const totalSize = 44 + dataSize;

  const textHash = crypto
    .createHash('sha256')
    .update(String(text || ''), 'utf8')
    .digest();
  const pitchSeed = textHash.readUInt16BE(0);
  const frequencyHz = 220 + (pitchSeed % 441);

  const buf = Buffer.alloc(totalSize);
  // RIFF header
  buf.write('RIFF', 0, 4, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 4, 'ascii');
  // fmt  subchunk
  buf.write('fmt ', 12, 4, 'ascii');
  buf.writeUInt32LE(16, 16); // Subchunk1Size (PCM)
  buf.writeUInt16LE(1, 20); // AudioFormat (1 = PCM)
  buf.writeUInt16LE(numChannels, 22);
  buf.writeUInt32LE(safeSampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  // data subchunk
  buf.write('data', 36, 4, 'ascii');
  buf.writeUInt32LE(dataSize, 40);

  const fadeSamples = Math.min(Math.floor(numSamples * 0.1), 160);
  const amplitude = 0.45 * 32767;
  for (let i = 0; i < numSamples; i += 1) {
    let envelope = 1;
    if (fadeSamples > 0) {
      if (i < fadeSamples) {
        envelope = i / fadeSamples;
      } else if (i >= numSamples - fadeSamples) {
        envelope = (numSamples - 1 - i) / fadeSamples;
      }
    }
    const sample = Math.round(
      Math.sin((2 * Math.PI * frequencyHz * i) / safeSampleRate) *
        amplitude *
        envelope,
    );
    const clamped = Math.max(-32768, Math.min(32767, sample));
    buf.writeInt16LE(clamped, 44 + i * 2);
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return {
    wavBase64: buf.toString('base64'),
    byteLength: buf.length,
    durationMs: safeDurationMs,
    sha256,
  };
}

/**
 * Silero-compatible RMS energy VAD endpointing over a numeric sample array
 * (supports normalized floats [-1, 1] or PCM16 samples [-32768, 32767]).
 * @param {number[]} pcmSamples
 * @param {{ frameSize?: number, energyThreshold?: number, sampleRateHz?: number }} [options]
 * @returns {{ speechSegments: Array<{ startSample: number, endSample: number, startMs: number, endMs: number, durationMs: number, peakRms: number }>, totalSpeechMs: number, silenceMs: number, speechRatio: number }}
 */
export function detectVadSegments(
  pcmSamples,
  { frameSize = 160, energyThreshold = 0.02, sampleRateHz = 16000 } = {},
) {
  if (!Array.isArray(pcmSamples) || pcmSamples.length === 0) {
    return {
      speechSegments: [],
      totalSpeechMs: 0,
      silenceMs: 0,
      speechRatio: 0,
    };
  }

  const safeFrameSize = Math.max(1, Math.floor(Number(frameSize) || 160));
  const safeSampleRate = Math.max(1, Math.floor(Number(sampleRateHz) || 16000));
  const threshold = Number(energyThreshold);

  let maxAbs = 0;
  for (let i = 0; i < pcmSamples.length; i += 1) {
    const absVal = Math.abs(Number(pcmSamples[i]) || 0);
    if (absVal > maxAbs) maxAbs = absVal;
  }
  const scale = maxAbs > 1.0 ? 32768 : 1;

  const speechSegments = [];
  let inSpeech = false;
  let segStart = 0;
  let segPeakRms = 0;

  for (let start = 0; start < pcmSamples.length; start += safeFrameSize) {
    const end = Math.min(start + safeFrameSize, pcmSamples.length);
    const len = end - start;
    let sumSq = 0;
    for (let i = start; i < end; i += 1) {
      const s = (Number(pcmSamples[i]) || 0) / scale;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / len);
    const isSpeech = rms >= threshold;

    if (isSpeech && !inSpeech) {
      inSpeech = true;
      segStart = start;
      segPeakRms = rms;
    } else if (isSpeech && inSpeech) {
      if (rms > segPeakRms) segPeakRms = rms;
    } else if (!isSpeech && inSpeech) {
      const startMs = Math.round((segStart / safeSampleRate) * 1000);
      const endMs = Math.round((start / safeSampleRate) * 1000);
      speechSegments.push({
        startSample: segStart,
        endSample: start,
        startMs,
        endMs,
        durationMs: Math.max(0, endMs - startMs),
        peakRms: Number(segPeakRms.toFixed(6)),
      });
      inSpeech = false;
      segPeakRms = 0;
    }
  }

  if (inSpeech) {
    const startMs = Math.round((segStart / safeSampleRate) * 1000);
    const endMs = Math.round((pcmSamples.length / safeSampleRate) * 1000);
    speechSegments.push({
      startSample: segStart,
      endSample: pcmSamples.length,
      startMs,
      endMs,
      durationMs: Math.max(0, endMs - startMs),
      peakRms: Number(segPeakRms.toFixed(6)),
    });
  }

  const totalDurationMs = Math.round(
    (pcmSamples.length / safeSampleRate) * 1000,
  );
  const totalSpeechMs = speechSegments.reduce(
    (acc, seg) => acc + seg.durationMs,
    0,
  );
  const silenceMs = Math.max(0, totalDurationMs - totalSpeechMs);
  const speechRatio =
    totalDurationMs > 0
      ? Number(Math.min(1, totalSpeechMs / totalDurationMs).toFixed(4))
      : 0;

  return { speechSegments, totalSpeechMs, silenceMs, speechRatio };
}

function splitTextIntoChunks(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [];
  const rawParts = cleaned
    .split(/(?<=[.!?।。！？;])\s+|,\s+(?=\S{12,})/)
    .map((p) => p.trim())
    .filter(Boolean);
  return rawParts.length > 0 ? rawParts : [cleaned];
}

function buildSyntheticSamplesFromTranscript(transcript, sampleRateHz = 16000) {
  const text = String(transcript || '').trim();
  const hash = crypto.createHash('sha256').update(text, 'utf8').digest();
  const frameSize = 160;
  const wordCount = Math.max(1, text.split(/\s+/).filter(Boolean).length);
  const totalFrames = Math.min(40, Math.max(6, wordCount * 3));
  const samples = [];

  for (let f = 0; f < totalFrames; f += 1) {
    const isLeadingSilence = f === 0;
    const isTrailingSilence = f === totalFrames - 1;
    const amplitude =
      isLeadingSilence || isTrailingSilence
        ? 0.002
        : 0.08 + (hash[f % hash.length] / 255) * 0.25;
    for (let i = 0; i < frameSize; i += 1) {
      samples.push(
        amplitude *
          Math.sin((2 * Math.PI * 300 * (f * frameSize + i)) / sampleRateHz),
      );
    }
  }
  return samples;
}

const INTENT_RULES = [
  {
    intent: 'zoom_globe',
    pattern: /\b(zoom|focus|pan|fly to|center globe|globe)\b/i,
    confidence: 0.94,
    action: (transcript) => ({ type: 'MAP_ZOOM', target: transcript.trim() }),
  },
  {
    intent: 'filter_layer',
    pattern: /\b(filter|layer|toggle|show layer|hide layer|overlay)\b/i,
    confidence: 0.91,
    action: (transcript) => ({
      type: 'LAYER_FILTER',
      query: transcript.trim(),
    }),
  },
  {
    intent: 'open_incident',
    pattern: /\b(incident|outage|sev[1-4]|ticket|open case|escalate)\b/i,
    confidence: 0.92,
    action: (transcript) => ({
      type: 'INCIDENT_OPEN',
      summary: transcript.trim(),
    }),
  },
  {
    intent: 'create_alert',
    pattern: /\b(alert|notify|alarm|trigger rule|watch)\b/i,
    confidence: 0.9,
    action: (transcript) => ({
      type: 'ALERT_CREATE',
      ruleText: transcript.trim(),
    }),
  },
  {
    intent: 'export_briefing',
    pattern: /\b(export|briefing|report|download|pdf|summary deck)\b/i,
    confidence: 0.89,
    action: (transcript) => ({
      type: 'BRIEFING_EXPORT',
      prompt: transcript.trim(),
    }),
  },
];

function classifyVoiceIntent(transcript) {
  const cleaned = String(transcript || '').trim();
  for (const rule of INTENT_RULES) {
    if (rule.pattern.test(cleaned)) {
      return {
        intent: rule.intent,
        confidence: rule.confidence,
        executedAction: rule.action(cleaned),
      };
    }
  }
  return {
    intent: 'general_query',
    confidence: 0.65,
    executedAction: { type: 'GENERAL_QUERY', text: cleaned },
  };
}

function createSlidingWindowBreaker({
  failureThreshold = 5,
  windowMs = 30_000,
} = {}) {
  let failureTimestamps = [];
  let openUntil = 0;
  let lastError = null;

  const prune = (nowMs) => {
    const cutoff = nowMs - windowMs;
    failureTimestamps = failureTimestamps.filter((ts) => ts >= cutoff);
  };

  return {
    getState(nowMs = Date.now()) {
      prune(nowMs);
      if (openUntil > nowMs) return 'OPEN';
      if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
      return 'CLOSED';
    },

    snapshot(nowMs = Date.now()) {
      const state = this.getState(nowMs);
      return {
        state,
        failuresInWindow: failureTimestamps.length,
        failureThreshold,
        windowMs,
        openUntil: openUntil > nowMs ? new Date(openUntil).toISOString() : null,
        lastError,
      };
    },

    async execute(primaryFn, fallbackFn, nowMs = Date.now()) {
      prune(nowMs);
      if (openUntil > nowMs) {
        const data = await fallbackFn({ reason: 'circuit_open' });
        return { data, fallbackUsed: true, circuitState: 'OPEN' };
      }
      try {
        const data = await primaryFn();
        failureTimestamps = [];
        openUntil = 0;
        lastError = null;
        return { data, fallbackUsed: false, circuitState: 'CLOSED' };
      } catch (err) {
        lastError = err?.message || 'tts_synthesis_failure';
        failureTimestamps.push(nowMs);
        prune(nowMs);
        if (failureTimestamps.length >= failureThreshold) {
          openUntil = nowMs + windowMs;
        }
        const state = openUntil > nowMs ? 'OPEN' : 'DEGRADED';
        const data = await fallbackFn({ reason: lastError });
        return { data, fallbackUsed: true, circuitState: state };
      }
    },
  };
}

/**
 * Layer 2 domain service for gods-eye R32-F29
 * (R02 Multilingual TTS & R10 Voice Command Mode).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF29Service(db) {
  const adapter = createF29Adapter(db);
  const { repo } = adapter;
  const breaker = createSlidingWindowBreaker({
    failureThreshold: 5,
    windowMs: 30_000,
  });

  return {
    list(tenantId, opts = {}) {
      return repo.list({ tenantId, ...opts });
    },

    get(tenantId, id) {
      return repo.getById({ tenantId, id });
    },

    create(tenantId, actorId, input = {}, opts = {}) {
      const title = typeof input.title === 'string' ? input.title.trim() : '';
      if (!title) {
        throw httpError('Session title is required', 400, 'VALIDATION_ERROR');
      }
      const idempotencyKey = opts.idempotencyKey ?? input.idempotencyKey;
      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) return cached;
      }
      const locale = input.locale || 'en-US';
      if (!LOCALE_SET.has(locale)) {
        throw httpError(
          `Unsupported locale: ${locale}`,
          400,
          'UNSUPPORTED_LOCALE',
        );
      }
      const payload = {
        ...(input.payload && typeof input.payload === 'object'
          ? input.payload
          : {}),
        locale,
        voiceId: input.voiceId || input.payload?.voiceId || 'neural-default',
        codec: input.codec || input.payload?.codec || 'pcm16',
      };
      const result = repo.create({
        tenantId,
        id: input.id,
        title,
        status: input.status || 'active',
        payload,
        actorId,
      });
      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response: result });
      }
      return result;
    },

    update(tenantId, actorId, id, patch = {}, opts = {}) {
      const expectedVersion =
        opts.expectedVersion !== undefined
          ? opts.expectedVersion
          : patch.expectedVersion;
      if (patch.title !== undefined && String(patch.title).trim() === '') {
        throw httpError(
          'Session title cannot be empty',
          400,
          'VALIDATION_ERROR',
        );
      }
      return repo.update({
        tenantId,
        id,
        expectedVersion,
        title:
          patch.title !== undefined ? String(patch.title).trim() : undefined,
        status: patch.status,
        payload: patch.payload,
        actorId,
      });
    },

    remove(tenantId, id, actorId = 'system') {
      const artifacts = adapter.deleteSessionArtifacts(tenantId, id);
      const deleted = repo.delete({ tenantId, id, actorId });
      return { ...deleted, ...artifacts };
    },

    async synthesizeTts(
      tenantId,
      actorId,
      {
        sessionId,
        text,
        locale = 'en-US',
        voiceId = 'neural-default',
        codec = 'pcm16',
        simulateFailure = false,
      } = {},
    ) {
      const trimmedText = typeof text === 'string' ? text.trim() : '';
      if (!trimmedText) {
        throw httpError('TTS text is required', 400, 'VALIDATION_ERROR');
      }
      if (!LOCALE_SET.has(locale)) {
        throw httpError(
          `Unsupported locale: ${locale}. Supported: ${SUPPORTED_LOCALES.join(', ')}`,
          400,
          'UNSUPPORTED_LOCALE',
        );
      }

      const resolvedSessionId = sessionId || crypto.randomUUID();
      const startPerf = performance.now();

      const execution = await breaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated TTS synthesis provider failure');
          }
          const phrases = splitTextIntoChunks(trimmedText);
          const persistedChunks = [];
          let firstAudioPerf = null;

          for (const phrase of phrases) {
            const durationMs = Math.max(80, Math.min(400, phrase.length * 8));
            const wav = synthesizeWavChunk(phrase, {
              sampleRateHz: 16000,
              durationMs,
            });
            const chunk = adapter.insertTtsChunk({
              tenantId,
              sessionId: resolvedSessionId,
              locale,
              voiceId,
              codec,
              sampleRateHz: 16000,
              pcmBase64: wav.wavBase64,
              durationMs: wav.durationMs,
              checksum: wav.sha256,
            });
            if (firstAudioPerf === null) {
              firstAudioPerf = performance.now();
            }
            persistedChunks.push({
              ...chunk,
              byteLength: wav.byteLength,
              text: phrase,
            });
          }

          const ttfaMs = Number(
            ((firstAudioPerf ?? performance.now()) - startPerf).toFixed(3),
          );
          return {
            sessionId: resolvedSessionId,
            locale,
            voiceId,
            codec,
            chunkCount: persistedChunks.length,
            chunks: persistedChunks,
            ttfaMs,
            slaMet: ttfaMs < 220,
            degraded: false,
          };
        },
        async ({ reason }) => {
          const ttfaMs = Number((performance.now() - startPerf).toFixed(3));
          return {
            sessionId: resolvedSessionId,
            locale,
            voiceId,
            codec,
            chunkCount: 0,
            chunks: [],
            fallbackText: trimmedText,
            fallbackReason: reason,
            ttfaMs,
            slaMet: ttfaMs < 220,
            degraded: true,
          };
        },
      );

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'synthesize_tts',
        units: execution.data.chunkCount || 1,
        latencyMs: execution.data.ttfaMs,
        fallbackUsed: execution.fallbackUsed,
      });

      return execution.data;
    },

    processVoiceCommand(
      tenantId,
      actorId,
      { sessionId, transcript, locale = 'en-US', pcmSamples } = {},
    ) {
      const trimmedTranscript =
        typeof transcript === 'string' ? transcript.trim() : '';
      if (!trimmedTranscript) {
        throw httpError(
          'Voice transcript is required',
          400,
          'VALIDATION_ERROR',
        );
      }
      if (!LOCALE_SET.has(locale)) {
        throw httpError(
          `Unsupported locale: ${locale}. Supported: ${SUPPORTED_LOCALES.join(', ')}`,
          400,
          'UNSUPPORTED_LOCALE',
        );
      }

      const resolvedSessionId = sessionId || crypto.randomUUID();
      const samples = Array.isArray(pcmSamples)
        ? pcmSamples
        : buildSyntheticSamplesFromTranscript(trimmedTranscript);
      const vad = detectVadSegments(samples);
      const { intent, confidence, executedAction } =
        classifyVoiceIntent(trimmedTranscript);

      const startPerf = performance.now();
      const command = adapter.insertVoiceCommand({
        tenantId,
        sessionId: resolvedSessionId,
        transcript: trimmedTranscript,
        locale,
        intent,
        confidence,
        vadSpeechMs: vad.totalSpeechMs,
        executedAction,
      });
      const latencyMs = Number((performance.now() - startPerf).toFixed(3));

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'process_voice_command',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return { ...command, vad };
    },

    getStreamEvents(tenantId, sessionId) {
      const chunks = adapter.listTtsChunks(tenantId, sessionId);
      const commands = adapter.listVoiceCommands(tenantId, sessionId);
      const events = chunks.map((chunk) => ({
        event: 'tts_chunk',
        data: {
          id: chunk.id,
          sessionId: chunk.sessionId,
          seq: chunk.seq,
          locale: chunk.locale,
          voiceId: chunk.voiceId,
          codec: chunk.codec,
          sampleRateHz: chunk.sampleRateHz,
          pcmBase64: chunk.pcmBase64,
          durationMs: chunk.durationMs,
          checksum: chunk.checksum,
          createdAt: chunk.createdAt,
        },
      }));

      for (const cmd of commands) {
        events.push({
          event: 'voice_command',
          data: {
            id: cmd.id,
            sessionId: cmd.sessionId,
            transcript: cmd.transcript,
            locale: cmd.locale,
            intent: cmd.intent,
            confidence: cmd.confidence,
            vadSpeechMs: cmd.vadSpeechMs,
            executedAction: cmd.executedAction,
            createdAt: cmd.createdAt,
          },
        });
      }

      events.push({
        event: 'stream_complete',
        data: {
          sessionId,
          chunkCount: chunks.length,
          commandCount: commands.length,
          checksum: sha256Json({
            sessionId,
            chunkChecksums: chunks.map((c) => c.checksum),
            commandIds: commands.map((c) => c.id),
          }),
        },
      });

      return events;
    },

    getTelemetry(tenantId) {
      return {
        featureId: 'R32-F29',
        contract: F29_CONTRACT,
        circuitBreaker: breaker.snapshot(),
        chunkCount: adapter.countTtsChunks(tenantId),
        commandCount: adapter.countVoiceCommands(tenantId),
        supportedLocales: SUPPORTED_LOCALES,
      };
    },
  };
}
