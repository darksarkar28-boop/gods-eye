/**
 * Schema validation and constants for Feature R32-F04:
 * R11 Collaborative CRDT Situation Rooms.
 */

export const FEATURE_ID = 'R32-F04';
export const ROUTE_SLUG =
  '/api/v2/gods_eye/r11-collaborative-crdt-situation-rooms';
export const EVENT_TYPE =
  'com.aether.r32.r11_collaborative_crdt_situation_rooms.v1';
export const TABLE_NAME = 'gods_eye_core_f04_state_f04';

export const ALLOWED_STATUSES = Object.freeze([
  'active',
  'paused',
  'resolved',
  'archived',
]);

export const ALLOWED_CRDT_OPS = Object.freeze(['add', 'remove']);

const MAX_TITLE_LENGTH = 200;
const MAX_BRIEFING_LENGTH = 20000;
const MAX_CLASSIFIED_NOTE_LENGTH = 10000;
const MAX_PARTICIPANTS = 200;
const MAX_CRDT_OPS = 500;

/**
 * Validate an array of participant identifiers.
 * @param {unknown} participants
 * @param {string[]} errors
 * @returns {string[]}
 */
function validateParticipants(participants, errors) {
  if (!Array.isArray(participants)) {
    errors.push('participants must be an array of non-empty strings');
    return [];
  }
  if (participants.length > MAX_PARTICIPANTS) {
    errors.push(`participants cannot exceed ${MAX_PARTICIPANTS} entries`);
    return [];
  }
  const seen = new Set();
  const normalized = [];
  for (let i = 0; i < participants.length; i += 1) {
    const item = participants[i];
    if (typeof item !== 'string' || item.trim().length === 0) {
      errors.push(`participants[${i}] must be a non-empty string`);
      continue;
    }
    const clean = item.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      normalized.push(clean);
    }
  }
  return normalized;
}

/**
 * Validate an array of LWW-Element-Set CRDT operations.
 * @param {unknown} crdtOps
 * @param {string[]} errors
 * @returns {Array<{ op: 'add'|'remove', key: string, value: unknown, timestampMs: number, replicaId: string }>}
 */
function validateCrdtOps(crdtOps, errors) {
  if (!Array.isArray(crdtOps)) {
    errors.push('crdtOps must be an array of CRDT operation objects');
    return [];
  }
  if (crdtOps.length > MAX_CRDT_OPS) {
    errors.push(`crdtOps cannot exceed ${MAX_CRDT_OPS} operations per request`);
    return [];
  }
  const normalized = [];
  for (let i = 0; i < crdtOps.length; i += 1) {
    const item = crdtOps[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`crdtOps[${i}] must be an object`);
      continue;
    }
    const { op, key, value, timestampMs, replicaId } = item;
    if (!ALLOWED_CRDT_OPS.includes(op)) {
      errors.push(
        `crdtOps[${i}].op must be one of: ${ALLOWED_CRDT_OPS.join(', ')}`,
      );
    }
    if (
      typeof key !== 'string' ||
      key.trim().length === 0 ||
      key.trim().length > 160
    ) {
      errors.push(
        `crdtOps[${i}].key must be a non-empty string (<= 160 chars)`,
      );
    }
    if (op === 'add' && value === undefined) {
      errors.push(`crdtOps[${i}].value is required for add operations`);
    }
    if (
      typeof timestampMs !== 'number' ||
      !Number.isFinite(timestampMs) ||
      timestampMs < 0
    ) {
      errors.push(
        `crdtOps[${i}].timestampMs must be a finite non-negative number`,
      );
    }
    if (
      typeof replicaId !== 'string' ||
      replicaId.trim().length === 0 ||
      replicaId.trim().length > 120
    ) {
      errors.push(
        `crdtOps[${i}].replicaId must be a non-empty string (<= 120 chars)`,
      );
    }
    normalized.push({
      op,
      key: typeof key === 'string' ? key.trim() : '',
      value: op === 'add' ? value : null,
      timestampMs: Number(timestampMs),
      replicaId: typeof replicaId === 'string' ? replicaId.trim() : '',
    });
  }
  return normalized;
}

/**
 * Validate input payload for creating a Collaborative CRDT Situation Room (R32-F04).
 * @param {unknown} input
 * @returns {{ ok: true, value: { title: string, briefingText: string, participants: string[], crdtOps: Array<{ op: 'add'|'remove', key: string, value: unknown, timestampMs: number, replicaId: string }>, classifiedNote?: string, status: string } } | { ok: false, errors: string[] }}
 */
export function validateCreateF04Input(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['Input must be a non-null object'] };
  }

  const errors = [];
  const rawTitle = input.title;
  if (typeof rawTitle !== 'string' || rawTitle.trim().length === 0) {
    errors.push('title is required and must be a non-empty string');
  } else if (rawTitle.trim().length > MAX_TITLE_LENGTH) {
    errors.push(`title cannot exceed ${MAX_TITLE_LENGTH} characters`);
  }

  const rawBriefing = input.briefingText;
  if (typeof rawBriefing !== 'string' || rawBriefing.trim().length === 0) {
    errors.push('briefingText is required and must be a non-empty string');
  } else if (rawBriefing.length > MAX_BRIEFING_LENGTH) {
    errors.push(`briefingText cannot exceed ${MAX_BRIEFING_LENGTH} characters`);
  }

  const participants =
    input.participants !== undefined
      ? validateParticipants(input.participants, errors)
      : [];

  const crdtOps =
    input.crdtOps !== undefined ? validateCrdtOps(input.crdtOps, errors) : [];

  let status = 'active';
  if (input.status !== undefined) {
    if (
      typeof input.status !== 'string' ||
      !ALLOWED_STATUSES.includes(input.status)
    ) {
      errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
    } else {
      status = input.status;
    }
  }

  let classifiedNote;
  if (input.classifiedNote !== undefined && input.classifiedNote !== null) {
    if (typeof input.classifiedNote !== 'string') {
      errors.push('classifiedNote must be a string when provided');
    } else if (input.classifiedNote.length > MAX_CLASSIFIED_NOTE_LENGTH) {
      errors.push(
        `classifiedNote cannot exceed ${MAX_CLASSIFIED_NOTE_LENGTH} characters`,
      );
    } else if (input.classifiedNote.length > 0) {
      classifiedNote = input.classifiedNote;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const value = {
    title: rawTitle.trim(),
    briefingText: rawBriefing,
    participants,
    crdtOps,
    status,
  };
  if (classifiedNote !== undefined) {
    value.classifiedNote = classifiedNote;
  }

  return { ok: true, value };
}

/**
 * Validate input payload for updating a Collaborative CRDT Situation Room (R32-F04).
 * @param {unknown} input
 * @returns {{ ok: true, value: { title?: string, briefingText?: string, participants?: string[], crdtOps?: Array<{ op: 'add'|'remove', key: string, value: unknown, timestampMs: number, replicaId: string }>, classifiedNote?: string, status?: string } } | { ok: false, errors: string[] }}
 */
export function validateUpdateF04Input(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['Update input must be a non-null object'] };
  }

  const errors = [];
  const value = {};

  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || input.title.trim().length === 0) {
      errors.push('title must be a non-empty string');
    } else if (input.title.trim().length > MAX_TITLE_LENGTH) {
      errors.push(`title cannot exceed ${MAX_TITLE_LENGTH} characters`);
    } else {
      value.title = input.title.trim();
    }
  }

  if (input.briefingText !== undefined) {
    if (
      typeof input.briefingText !== 'string' ||
      input.briefingText.trim().length === 0
    ) {
      errors.push('briefingText must be a non-empty string');
    } else if (input.briefingText.length > MAX_BRIEFING_LENGTH) {
      errors.push(
        `briefingText cannot exceed ${MAX_BRIEFING_LENGTH} characters`,
      );
    } else {
      value.briefingText = input.briefingText;
    }
  }

  if (input.participants !== undefined) {
    value.participants = validateParticipants(input.participants, errors);
  }

  if (input.crdtOps !== undefined) {
    value.crdtOps = validateCrdtOps(input.crdtOps, errors);
  }

  if (input.status !== undefined) {
    if (
      typeof input.status !== 'string' ||
      !ALLOWED_STATUSES.includes(input.status)
    ) {
      errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
    } else {
      value.status = input.status;
    }
  }

  if (input.classifiedNote !== undefined && input.classifiedNote !== null) {
    if (typeof input.classifiedNote !== 'string') {
      errors.push('classifiedNote must be a string when provided');
    } else if (input.classifiedNote.length > MAX_CLASSIFIED_NOTE_LENGTH) {
      errors.push(
        `classifiedNote cannot exceed ${MAX_CLASSIFIED_NOTE_LENGTH} characters`,
      );
    } else {
      value.classifiedNote = input.classifiedNote;
    }
  }

  if (Object.keys(value).length === 0 && errors.length === 0) {
    errors.push(
      'At least one updatable field (title, briefingText, participants, crdtOps, status, classifiedNote) must be provided',
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value };
}
