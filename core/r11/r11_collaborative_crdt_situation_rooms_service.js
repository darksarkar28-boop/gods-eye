import { performance } from 'node:perf_hooks';
import {
  createCircuitBreaker,
  decryptAes256Gcm,
  encryptAes256Gcm,
  sha256Json,
} from '../db/sqliteClient.js';
import { createF04Adapter } from './r11_collaborative_crdt_situation_rooms_adapter.js';
import {
  EVENT_TYPE,
  FEATURE_ID,
  ROUTE_SLUG,
  validateCreateF04Input,
  validateUpdateF04Input,
} from './r11_collaborative_crdt_situation_rooms_schema.js';

/**
 * Create a structured HTTP-aware error.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @param {unknown} [details]
 * @returns {Error & { statusCode: number, code: string, details?: unknown }}
 */
function createServiceError(message, statusCode, code, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

/**
 * Compare two LWW metadata entries deterministically.
 * Higher timestampMs wins; exact timestamp ties break lexicographically by replicaId.
 * @param {{ timestampMs: number, replicaId: string } | undefined} current
 * @param {{ timestampMs: number, replicaId: string }} incoming
 * @returns {boolean} True if incoming supersedes current.
 */
function supersedesLww(current, incoming) {
  if (!current) return true;
  if (incoming.timestampMs !== current.timestampMs) {
    return incoming.timestampMs > current.timestampMs;
  }
  return String(incoming.replicaId) >= String(current.replicaId);
}

/**
 * Deterministically merge incoming LWW-Element-Set CRDT operations into an existing state.
 * Satisfies commutativity, associativity, and idempotency.
 * @param {{ addSet?: Record<string, { value: unknown, timestampMs: number, replicaId: string }>, removeSet?: Record<string, { timestampMs: number, replicaId: string }> } | null | undefined} existingState
 * @param {Array<{ op: 'add'|'remove', key: string, value: unknown, timestampMs: number, replicaId: string }>} incomingOps
 * @returns {{ addSet: Record<string, { value: unknown, timestampMs: number, replicaId: string }>, removeSet: Record<string, { timestampMs: number, replicaId: string }>, activeAnnotations: Record<string, { value: unknown, timestampMs: number, replicaId: string }>, activeCount: number, tombstoneCount: number, stateHash: string }}
 */
export function mergeLwwCrdtState(existingState, incomingOps = []) {
  const addSet = {};
  const removeSet = {};

  if (existingState && typeof existingState === 'object') {
    if (existingState.addSet && typeof existingState.addSet === 'object') {
      for (const key of Object.keys(existingState.addSet)) {
        const entry = existingState.addSet[key];
        if (entry && typeof entry === 'object') {
          addSet[key] = {
            value: entry.value,
            timestampMs: Number(entry.timestampMs),
            replicaId: String(entry.replicaId),
          };
        }
      }
    }
    if (
      existingState.removeSet &&
      typeof existingState.removeSet === 'object'
    ) {
      for (const key of Object.keys(existingState.removeSet)) {
        const entry = existingState.removeSet[key];
        if (entry && typeof entry === 'object') {
          removeSet[key] = {
            timestampMs: Number(entry.timestampMs),
            replicaId: String(entry.replicaId),
          };
        }
      }
    }
  }

  for (const opItem of incomingOps) {
    const key = String(opItem.key);
    const meta = {
      timestampMs: Number(opItem.timestampMs),
      replicaId: String(opItem.replicaId),
    };
    if (opItem.op === 'add') {
      if (supersedesLww(addSet[key], meta)) {
        addSet[key] = {
          value: opItem.value,
          timestampMs: meta.timestampMs,
          replicaId: meta.replicaId,
        };
      }
    } else if (opItem.op === 'remove') {
      if (supersedesLww(removeSet[key], meta)) {
        removeSet[key] = {
          timestampMs: meta.timestampMs,
          replicaId: meta.replicaId,
        };
      }
    }
  }

  const sortedAddSet = {};
  for (const key of Object.keys(addSet).sort()) {
    sortedAddSet[key] = addSet[key];
  }
  const sortedRemoveSet = {};
  for (const key of Object.keys(removeSet).sort()) {
    sortedRemoveSet[key] = removeSet[key];
  }

  const activeAnnotations = {};
  let tombstoneCount = 0;

  for (const key of Object.keys(sortedAddSet)) {
    const addEntry = sortedAddSet[key];
    const removeEntry = sortedRemoveSet[key];
    const isPresent =
      !removeEntry ||
      addEntry.timestampMs > removeEntry.timestampMs ||
      (addEntry.timestampMs === removeEntry.timestampMs &&
        String(addEntry.replicaId) >= String(removeEntry.replicaId));

    if (isPresent) {
      activeAnnotations[key] = addEntry;
    } else {
      tombstoneCount += 1;
    }
  }

  for (const key of Object.keys(sortedRemoveSet)) {
    if (!sortedAddSet[key]) {
      tombstoneCount += 1;
    }
  }

  const stateHash = sha256Json({
    addSet: sortedAddSet,
    removeSet: sortedRemoveSet,
  });

  return {
    addSet: sortedAddSet,
    removeSet: sortedRemoveSet,
    activeAnnotations,
    activeCount: Object.keys(activeAnnotations).length,
    tombstoneCount,
    stateHash,
  };
}

/**
 * Clamp and round a confidence score to [0.0, 1.0].
 * @param {number} score
 * @returns {number}
 */
function calibrateConfidence(score) {
  const clamped = Math.min(1, Math.max(0, Number(score) || 0));
  return Number(clamped.toFixed(3));
}

/**
 * Remove overlapping entity spans deterministically, keeping higher-confidence
 * and longer spans first.
 * @param {Array<{ start: number, end: number, text: string, type: string, confidence: number }>} candidates
 */
function deduplicateSpans(candidates) {
  const prioritized = [...candidates].sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const accepted = [];
  for (const item of prioritized) {
    const overlaps = accepted.some(
      (existing) => item.start < existing.end && item.end > existing.start,
    );
    if (!overlaps) {
      accepted.push(item);
    }
  }

  return accepted.sort((a, b) => a.start - b.start || a.end - b.end);
}

// Recognise typed feed fields even when their values have no predictable
// spelling. Return only spans that can be traced to a literal in this briefing.
function structuredSpans(text) {
  if (!text.trimStart().startsWith('{') && !text.trimStart().startsWith('['))
    return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const types = new Map([
    ['callsign', 'asset_id'],
    ['assetId', 'asset_id'],
    ['location', 'location'],
    ['timestamp', 'timestamp'],
    ['alert', 'alert_signal'],
  ]);
  const out = [];
  const queue = [parsed];
  for (const row of queue) {
    if (!row || typeof row !== 'object') continue;
    for (const [field, value] of Object.entries(row)) {
      if (value && typeof value === 'object') {
        queue.push(value);
        continue;
      }
      if (
        !types.has(field) ||
        typeof value !== 'string' ||
        !value.trim() ||
        value.length > 256
      )
        continue;
      if (field === 'timestamp' && !Number.isFinite(Date.parse(value)))
        continue;
      const literal = JSON.stringify(value);
      const at = text.indexOf(literal);
      // Repeated and escaped literals cannot be uniquely grounded.
      if (
        at < 0 ||
        at !== text.lastIndexOf(literal) ||
        literal.slice(1, -1) !== value
      )
        continue;
      out.push({
        start: at + 1,
        end: at + 1 + value.length,
        text: value,
        type: types.get(field),
        confidence: 1,
      });
    }
  }
  return out;
}

/**
 * Hybrid heuristic + structured entity and coordinate extractor with
 * confidence calibration (0.0..1.0) and exact source-span grounding.
 * @param {string} briefingText
 * @param {{ mode?: 'hybrid'|'ses2_fallback' }} [options]
 * @returns {{ mode: string, entities: Array<{ start: number, end: number, text: string, type: string, confidence: number }>, summary: { entityCount: number, coordinateCount: number, meanConfidence: number } }}
 */
export function extractGroundedEntities(
  briefingText,
  { mode = 'hybrid' } = {},
) {
  const text = String(briefingText || '');
  const candidates = mode === 'hybrid' ? structuredSpans(text) : [];

  // 1. Decimal latitude/longitude coordinate pairs (e.g., 37.7749, -122.4194 or 37.7749N, 122.4194W)
  const coordRegex =
    /(-?\d{1,2}\.\d{2,6})\s*°?\s*([NS])?\s*[,;/]\s*(-?\d{1,3}\.\d{2,6})\s*°?\s*([EW])?/gi;
  let match;
  while ((match = coordRegex.exec(text)) !== null) {
    const lat = Number(match[1]);
    const lon = Number(match[3]);
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
      const hasHemisphere = Boolean(match[2] || match[4]);
      const precisionBoost = match[1].split('.')[1].length >= 4 ? 0.04 : 0;
      const confidence = calibrateConfidence(
        (mode === 'ses2_fallback' ? 0.88 : 0.92) +
          (hasHemisphere ? 0.03 : 0) +
          precisionBoost,
      );
      candidates.push({
        start: match.index,
        end: match.index + match[0].length,
        text: match[0],
        type: 'coordinate',
        confidence,
      });
    }
  }

  // 2. ISO-8601 and Zulu timestamps
  const timeRegex =
    /\b(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z|\d{4}Z)\b/g;
  while ((match = timeRegex.exec(text)) !== null) {
    candidates.push({
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
      type: 'timestamp',
      confidence: calibrateConfidence(mode === 'ses2_fallback' ? 0.85 : 0.94),
    });
  }

  // 3. Structured asset / callsign / grid identifiers (e.g., UAV-12, SAT-04, GRID-A7, MMSI-123456789)
  const assetRegex =
    /\b(?:UAV|SAT|GRID|OP|INC|VESSEL|NODE|UNIT|DRONE|MMSI|IMO)-[A-Z0-9]{2,12}\b/g;
  while ((match = assetRegex.exec(text)) !== null) {
    candidates.push({
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
      type: 'asset_id',
      confidence: calibrateConfidence(mode === 'ses2_fallback' ? 0.82 : 0.91),
    });
  }

  if (mode === 'hybrid') {
    // 4. Named tactical locations / sectors / facilities
    const locationRegex =
      /\b(?:Sector|Zone|Base|Port|Harbor|Corridor|Checkpoint|Station)\s+[A-Z0-9][A-Za-z0-9-]*(?:\s+[A-Z][a-z]+)?\b/g;
    while ((match = locationRegex.exec(text)) !== null) {
      candidates.push({
        start: match.index,
        end: match.index + match[0].length,
        text: match[0],
        type: 'location',
        confidence: calibrateConfidence(0.83),
      });
    }

    // 5. Operational alert / severity signals
    const alertRegex =
      /\b(?:CRITICAL|HIGH ALERT|REDCON-\d|EVACUATION|BREACH|OUTAGE|JAMMING|INTERCEPT|MAYDAY)\b/gi;
    while ((match = alertRegex.exec(text)) !== null) {
      const isUpper = match[0] === match[0].toUpperCase();
      candidates.push({
        start: match.index,
        end: match.index + match[0].length,
        text: match[0],
        type: 'alert_signal',
        confidence: calibrateConfidence(isUpper ? 0.87 : 0.79),
      });
    }
  }

  const entities = deduplicateSpans(candidates);
  const coordinateCount = entities.filter(
    (e) => e.type === 'coordinate',
  ).length;
  const meanConfidence =
    entities.length > 0
      ? calibrateConfidence(
          entities.reduce((acc, item) => acc + item.confidence, 0) /
            entities.length,
        )
      : 0;

  return {
    mode,
    entities,
    summary: {
      entityCount: entities.length,
      coordinateCount,
      meanConfidence,
    },
  };
}

/**
 * Create the Feature R32-F04 ("R11 Collaborative CRDT Situation Rooms") service.
 * Uses SQLite persistence via adapter, LWW-Element-Set CRDT merge, grounded entity
 * extraction with [SES-2] circuit-breaker fallback, and real AES-256-GCM encryption
 * for classified notes without hardcoded fallback secrets.
 * @param {{ db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF04Adapter>, encryptionKey?: string }} [options]
 */
export function createF04Service({ db, adapter, encryptionKey } = {}) {
  const repo = adapter || createF04Adapter({ db });
  const breaker = createCircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 5_000,
  });

  const resolveEncryptionKey = () => {
    const candidate =
      encryptionKey || process.env.GODS_EYE_ENCRYPTION_KEY || '';
    if (typeof candidate !== 'string' || candidate.trim().length < 16) {
      return null;
    }
    return candidate;
  };

  const encryptClassifiedNoteOrThrow = (classifiedNote) => {
    const key = resolveEncryptionKey();
    if (!key) {
      throw createServiceError(
        'Encryption key is not configured for classifiedNote (set GODS_EYE_ENCRYPTION_KEY or pass encryptionKey >= 16 chars)',
        503,
        'ENCRYPTION_KEY_UNAVAILABLE',
      );
    }
    return encryptAes256Gcm(classifiedNote, key);
  };

  const tryDecryptNote = (envelope) => {
    if (!envelope) return null;
    const key = resolveEncryptionKey();
    if (!key)
      throw createServiceError(
        'Note key unavailable',
        503,
        'NOTE_KEY_UNAVAILABLE',
      );
    try {
      return decryptAes256Gcm(envelope, key);
    } catch {
      throw createServiceError(
        'Unable to decrypt this note',
        422,
        'NOTE_DECRYPTION_FAILED',
      );
    }
  };

  const assertTenantAndActor = (tenantId, actorId) => {
    if (typeof tenantId !== 'string' || tenantId.trim().length === 0) {
      throw createServiceError('tenantId is required', 400, 'INVALID_TENANT');
    }
    if (
      actorId !== undefined &&
      (typeof actorId !== 'string' || actorId.trim().length === 0)
    ) {
      throw createServiceError('actorId is required', 400, 'INVALID_ACTOR');
    }
  };

  return {
    featureId: FEATURE_ID,
    routeSlug: ROUTE_SLUG,
    eventType: EVENT_TYPE,

    /**
     * Create a new collaborative CRDT situation room.
     * @param {{ tenantId: string, actorId: string, input: unknown, idempotencyKey?: string, simulateFailure?: boolean }} params
     */
    async create({
      tenantId,
      actorId,
      input,
      idempotencyKey,
      simulateFailure = false,
    }) {
      const startedAt = performance.now();
      assertTenantAndActor(tenantId, actorId);

      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          const latencyMs = Number((performance.now() - startedAt).toFixed(3));
          repo.recordUsage({
            tenantId,
            actorId,
            action: 'create_idempotent_replay',
            units: 0,
            latencyMs,
            fallbackUsed: false,
          });
          return { ...cached, idempotentReplay: true };
        }
      }

      const validation = validateCreateF04Input(input);
      if (!validation.ok) {
        throw createServiceError(
          'Invalid situation room creation payload',
          400,
          'VALIDATION_ERROR',
          validation.errors,
        );
      }

      const {
        title,
        briefingText,
        participants,
        crdtOps,
        status,
        classifiedNote,
      } = validation.value;

      let classifiedNoteEnvelope = null;
      if (classifiedNote !== undefined) {
        classifiedNoteEnvelope = encryptClassifiedNoteOrThrow(classifiedNote);
      }

      const execution = await breaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error(
              'Simulated primary extractor failure for [SES-2] fallback',
            );
          }
          const crdtState = mergeLwwCrdtState(null, crdtOps);
          const extraction = extractGroundedEntities(briefingText, {
            mode: 'hybrid',
          });
          return { crdtState, extraction };
        },
        async ({ reason }) => {
          const crdtState = mergeLwwCrdtState(null, crdtOps);
          const extraction = extractGroundedEntities(briefingText, {
            mode: 'ses2_fallback',
          });
          return {
            crdtState,
            extraction,
            fallbackReason: reason,
          };
        },
      );

      const payload = {
        briefingText,
        participants,
        crdtState: execution.data.crdtState,
        extraction: execution.data.extraction,
        classifiedNoteEnvelope,
        hasClassifiedNote: Boolean(classifiedNoteEnvelope),
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
      };

      const { record, audit } = repo.create({
        tenantId,
        title,
        status,
        payload,
        actorId,
      });

      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: 1 + crdtOps.length,
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      const response = {
        featureId: FEATURE_ID,
        routeSlug: ROUTE_SLUG,
        record,
        audit,
        telemetry: {
          latencyMs,
          fallbackUsed: execution.fallbackUsed,
          circuitState: execution.circuitState,
        },
        idempotentReplay: false,
      };

      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }

      return response;
    },

    /**
     * List collaborative CRDT situation rooms for a tenant.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    async list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const startedAt = performance.now();
      assertTenantAndActor(tenantId);

      const result = repo.list({ tenantId, status, limit, offset });
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'list',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        featureId: FEATURE_ID,
        routeSlug: ROUTE_SLUG,
        ...result,
      };
    },

    /**
     * Fetch a single situation room by ID scoped to tenantId.
     * Decrypts classifiedNoteEnvelope in-flight if a valid encryption key is configured.
     * @param {{ tenantId: string, id: string }} params
     */
    async getById({ tenantId, id }) {
      const startedAt = performance.now();
      assertTenantAndActor(tenantId);

      const record = repo.getById({ tenantId, id });
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'getById',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      if (!record) {
        return null;
      }

      const envelope = record.payload?.classifiedNoteEnvelope || null;
      if (envelope) {
        return {
          ...record,
          decryptedClassifiedNote: tryDecryptNote(envelope),
        };
      }

      return record;
    },

    /**
     * Update a situation room and deterministically merge incoming CRDT ops
     * into the persisted LWW-Element-Set state with optimistic locking.
     * @param {{ tenantId: string, actorId: string, id: string, expectedVersion?: number, input: unknown }} params
     */
    async update({ tenantId, actorId, id, expectedVersion, input }) {
      const startedAt = performance.now();
      assertTenantAndActor(tenantId, actorId);

      const validation = validateUpdateF04Input(input);
      if (!validation.ok) {
        throw createServiceError(
          'Invalid situation room update payload',
          400,
          'VALIDATION_ERROR',
          validation.errors,
        );
      }

      const existing = repo.getById({ tenantId, id });
      if (!existing) {
        throw createServiceError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }

      if (
        expectedVersion !== undefined &&
        Number(expectedVersion) !== existing.version
      ) {
        throw createServiceError(
          `Optimistic lock conflict: expected version ${expectedVersion}, current is ${existing.version}`,
          409,
          'VERSION_CONFLICT',
        );
      }

      const patch = validation.value;
      const nextBriefingText =
        patch.briefingText !== undefined
          ? patch.briefingText
          : existing.payload.briefingText;

      const nextParticipants =
        patch.participants !== undefined
          ? patch.participants
          : existing.payload.participants || [];

      let nextClassifiedNoteEnvelope =
        existing.payload.classifiedNoteEnvelope || null;
      if (patch.classifiedNote !== undefined) {
        if (patch.classifiedNote.length === 0) {
          nextClassifiedNoteEnvelope = null;
        } else {
          nextClassifiedNoteEnvelope = encryptClassifiedNoteOrThrow(
            patch.classifiedNote,
          );
        }
      }

      const incomingOps = patch.crdtOps || [];
      const mergedCrdtState = mergeLwwCrdtState(
        existing.payload.crdtState,
        incomingOps,
      );

      let extraction = existing.payload.extraction;
      let fallbackUsed = false;
      let circuitState = breaker.getState();

      if (patch.briefingText !== undefined) {
        const execResult = await breaker.execute(
          async () =>
            extractGroundedEntities(nextBriefingText, { mode: 'hybrid' }),
          async () =>
            extractGroundedEntities(nextBriefingText, {
              mode: 'ses2_fallback',
            }),
        );
        extraction = execResult.data;
        fallbackUsed = execResult.fallbackUsed;
        circuitState = execResult.circuitState;
      }

      const nextPayload = {
        ...existing.payload,
        briefingText: nextBriefingText,
        participants: nextParticipants,
        crdtState: mergedCrdtState,
        extraction,
        classifiedNoteEnvelope: nextClassifiedNoteEnvelope,
        hasClassifiedNote: Boolean(nextClassifiedNoteEnvelope),
        fallbackUsed,
        circuitState,
      };

      const { record, audit } = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: patch.title,
        status: patch.status,
        payload: nextPayload,
        actorId,
      });

      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: 1 + incomingOps.length,
        latencyMs,
        fallbackUsed,
      });

      return {
        featureId: FEATURE_ID,
        routeSlug: ROUTE_SLUG,
        record,
        audit,
        telemetry: {
          latencyMs,
          fallbackUsed,
          circuitState,
        },
      };
    },

    /**
     * Delete a situation room scoped to tenantId.
     * @param {{ tenantId: string, actorId: string, id: string }} params
     */
    async delete({ tenantId, actorId, id, expectedVersion }) {
      const startedAt = performance.now();
      assertTenantAndActor(tenantId, actorId);

      const result = repo.delete({ tenantId, id, actorId, expectedVersion });
      const latencyMs = Number((performance.now() - startedAt).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        featureId: FEATURE_ID,
        routeSlug: ROUTE_SLUG,
        ...result,
      };
    },

    /**
     * Retrieve tenant-scoped telemetry and circuit breaker status for Feature R32-F04.
     * @param {{ tenantId: string }} params
     */
    async getTelemetry({ tenantId }) {
      assertTenantAndActor(tenantId);
      const usage = repo.getUsageSummary({ tenantId });
      return {
        featureId: FEATURE_ID,
        routeSlug: ROUTE_SLUG,
        eventType: EVENT_TYPE,
        circuitState: breaker.getState(),
        encryptionConfigured: Boolean(resolveEncryptionKey()),
        usage,
      };
    },
  };
}
