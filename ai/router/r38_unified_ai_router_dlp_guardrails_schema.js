/**
 * Schema & input validation for Feature R32-F10:
 * R38 Unified AI Router & DLP Guardrails.
 *
 * Contract: OWN-04 (contracts.ai.router.openai.v1)
 */

export const F10_FEATURE_ID = 'R32-F10';
export const F10_ROUTE_SLUG =
  '/api/v2/gods_eye/r38-unified-ai-router-dlp-guardrails';
export const F10_EVENT_TYPE =
  'com.aether.r32.r38_unified_ai_router_dlp_guardrails.v1';
export const F10_TABLE_NAME = 'gods_eye_ai_routing_traces_f10';
export const F10_DLP_AUDIT_TABLE = 'gods_eye_dlp_audit_events_f10';
export const F10_CONTRACT_ID = 'OWN-04';
export const F10_CONTRACT_SCHEMA = 'contracts.ai.router.openai.v1';

export const ALLOWED_STATUSES = Object.freeze([
  'active',
  'completed',
  'degraded',
  'blocked',
  'archived',
]);

export const ALLOWED_DLP_MODES = Object.freeze(['redact', 'block']);

export const ALLOWED_CHAT_ROLES = Object.freeze([
  'system',
  'user',
  'assistant',
  'tool',
  'developer',
]);

export const DEFAULT_WEIGHTS = Object.freeze({
  cost: 0.35,
  latency: 0.25,
  quality: 0.4,
});

export const DEFAULT_CANDIDATES = Object.freeze([
  Object.freeze({
    id: 'gpt-4.1-mini',
    model: 'gpt-4.1-mini',
    provider: 'openai',
    cost: 0.0004,
    latencyMs: 320,
    qualityScore: 0.86,
    available: true,
  }),
  Object.freeze({
    id: 'gpt-4.1',
    model: 'gpt-4.1',
    provider: 'openai',
    cost: 0.002,
    latencyMs: 680,
    qualityScore: 0.95,
    available: true,
  }),
  Object.freeze({
    id: 'gpt-4.1-nano',
    model: 'gpt-4.1-nano',
    provider: 'openai',
    cost: 0.0001,
    latencyMs: 180,
    qualityScore: 0.76,
    available: true,
  }),
]);

/**
 * Check whether a value is a plain JSON-style object.
 * @param {unknown} value
 * @returns {boolean}
 */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Validate and normalize candidate model list for Pareto routing.
 * Supports aliases: id/model/modelId and cost/costUsd/costPer1kTokens/costPer1k.
 * @param {unknown} rawCandidates
 * @param {string[]} errors
 * @returns {Array<{ id: string, model: string, provider: string, cost: number, latencyMs: number, qualityScore: number, available: boolean }>}
 */
function validateCandidates(rawCandidates, errors) {
  if (!Array.isArray(rawCandidates) || rawCandidates.length === 0) {
    errors.push('candidates must be a non-empty array');
    return [];
  }
  if (rawCandidates.length > 50) {
    errors.push('candidates must contain at most 50 entries');
    return [];
  }

  const normalized = [];
  for (let i = 0; i < rawCandidates.length; i += 1) {
    const item = rawCandidates[i];
    if (!isPlainObject(item)) {
      errors.push(`candidates[${i}] must be an object`);
      continue;
    }

    const rawId = item.id ?? item.model ?? item.modelId;
    if (typeof rawId !== 'string' || rawId.trim().length === 0) {
      errors.push(`candidates[${i}].id must be a non-empty string`);
    }

    const rawCost =
      item.cost ?? item.costUsd ?? item.costPer1kTokens ?? item.costPer1k;
    if (
      typeof rawCost !== 'number' ||
      !Number.isFinite(rawCost) ||
      rawCost < 0
    ) {
      errors.push(`candidates[${i}].cost must be a finite number >= 0`);
    }

    const rawLatency = item.latencyMs;
    if (
      typeof rawLatency !== 'number' ||
      !Number.isFinite(rawLatency) ||
      rawLatency < 0
    ) {
      errors.push(`candidates[${i}].latencyMs must be a finite number >= 0`);
    }

    const rawQuality = item.qualityScore;
    if (
      typeof rawQuality !== 'number' ||
      !Number.isFinite(rawQuality) ||
      rawQuality < 0 ||
      rawQuality > 100
    ) {
      errors.push(
        `candidates[${i}].qualityScore must be a finite number between 0 and 100`,
      );
    }

    if (
      item.provider !== undefined &&
      (typeof item.provider !== 'string' || item.provider.trim().length === 0)
    ) {
      errors.push(`candidates[${i}].provider must be a non-empty string`);
    }

    if (item.available !== undefined && typeof item.available !== 'boolean') {
      errors.push(`candidates[${i}].available must be a boolean`);
    }

    if (
      typeof rawId === 'string' &&
      rawId.trim().length > 0 &&
      typeof rawCost === 'number' &&
      Number.isFinite(rawCost) &&
      rawCost >= 0 &&
      typeof rawLatency === 'number' &&
      Number.isFinite(rawLatency) &&
      rawLatency >= 0 &&
      typeof rawQuality === 'number' &&
      Number.isFinite(rawQuality) &&
      rawQuality >= 0 &&
      rawQuality <= 100
    ) {
      const id = rawId.trim();
      normalized.push({
        id,
        model:
          typeof item.model === 'string' && item.model.trim()
            ? item.model.trim()
            : id,
        provider:
          typeof item.provider === 'string' && item.provider.trim()
            ? item.provider.trim()
            : 'openai',
        cost: rawCost,
        latencyMs: rawLatency,
        qualityScore: rawQuality,
        available: item.available !== undefined ? item.available : true,
      });
    }
  }
  return normalized;
}

/**
 * Validate and normalize caller routing weights.
 * @param {unknown} rawWeights
 * @param {string[]} errors
 * @returns {{ cost: number, latency: number, quality: number }}
 */
function validateWeights(rawWeights, errors) {
  if (!isPlainObject(rawWeights)) {
    errors.push('weights must be an object');
    return { ...DEFAULT_WEIGHTS };
  }

  const cost =
    rawWeights.cost !== undefined ? rawWeights.cost : DEFAULT_WEIGHTS.cost;
  const latency =
    rawWeights.latency !== undefined
      ? rawWeights.latency
      : rawWeights.latencyMs !== undefined
        ? rawWeights.latencyMs
        : DEFAULT_WEIGHTS.latency;
  const quality =
    rawWeights.quality !== undefined
      ? rawWeights.quality
      : rawWeights.qualityScore !== undefined
        ? rawWeights.qualityScore
        : DEFAULT_WEIGHTS.quality;

  if (typeof cost !== 'number' || !Number.isFinite(cost) || cost < 0) {
    errors.push('weights.cost must be a finite number >= 0');
  }
  if (typeof latency !== 'number' || !Number.isFinite(latency) || latency < 0) {
    errors.push('weights.latency must be a finite number >= 0');
  }
  if (typeof quality !== 'number' || !Number.isFinite(quality) || quality < 0) {
    errors.push('weights.quality must be a finite number >= 0');
  }

  const total =
    (Number.isFinite(cost) ? cost : 0) +
    (Number.isFinite(latency) ? latency : 0) +
    (Number.isFinite(quality) ? quality : 0);

  if (total <= 0) {
    errors.push('weights sum must be greater than 0');
    return { ...DEFAULT_WEIGHTS };
  }

  return {
    cost: Number((cost / total).toFixed(6)),
    latency: Number((latency / total).toFixed(6)),
    quality: Number((quality / total).toFixed(6)),
  };
}

/**
 * Validate create input for Feature R32-F10.
 * @param {unknown} input
 * @returns {{ ok: true, value: { title: string, prompt: string, dlpMode: 'redact' | 'block', status: string, candidates: Array<{ id: string, model: string, provider: string, cost: number, latencyMs: number, qualityScore: number, available: boolean }>, weights: { cost: number, latency: number, quality: number }, metadata: Record<string, unknown> } } | { ok: false, errors: string[] }}
 */
export function validateCreateF10Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];

  const hasTitle = input.title !== undefined;
  const hasPrompt = input.prompt !== undefined;

  if (!hasTitle && !hasPrompt) {
    errors.push('title or prompt is required');
  }

  let title = '';
  if (hasTitle) {
    if (typeof input.title !== 'string' || input.title.trim().length === 0) {
      errors.push('title must be a non-empty string');
    } else if (input.title.trim().length > 200) {
      errors.push('title must be at most 200 characters');
    } else {
      title = input.title.trim();
    }
  }

  let prompt = '';
  if (hasPrompt) {
    if (typeof input.prompt !== 'string' || input.prompt.trim().length === 0) {
      errors.push('prompt must be a non-empty string');
    } else if (input.prompt.length > 32_000) {
      errors.push('prompt must be at most 32000 characters');
    } else {
      prompt = input.prompt;
    }
  }

  if (!title && prompt) {
    title = `AI Route: ${prompt.trim().slice(0, 64)}`;
  }

  const dlpMode =
    input.dlpMode !== undefined
      ? input.dlpMode
      : input.dlpPolicy !== undefined
        ? input.dlpPolicy
        : 'redact';
  if (typeof dlpMode !== 'string' || !ALLOWED_DLP_MODES.includes(dlpMode)) {
    errors.push(`dlpMode must be one of: ${ALLOWED_DLP_MODES.join(', ')}`);
  }

  const status = input.status !== undefined ? input.status : 'active';
  if (typeof status !== 'string' || !ALLOWED_STATUSES.includes(status)) {
    errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
  }

  const candidates =
    input.candidates !== undefined
      ? validateCandidates(input.candidates, errors)
      : DEFAULT_CANDIDATES.map((c) => ({ ...c }));

  const weights =
    input.weights !== undefined
      ? validateWeights(input.weights, errors)
      : { ...DEFAULT_WEIGHTS };

  let metadata = {};
  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      metadata = { ...input.metadata };
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title,
      prompt,
      dlpMode,
      status,
      candidates,
      weights,
      metadata,
    },
  };
}

/**
 * Validate partial update input for Feature R32-F10.
 * Preserves dlpMode/dlpPolicy alias support.
 * @param {unknown} input
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, errors: string[] }}
 */
export function validateUpdateF10Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  const value = {};

  const updatableKeys = [
    'title',
    'prompt',
    'dlpMode',
    'dlpPolicy',
    'status',
    'candidates',
    'weights',
    'metadata',
  ];
  const presentKeys = updatableKeys.filter((key) => input[key] !== undefined);
  if (presentKeys.length === 0) {
    return {
      ok: false,
      errors: [
        `At least one updatable field is required (${updatableKeys.join(', ')})`,
      ],
    };
  }

  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || input.title.trim().length === 0) {
      errors.push('title must be a non-empty string');
    } else if (input.title.trim().length > 200) {
      errors.push('title must be at most 200 characters');
    } else {
      value.title = input.title.trim();
    }
  }

  if (input.prompt !== undefined) {
    if (typeof input.prompt !== 'string' || input.prompt.trim().length === 0) {
      errors.push('prompt must be a non-empty string');
    } else if (input.prompt.length > 32_000) {
      errors.push('prompt must be at most 32000 characters');
    } else {
      value.prompt = input.prompt;
    }
  }

  const rawDlpMode =
    input.dlpMode !== undefined ? input.dlpMode : input.dlpPolicy;
  if (rawDlpMode !== undefined) {
    if (
      typeof rawDlpMode !== 'string' ||
      !ALLOWED_DLP_MODES.includes(rawDlpMode)
    ) {
      errors.push(`dlpMode must be one of: ${ALLOWED_DLP_MODES.join(', ')}`);
    } else {
      value.dlpMode = rawDlpMode;
    }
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

  if (input.candidates !== undefined) {
    value.candidates = validateCandidates(input.candidates, errors);
  }

  if (input.weights !== undefined) {
    value.weights = validateWeights(input.weights, errors);
  }

  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      value.metadata = { ...input.metadata };
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value };
}

/**
 * Validate OpenAI-compatible chat completion routing input for `contracts.ai.router.openai.v1`.
 * Accepts `{ messages: [{ role, content }], candidates?, weights?, dlpMode?/dlpPolicy?, maxTokens?/max_tokens?, title?, metadata? }`
 * or `{ prompt, ... }`.
 *
 * @param {unknown} input
 * @returns {{ ok: true, value: { title: string, messages: Array<{ role: string, content: string }>, candidates: Array<{ id: string, model: string, provider: string, cost: number, latencyMs: number, qualityScore: number, available: boolean }>, weights: { cost: number, latency: number, quality: number }, dlpMode: 'redact' | 'block', maxTokens: number, metadata: Record<string, unknown> } } | { ok: false, errors: string[] }}
 */
export function validateChatCompletionF10Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  const hasMessages = input.messages !== undefined;
  const hasPrompt = input.prompt !== undefined;

  if (!hasMessages && !hasPrompt) {
    errors.push('messages or prompt is required');
  }

  const messages = [];
  if (hasMessages) {
    if (!Array.isArray(input.messages) || input.messages.length === 0) {
      errors.push('messages must be a non-empty array');
    } else if (input.messages.length > 200) {
      errors.push('messages must contain at most 200 entries');
    } else {
      for (let i = 0; i < input.messages.length; i += 1) {
        const msg = input.messages[i];
        if (!isPlainObject(msg)) {
          errors.push(`messages[${i}] must be an object`);
          continue;
        }
        const role =
          typeof msg.role === 'string' ? msg.role.trim().toLowerCase() : '';
        if (!role || !ALLOWED_CHAT_ROLES.includes(role)) {
          errors.push(
            `messages[${i}].role must be one of: ${ALLOWED_CHAT_ROLES.join(', ')}`,
          );
        }
        if (typeof msg.content !== 'string') {
          errors.push(`messages[${i}].content must be a string`);
        } else if (msg.content.length > 32_000) {
          errors.push(
            `messages[${i}].content must be at most 32000 characters`,
          );
        }
        if (
          role &&
          ALLOWED_CHAT_ROLES.includes(role) &&
          typeof msg.content === 'string' &&
          msg.content.length <= 32_000
        ) {
          messages.push({ role, content: msg.content });
        }
      }
    }
  } else if (hasPrompt) {
    if (typeof input.prompt !== 'string' || input.prompt.trim().length === 0) {
      errors.push('prompt must be a non-empty string');
    } else if (input.prompt.length > 32_000) {
      errors.push('prompt must be at most 32000 characters');
    } else {
      messages.push({ role: 'user', content: input.prompt });
    }
  }

  const dlpMode =
    input.dlpMode !== undefined
      ? input.dlpMode
      : input.dlpPolicy !== undefined
        ? input.dlpPolicy
        : 'redact';
  if (typeof dlpMode !== 'string' || !ALLOWED_DLP_MODES.includes(dlpMode)) {
    errors.push(`dlpMode must be one of: ${ALLOWED_DLP_MODES.join(', ')}`);
  }

  const rawMaxTokens =
    input.maxTokens !== undefined
      ? input.maxTokens
      : input.max_tokens !== undefined
        ? input.max_tokens
        : 1024;
  let maxTokens = 1024;
  if (
    typeof rawMaxTokens !== 'number' ||
    !Number.isInteger(rawMaxTokens) ||
    rawMaxTokens < 1 ||
    rawMaxTokens > 128_000
  ) {
    errors.push('maxTokens must be an integer between 1 and 128000');
  } else {
    maxTokens = rawMaxTokens;
  }

  let title = '';
  if (input.title !== undefined) {
    if (typeof input.title !== 'string' || input.title.trim().length === 0) {
      errors.push('title must be a non-empty string');
    } else if (input.title.trim().length > 200) {
      errors.push('title must be at most 200 characters');
    } else {
      title = input.title.trim();
    }
  }

  const candidates =
    input.candidates !== undefined
      ? validateCandidates(input.candidates, errors)
      : DEFAULT_CANDIDATES.map((c) => ({ ...c }));

  const weights =
    input.weights !== undefined
      ? validateWeights(input.weights, errors)
      : { ...DEFAULT_WEIGHTS };

  let metadata = {};
  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      metadata = { ...input.metadata };
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title,
      messages,
      candidates,
      weights,
      dlpMode,
      maxTokens,
      metadata,
    },
  };
}

/**
 * Validate standalone DLP scan input for Feature R32-F10.
 * @param {{ text?: unknown, dlpMode?: unknown, dlpPolicy?: unknown }} input
 * @returns {{ ok: true, value: { text: string, dlpMode: 'redact' | 'block' } } | { ok: false, errors: string[] }}
 */
export function validateScanDlpF10Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  if (typeof input.text !== 'string') {
    errors.push('text must be a string');
  } else if (input.text.length > 64_000) {
    errors.push('text must be at most 64000 characters');
  }

  const dlpMode =
    input.dlpMode !== undefined
      ? input.dlpMode
      : input.dlpPolicy !== undefined
        ? input.dlpPolicy
        : 'redact';
  if (typeof dlpMode !== 'string' || !ALLOWED_DLP_MODES.includes(dlpMode)) {
    errors.push(`dlpMode must be one of: ${ALLOWED_DLP_MODES.join(', ')}`);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      text: input.text,
      dlpMode,
    },
  };
}
