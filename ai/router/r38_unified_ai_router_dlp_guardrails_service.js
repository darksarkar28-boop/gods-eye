import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  createCircuitBreaker,
  sha256Json,
} from '../../core/db/sqliteClient.js';
import { createF10Adapter } from './r38_unified_ai_router_dlp_guardrails_adapter.js';
import {
  DEFAULT_CANDIDATES,
  DEFAULT_WEIGHTS,
  F10_CONTRACT_ID,
  F10_CONTRACT_SCHEMA,
  F10_DLP_AUDIT_TABLE,
  F10_EVENT_TYPE,
  F10_FEATURE_ID,
  F10_ROUTE_SLUG,
  F10_TABLE_NAME,
  validateChatCompletionF10Input,
  validateCreateF10Input,
  validateScanDlpF10Input,
  validateUpdateF10Input,
} from './r38_unified_ai_router_dlp_guardrails_schema.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 30_000;

/**
 * Validate a numeric string using the Luhn checksum algorithm.
 * @param {string} digits
 * @returns {boolean}
 */
function passesLuhn(digits) {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let digit = Number(digits[i]);
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/**
 * Validate whether a matched candidate string is a credit card number
 * (13–19 digits passing Luhn OR grouped 4x4 with consistent space/hyphen separators).
 * @param {string} value
 * @returns {boolean}
 */
function isCreditCardCandidate(value) {
  const digits = value.replace(/[ -]/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  const isGrouped4x4 = /^\d{4}([ -])\d{4}\1\d{4}\1\d{4}$/.test(value);
  return passesLuhn(digits) || isGrouped4x4;
}

/**
 * Compute SHA-256 hex digest of UTF-8 text via node:crypto.
 * @param {string} text
 * @returns {string}
 */
function sha256Text(text) {
  return crypto
    .createHash('sha256')
    .update(typeof text === 'string' ? text : '', 'utf8')
    .digest('hex');
}

const DLP_RULES = Object.freeze([
  Object.freeze({
    type: 'pem_private_key',
    tokenType: 'PEM_PRIVATE_KEY',
    pattern:
      /-----BEGIN(?: [A-Z0-9]+)* PRIVATE KEY-----(?:[\s\S]*?-----END(?: [A-Z0-9]+)* PRIVATE KEY-----)?/g,
  }),
  Object.freeze({
    type: 'bearer_token',
    tokenType: 'BEARER_TOKEN',
    pattern: /\bBearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  }),
  Object.freeze({
    type: 'aws_access_key',
    tokenType: 'AWS_ACCESS_KEY',
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  }),
  Object.freeze({
    type: 'api_key',
    tokenType: 'API_KEY',
    pattern:
      /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{12,}|(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,})\b/g,
  }),
  Object.freeze({
    type: 'us_ssn',
    tokenType: 'SSN',
    pattern: /\b\d{3}-\d{2}-\d{4}\b/g,
  }),
  Object.freeze({
    type: 'email',
    tokenType: 'EMAIL',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  }),
  Object.freeze({
    type: 'credit_card',
    tokenType: 'CREDIT_CARD',
    pattern: /\b(?:\d[ -]?){12,18}\d\b/g,
    validator: isCreditCardCandidate,
  }),
]);

/**
 * Create a structured HTTP-aware domain error.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @param {Record<string, unknown>} [extra]
 * @returns {Error & { statusCode: number, code: string }}
 */
function createDomainError(message, statusCode, code, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  Object.assign(err, extra);
  return err;
}

/**
 * Scan input text for PII and secrets (US SSN, email, OpenAI/Stripe/Bearer API keys,
 * AWS Access Key IDs, credit card numbers, and PEM private key headers) and redact
 * matches using deterministic node:crypto SHA-256 tokens (`[REDACTED_<TYPE>_<12HEX>]`).
 * In fail-closed `block` mode, throws HTTP 422 `DLP_POLICY_BLOCKED` on any finding.
 *
 * @param {string} text
 * @param {{ mode?: 'redact' | 'block' }} [options]
 * @returns {{ mode: 'redact' | 'block', blocked: boolean, redactedText: string, findingCount: number, findingTypes: string[], findings: Array<{ type: string, token: string, sha256Prefix: string, start: number, end: number, length: number }> }}
 */
export function scanAndRedactDlp(text, { mode = 'redact' } = {}) {
  const source = typeof text === 'string' ? text : '';
  const rawMatches = [];

  for (const rule of DLP_RULES) {
    const regex = new RegExp(rule.pattern.source, rule.pattern.flags);
    let match = regex.exec(source);
    while (match !== null) {
      const value = match[0];
      if (!rule.validator || rule.validator(value)) {
        rawMatches.push({
          type: rule.type,
          tokenType: rule.tokenType,
          start: match.index,
          end: match.index + value.length,
          value,
        });
      }
      if (value.length === 0) {
        regex.lastIndex += 1;
      }
      match = regex.exec(source);
    }
  }

  rawMatches.sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start;
    return b.end - b.start - (a.end - a.start);
  });

  const nonOverlapping = [];
  let lastEnd = -1;
  for (const item of rawMatches) {
    if (item.start >= lastEnd) {
      nonOverlapping.push(item);
      lastEnd = item.end;
    }
  }

  const findings = [];
  let cursor = 0;
  let redactedText = '';

  for (const item of nonOverlapping) {
    const sha256Prefix = sha256Text(item.value).slice(0, 12);
    const token = `[REDACTED_${item.tokenType}_${sha256Prefix}]`;
    redactedText += source.slice(cursor, item.start) + token;
    cursor = item.end;
    findings.push({
      type: item.type,
      token,
      sha256Prefix,
      start: item.start,
      end: item.end,
      length: item.value.length,
    });
  }
  redactedText += source.slice(cursor);

  const findingTypes = Array.from(new Set(findings.map((f) => f.type)));

  if (findings.length > 0 && mode === 'block') {
    throw createDomainError(
      `DLP guardrail blocked request due to ${findings.length} sensitive finding(s): ${findingTypes.join(', ')}`,
      422,
      'DLP_POLICY_BLOCKED',
      {
        dlp: {
          mode,
          blocked: true,
          findingCount: findings.length,
          findingTypes,
          findings,
        },
      },
    );
  }

  return {
    mode,
    blocked: false,
    redactedText,
    findingCount: findings.length,
    findingTypes,
    findings,
  };
}

/**
 * Filter candidate models to the Pareto-optimal frontier over (cost, latencyMs, qualityScore).
 * A candidate `a` is dominated if another candidate `b` has:
 *   b.cost <= a.cost AND b.latencyMs <= a.latencyMs AND b.qualityScore >= a.qualityScore
 * with at least one strict improvement.
 *
 * @param {Array<{ id: string, model?: string, provider?: string, cost: number, latencyMs: number, qualityScore: number, available?: boolean }>} candidates
 * @returns {{ paretoFrontier: Array<{ id: string, model: string, provider: string, cost: number, latencyMs: number, qualityScore: number, available: boolean }>, dominatedIds: string[] }}
 */
export function computeParetoFrontier(candidates) {
  const pool =
    Array.isArray(candidates) && candidates.length > 0
      ? candidates
      : DEFAULT_CANDIDATES;
  const availablePool = pool.filter((c) => c.available !== false);
  const activePool = availablePool.length > 0 ? availablePool : pool;

  const paretoFrontier = [];
  const dominatedIds = [];

  for (let i = 0; i < activePool.length; i += 1) {
    const a = activePool[i];
    let isDominated = false;

    for (let j = 0; j < activePool.length; j += 1) {
      if (i === j) continue;
      const b = activePool[j];
      const noWorse =
        b.cost <= a.cost &&
        b.latencyMs <= a.latencyMs &&
        b.qualityScore >= a.qualityScore;
      const strictlyBetter =
        b.cost < a.cost ||
        b.latencyMs < a.latencyMs ||
        b.qualityScore > a.qualityScore;

      if (noWorse && strictlyBetter) {
        isDominated = true;
        break;
      }
    }

    if (isDominated) {
      dominatedIds.push(a.id);
    } else {
      paretoFrontier.push({
        id: a.id,
        model: a.model || a.id,
        provider: a.provider || 'openai',
        cost: a.cost,
        latencyMs: a.latencyMs,
        qualityScore: a.qualityScore,
        available: a.available !== false,
      });
    }
  }

  return { paretoFrontier, dominatedIds };
}

/**
 * Select the optimal model from the Pareto frontier using normalized caller weights.
 *
 * @param {Array<{ id: string, model?: string, provider?: string, cost: number, latencyMs: number, qualityScore: number, available?: boolean }>} candidates
 * @param {{ cost?: number, latency?: number, quality?: number }} [weights]
 */
export function selectOptimalParetoCandidate(
  candidates,
  weights = DEFAULT_WEIGHTS,
) {
  const { paretoFrontier, dominatedIds } = computeParetoFrontier(candidates);

  const wCost = Number.isFinite(weights?.cost)
    ? weights.cost
    : DEFAULT_WEIGHTS.cost;
  const wLatency = Number.isFinite(weights?.latency)
    ? weights.latency
    : DEFAULT_WEIGHTS.latency;
  const wQuality = Number.isFinite(weights?.quality)
    ? weights.quality
    : DEFAULT_WEIGHTS.quality;
  const weightSum = wCost + wLatency + wQuality || 1;
  const normalizedWeights = {
    cost: Number((wCost / weightSum).toFixed(6)),
    latency: Number((wLatency / weightSum).toFixed(6)),
    quality: Number((wQuality / weightSum).toFixed(6)),
  };

  const costs = paretoFrontier.map((c) => c.cost);
  const latencies = paretoFrontier.map((c) => c.latencyMs);
  const qualities = paretoFrontier.map((c) => c.qualityScore);

  const minCost = Math.min(...costs);
  const maxCost = Math.max(...costs);
  const minLatency = Math.min(...latencies);
  const maxLatency = Math.max(...latencies);
  const minQuality = Math.min(...qualities);
  const maxQuality = Math.max(...qualities);

  const scored = paretoFrontier.map((candidate) => {
    const costScore =
      maxCost === minCost
        ? 1
        : 1 - (candidate.cost - minCost) / (maxCost - minCost);
    const latencyScore =
      maxLatency === minLatency
        ? 1
        : 1 - (candidate.latencyMs - minLatency) / (maxLatency - minLatency);
    const qualityScore =
      maxQuality === minQuality
        ? 1
        : (candidate.qualityScore - minQuality) / (maxQuality - minQuality);

    const utilityScore = Number(
      (
        normalizedWeights.cost * costScore +
        normalizedWeights.latency * latencyScore +
        normalizedWeights.quality * qualityScore
      ).toFixed(6),
    );

    return {
      candidate,
      utilityScore,
      breakdown: {
        costScore: Number(costScore.toFixed(6)),
        latencyScore: Number(latencyScore.toFixed(6)),
        qualityScore: Number(qualityScore.toFixed(6)),
      },
    };
  });

  scored.sort((a, b) => {
    if (b.utilityScore !== a.utilityScore)
      return b.utilityScore - a.utilityScore;
    if (b.candidate.qualityScore !== a.candidate.qualityScore) {
      return b.candidate.qualityScore - a.candidate.qualityScore;
    }
    if (a.candidate.cost !== b.candidate.cost)
      return a.candidate.cost - b.candidate.cost;
    if (a.candidate.latencyMs !== b.candidate.latencyMs) {
      return a.candidate.latencyMs - b.candidate.latencyMs;
    }
    return a.candidate.id.localeCompare(b.candidate.id);
  });

  return {
    selected: scored[0].candidate,
    selectedScore: scored[0].utilityScore,
    paretoFrontier,
    dominatedIds,
    scores: scored.map((entry) => ({
      id: entry.candidate.id,
      utilityScore: entry.utilityScore,
      breakdown: entry.breakdown,
    })),
    weights: normalizedWeights,
  };
}

/**
 * Deterministic [SES-2] fallback model selector used when the primary router fails
 * or the sliding-window circuit breaker is OPEN.
 *
 * @param {Array<{ id: string, model?: string, provider?: string, cost: number, latencyMs: number, qualityScore: number, available?: boolean }>} candidates
 * @param {string} reason
 */
function buildSes2FallbackDecision(candidates, reason) {
  const { paretoFrontier, dominatedIds } = computeParetoFrontier(candidates);
  const sorted = [...paretoFrontier].sort((a, b) => {
    if (a.latencyMs !== b.latencyMs) return a.latencyMs - b.latencyMs;
    if (a.cost !== b.cost) return a.cost - b.cost;
    return a.id.localeCompare(b.id);
  });
  const fallbackModel = sorted[0] || {
    id: 'ses2-deterministic-local-v1',
    model: 'ses2-deterministic-local-v1',
    provider: 'local-fallback',
    cost: 0,
    latencyMs: 5,
    qualityScore: 0.7,
    available: true,
  };

  return {
    selected: fallbackModel,
    selectedScore: 0,
    paretoFrontier,
    dominatedIds,
    scores: [],
    weights: { ...DEFAULT_WEIGHTS },
    fallbackCode: 'SES-2',
    fallbackReason: reason,
  };
}

/**
 * Create the Feature R32-F10 service ("R38 Unified AI Router & DLP Guardrails").
 *
 * @param {{ db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF10Adapter> }} params
 */
export function createF10Service({ db, adapter } = {}) {
  const repo = adapter || createF10Adapter({ db });
  const circuitBreaker = createCircuitBreaker({
    failureThreshold: CIRCUIT_FAILURE_THRESHOLD,
    cooldownMs: CIRCUIT_COOLDOWN_MS,
  });

  return {
    featureId: F10_FEATURE_ID,
    routeSlug: F10_ROUTE_SLUG,
    eventType: F10_EVENT_TYPE,
    contractId: F10_CONTRACT_ID,
    contractSchema: F10_CONTRACT_SCHEMA,

    /**
     * Scan a prompt with DLP guardrails, persist the DLP audit event, route across
     * the Pareto frontier with sliding-window circuit breaker + [SES-2] deterministic
     * fallback, and persist the trace to SQLite.
     *
     * @param {{ tenantId: string, actorId?: string, input: unknown, idempotencyKey?: string, simulateFailure?: boolean }} params
     */
    async create({
      tenantId,
      actorId = 'system',
      input,
      idempotencyKey,
      simulateFailure = false,
    }) {
      const startedAt = performance.now();

      if (!tenantId || typeof tenantId !== 'string') {
        throw createDomainError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          repo.recordUsage({
            tenantId,
            actorId,
            action: 'create_idempotent_hit',
            units: 1,
            latencyMs: performance.now() - startedAt,
            fallbackUsed: Boolean(cached.fallbackUsed),
          });
          return { ...cached, idempotentReplay: true };
        }
      }

      const validation = validateCreateF10Input(input);
      if (!validation.ok) {
        throw createDomainError(
          `Validation failed: ${validation.errors.join('; ')}`,
          400,
          'VALIDATION_ERROR',
          { errors: validation.errors },
        );
      }

      const clean = validation.value;
      const promptSha256 = sha256Text(clean.prompt);

      // Fail-closed DLP scan runs before routing/circuit-breaker so 422 blocks are never masked.
      let dlp;
      try {
        dlp = scanAndRedactDlp(clean.prompt, { mode: clean.dlpMode });
      } catch (err) {
        const dlpAudit = repo.recordDlpAudit({
          tenantId,
          traceId: `blocked_${crypto.randomUUID()}`,
          actorId,
          dlpMode: clean.dlpMode,
          actionTaken: 'blocked',
          findingsCount: err.dlp?.findingCount ?? 0,
          findings: err.dlp?.findings ?? [],
          promptSha256,
        });
        err.dlpAudit = dlpAudit;
        repo.recordUsage({
          tenantId,
          actorId,
          action: 'create_dlp_blocked',
          units: 1,
          latencyMs: performance.now() - startedAt,
          fallbackUsed: false,
        });
        throw err;
      }

      const breakerOutcome = await circuitBreaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated AI router provider failure');
          }
          return selectOptimalParetoCandidate(clean.candidates, clean.weights);
        },
        async ({ reason }) =>
          buildSes2FallbackDecision(clean.candidates, reason),
      );

      const routing = breakerOutcome.data;
      const finalStatus = breakerOutcome.fallbackUsed
        ? 'degraded'
        : clean.status;

      const payload = {
        contract: {
          id: F10_CONTRACT_ID,
          schema: F10_CONTRACT_SCHEMA,
        },
        sanitizedPrompt: dlp.redactedText,
        dlpMode: clean.dlpMode,
        dlp: {
          mode: dlp.mode,
          blocked: dlp.blocked,
          findingCount: dlp.findingCount,
          findingTypes: dlp.findingTypes,
          findings: dlp.findings,
        },
        candidates: clean.candidates,
        weights: routing.weights,
        routing: {
          selectedModel: routing.selected,
          selectedScore: routing.selectedScore,
          paretoFrontier: routing.paretoFrontier,
          dominatedIds: routing.dominatedIds,
          scores: routing.scores,
          fallbackUsed: breakerOutcome.fallbackUsed,
          fallbackCode: routing.fallbackCode || null,
          fallbackReason: routing.fallbackReason || null,
          circuitState: breakerOutcome.circuitState,
        },
        metadata: clean.metadata,
      };

      const checksum = sha256Json({
        tenantId,
        title: clean.title,
        status: finalStatus,
        payload,
      });

      const { record, audit } = repo.create({
        tenantId,
        title: clean.title,
        status: finalStatus,
        payload,
        actorId,
        checksum,
      });

      const dlpAudit = repo.recordDlpAudit({
        tenantId,
        traceId: record.id,
        actorId,
        dlpMode: clean.dlpMode,
        actionTaken: dlp.findingCount > 0 ? 'redacted' : 'allowed',
        findingsCount: dlp.findingCount,
        findings: dlp.findings,
        promptSha256,
      });

      const latencyMs = performance.now() - startedAt;
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units: 1,
        latencyMs,
        fallbackUsed: breakerOutcome.fallbackUsed,
      });

      const response = {
        record,
        audit,
        dlpAudit,
        routing: payload.routing,
        dlp: payload.dlp,
        circuitState: breakerOutcome.circuitState,
        fallbackUsed: breakerOutcome.fallbackUsed,
        contract: F10_CONTRACT_SCHEMA,
        featureId: F10_FEATURE_ID,
      };

      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }

      return response;
    },

    /**
     * Route an OpenAI-compatible chat completion request under contract OWN-04
     * (`contracts.ai.router.openai.v1`) with fail-closed DLP guardrails, Pareto
     * optimal model selection, [SES-2] fallback, and full SQLite trace + DLP audit persistence.
     *
     * @param {{ tenantId: string, actorId?: string, input: unknown, simulateFailure?: boolean }} params
     */
    async routeChatCompletion({
      tenantId,
      actorId = 'system',
      input,
      simulateFailure = false,
    }) {
      const startedAt = performance.now();

      if (!tenantId || typeof tenantId !== 'string') {
        throw createDomainError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const validation = validateChatCompletionF10Input(input);
      if (!validation.ok) {
        throw createDomainError(
          `Validation failed: ${validation.errors.join('; ')}`,
          400,
          'VALIDATION_ERROR',
          { errors: validation.errors },
        );
      }

      const clean = validation.value;
      const combinedSourceText = clean.messages
        .map((m) => m.content)
        .join('\n');
      const promptSha256 = sha256Text(combinedSourceText);

      // Scan every message so findings across the full conversation are captured and audited.
      const redactedMessages = [];
      const aggregatedFindings = [];
      for (let i = 0; i < clean.messages.length; i += 1) {
        const msg = clean.messages[i];
        const scan = scanAndRedactDlp(msg.content, { mode: 'redact' });
        redactedMessages.push({
          role: msg.role,
          content: scan.redactedText,
        });
        for (const finding of scan.findings) {
          aggregatedFindings.push({
            ...finding,
            messageIndex: i,
            role: msg.role,
          });
        }
      }

      const findingTypes = Array.from(
        new Set(aggregatedFindings.map((f) => f.type)),
      );

      if (aggregatedFindings.length > 0 && clean.dlpMode === 'block') {
        const dlpAudit = repo.recordDlpAudit({
          tenantId,
          traceId: `blocked_${crypto.randomUUID()}`,
          actorId,
          dlpMode: clean.dlpMode,
          actionTaken: 'blocked',
          findingsCount: aggregatedFindings.length,
          findings: aggregatedFindings,
          promptSha256,
        });
        repo.recordUsage({
          tenantId,
          actorId,
          action: 'route_chat_completion_dlp_blocked',
          units: 1,
          latencyMs: performance.now() - startedAt,
          fallbackUsed: false,
        });
        throw createDomainError(
          `DLP guardrail blocked request due to ${aggregatedFindings.length} sensitive finding(s): ${findingTypes.join(', ')}`,
          422,
          'DLP_POLICY_BLOCKED',
          {
            dlp: {
              mode: clean.dlpMode,
              blocked: true,
              findingCount: aggregatedFindings.length,
              findingTypes,
              findings: aggregatedFindings,
            },
            dlpAudit,
          },
        );
      }

      const dlp = {
        mode: clean.dlpMode,
        blocked: false,
        findingCount: aggregatedFindings.length,
        findingTypes,
        findings: aggregatedFindings,
      };

      const breakerOutcome = await circuitBreaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated AI router provider failure');
          }
          return selectOptimalParetoCandidate(clean.candidates, clean.weights);
        },
        async ({ reason }) =>
          buildSes2FallbackDecision(clean.candidates, reason),
      );

      const routing = breakerOutcome.data;
      const finalStatus = breakerOutcome.fallbackUsed
        ? 'degraded'
        : 'completed';
      const combinedRedactedText = redactedMessages
        .map((m) => m.content)
        .join('\n');
      const lastMessageContent =
        redactedMessages[redactedMessages.length - 1]?.content || '';
      const title =
        clean.title ||
        `Chat Completion: ${lastMessageContent.trim().slice(0, 64) || 'empty'}`;

      const routerOverheadMs = Number(
        (performance.now() - startedAt).toFixed(3),
      );

      const payload = {
        contract: {
          id: F10_CONTRACT_ID,
          schema: F10_CONTRACT_SCHEMA,
        },
        sanitizedPrompt: combinedRedactedText,
        redactedMessages,
        maxTokens: clean.maxTokens,
        dlpMode: clean.dlpMode,
        dlp,
        candidates: clean.candidates,
        weights: routing.weights,
        routing: {
          selectedModel: routing.selected,
          selectedScore: routing.selectedScore,
          paretoFrontier: routing.paretoFrontier,
          dominatedIds: routing.dominatedIds,
          scores: routing.scores,
          fallbackUsed: breakerOutcome.fallbackUsed,
          fallbackCode: routing.fallbackCode || null,
          fallbackReason: routing.fallbackReason || null,
          circuitState: breakerOutcome.circuitState,
        },
        routerOverheadMs,
        metadata: clean.metadata,
      };

      const checksum = sha256Json({
        tenantId,
        title,
        status: finalStatus,
        payload,
      });

      const { record, audit } = repo.create({
        tenantId,
        title,
        status: finalStatus,
        payload,
        actorId,
        checksum,
      });

      const dlpAudit = repo.recordDlpAudit({
        tenantId,
        traceId: record.id,
        actorId,
        dlpMode: clean.dlpMode,
        actionTaken: dlp.findingCount > 0 ? 'redacted' : 'allowed',
        findingsCount: dlp.findingCount,
        findings: dlp.findings,
        promptSha256,
      });

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'route_chat_completion',
        units: 1,
        latencyMs: routerOverheadMs,
        fallbackUsed: breakerOutcome.fallbackUsed,
      });

      const promptTokens = Math.max(
        1,
        Math.ceil(combinedRedactedText.length / 4),
      );
      const completionContent = `[${routing.selected.model}] Routed ${redactedMessages.length} message(s) under ${F10_CONTRACT_SCHEMA}${breakerOutcome.fallbackUsed ? ' (SES-2 fallback)' : ''}`;
      const completionTokens = Math.min(
        clean.maxTokens,
        Math.max(1, Math.ceil(completionContent.length / 4)),
      );

      return {
        id: `chatcmpl_${record.id}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: routing.selected.model,
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: completionContent,
            },
            finish_reason: 'stop',
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
        },
        contract: F10_CONTRACT_SCHEMA,
        contractId: F10_CONTRACT_ID,
        featureId: F10_FEATURE_ID,
        traceId: record.id,
        selectedModel: routing.selected,
        paretoFrontier: routing.paretoFrontier,
        dominatedIds: routing.dominatedIds,
        routing: payload.routing,
        dlp,
        dlpAudit,
        redactedMessages,
        routerOverheadMs,
        fallbackUsed: breakerOutcome.fallbackUsed,
        circuitState: breakerOutcome.circuitState,
        cloudEvent: audit.envelope,
        audit,
        record,
      };
    },

    /**
     * Run a standalone DLP scan and persist the audit event to `gods_eye_dlp_audit_events_f10`.
     *
     * @param {{ tenantId: string, actorId?: string, text: string, dlpMode?: 'redact' | 'block' }} params
     */
    async scanDlp({ tenantId, actorId = 'system', text, dlpMode = 'redact' }) {
      const startedAt = performance.now();

      if (!tenantId || typeof tenantId !== 'string') {
        throw createDomainError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const validation = validateScanDlpF10Input({ text, dlpMode });
      if (!validation.ok) {
        throw createDomainError(
          `Validation failed: ${validation.errors.join('; ')}`,
          400,
          'VALIDATION_ERROR',
          { errors: validation.errors },
        );
      }

      const clean = validation.value;
      const promptSha256 = sha256Text(clean.text);

      let dlp;
      try {
        dlp = scanAndRedactDlp(clean.text, { mode: clean.dlpMode });
      } catch (err) {
        const dlpAudit = repo.recordDlpAudit({
          tenantId,
          traceId: `scan_${crypto.randomUUID()}`,
          actorId,
          dlpMode: clean.dlpMode,
          actionTaken: 'blocked',
          findingsCount: err.dlp?.findingCount ?? 0,
          findings: err.dlp?.findings ?? [],
          promptSha256,
        });
        err.dlpAudit = dlpAudit;
        repo.recordUsage({
          tenantId,
          actorId,
          action: 'scan_dlp_blocked',
          units: 1,
          latencyMs: performance.now() - startedAt,
          fallbackUsed: false,
        });
        throw err;
      }

      const actionTaken = dlp.findingCount > 0 ? 'redacted' : 'allowed';
      const auditEvent = repo.recordDlpAudit({
        tenantId,
        traceId: `scan_${crypto.randomUUID()}`,
        actorId,
        dlpMode: clean.dlpMode,
        actionTaken,
        findingsCount: dlp.findingCount,
        findings: dlp.findings,
        promptSha256,
      });

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'scan_dlp',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });

      return {
        ...dlp,
        actionTaken,
        promptSha256,
        auditEvent,
      };
    },

    /**
     * List persisted DLP audit trail entries for a tenant from `gods_eye_dlp_audit_events_f10`.
     *
     * @param {{ tenantId: string, limit?: number }} params
     */
    async listDlpAudit({ tenantId, limit = 50 }) {
      const startedAt = performance.now();

      if (!tenantId || typeof tenantId !== 'string') {
        throw createDomainError(
          'tenantId is required',
          400,
          'VALIDATION_ERROR',
        );
      }

      const events = repo.listDlpAudit({ tenantId, limit });
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'list_dlp_audit',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });
      return events;
    },

    /**
     * List AI routing traces for a tenant.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    async list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const startedAt = performance.now();
      const result = repo.list({ tenantId, status, limit, offset });
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'list',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });
      return result;
    },

    /**
     * Fetch a single AI routing trace by ID scoped to tenantId.
     * @param {{ tenantId: string, id: string }} params
     */
    async getById({ tenantId, id }) {
      const startedAt = performance.now();
      const record = repo.getById({ tenantId, id });
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'getById',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });
      return record;
    },

    /**
     * Update an existing AI routing trace with optimistic version locking,
     * re-running DLP scanning (persisting DLP audit events) and Pareto model
     * selection when inputs change.
     *
     * @param {{ tenantId: string, actorId?: string, id: string, expectedVersion?: number, input: unknown }} params
     */
    async update({ tenantId, actorId = 'system', id, expectedVersion, input }) {
      const startedAt = performance.now();

      const validation = validateUpdateF10Input(input);
      if (!validation.ok) {
        throw createDomainError(
          `Validation failed: ${validation.errors.join('; ')}`,
          400,
          'VALIDATION_ERROR',
          { errors: validation.errors },
        );
      }

      const existing = repo.getById({ tenantId, id });
      if (!existing) {
        throw createDomainError(`Entity not found: ${id}`, 404, 'NOT_FOUND');
      }

      const patch = validation.value;
      const prevPayload = existing.payload || {};

      const nextDlpMode = patch.dlpMode ?? prevPayload.dlpMode ?? 'redact';
      const nextPromptSource =
        patch.prompt !== undefined
          ? patch.prompt
          : prevPayload.sanitizedPrompt || '';

      let nextDlp = prevPayload.dlp;
      let nextSanitizedPrompt = prevPayload.sanitizedPrompt || '';
      if (patch.prompt !== undefined || patch.dlpMode !== undefined) {
        const promptSha256 = sha256Text(nextPromptSource);
        try {
          const scanned = scanAndRedactDlp(nextPromptSource, {
            mode: nextDlpMode,
          });
          nextSanitizedPrompt = scanned.redactedText;
          nextDlp = {
            mode: scanned.mode,
            blocked: scanned.blocked,
            findingCount: scanned.findingCount,
            findingTypes: scanned.findingTypes,
            findings: scanned.findings,
          };
          repo.recordDlpAudit({
            tenantId,
            traceId: id,
            actorId,
            dlpMode: nextDlpMode,
            actionTaken: scanned.findingCount > 0 ? 'redacted' : 'allowed',
            findingsCount: scanned.findingCount,
            findings: scanned.findings,
            promptSha256,
          });
        } catch (err) {
          const dlpAudit = repo.recordDlpAudit({
            tenantId,
            traceId: id,
            actorId,
            dlpMode: nextDlpMode,
            actionTaken: 'blocked',
            findingsCount: err.dlp?.findingCount ?? 0,
            findings: err.dlp?.findings ?? [],
            promptSha256,
          });
          err.dlpAudit = dlpAudit;
          repo.recordUsage({
            tenantId,
            actorId,
            action: 'update_dlp_blocked',
            units: 1,
            latencyMs: performance.now() - startedAt,
            fallbackUsed: false,
          });
          throw err;
        }
      }

      const nextCandidates =
        patch.candidates ?? prevPayload.candidates ?? DEFAULT_CANDIDATES;
      const nextWeights =
        patch.weights ?? prevPayload.weights ?? DEFAULT_WEIGHTS;

      let nextRouting = prevPayload.routing;
      if (patch.candidates !== undefined || patch.weights !== undefined) {
        const decision = selectOptimalParetoCandidate(
          nextCandidates,
          nextWeights,
        );
        nextRouting = {
          selectedModel: decision.selected,
          selectedScore: decision.selectedScore,
          paretoFrontier: decision.paretoFrontier,
          dominatedIds: decision.dominatedIds,
          scores: decision.scores,
          fallbackUsed: false,
          fallbackCode: null,
          fallbackReason: null,
          circuitState: circuitBreaker.getState(),
        };
      }

      const nextPayload = {
        ...prevPayload,
        contract: {
          id: F10_CONTRACT_ID,
          schema: F10_CONTRACT_SCHEMA,
        },
        sanitizedPrompt: nextSanitizedPrompt,
        dlpMode: nextDlpMode,
        dlp: nextDlp,
        candidates: nextCandidates,
        weights: nextWeights,
        routing: nextRouting,
        metadata:
          patch.metadata !== undefined
            ? { ...(prevPayload.metadata || {}), ...patch.metadata }
            : prevPayload.metadata || {},
      };

      const nextTitle =
        patch.title !== undefined ? patch.title : existing.title;
      const nextStatus =
        patch.status !== undefined ? patch.status : existing.status;

      const checksum = sha256Json({
        id,
        tenantId,
        title: nextTitle,
        status: nextStatus,
        version: existing.version + 1,
        payload: nextPayload,
      });

      const updated = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: nextTitle,
        status: nextStatus,
        payload: nextPayload,
        actorId,
        checksum,
      });

      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });

      return updated;
    },

    /**
     * Delete an AI routing trace by ID scoped to tenantId.
     * @param {{ tenantId: string, actorId?: string, id: string }} params
     */
    async delete({ tenantId, actorId = 'system', id }) {
      const startedAt = performance.now();
      const result = repo.delete({ tenantId, id, actorId });
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });
      return result;
    },

    /**
     * Retrieve live telemetry, usage ledger aggregates, DLP audit count, and
     * circuit breaker state for Feature R32-F10 scoped to tenantId.
     * @param {{ tenantId: string }} params
     */
    async getTelemetry({ tenantId }) {
      const startedAt = performance.now();
      const usage = repo.getUsageSummary({ tenantId });
      const { total: totalTraces } = repo.list({
        tenantId,
        limit: 1,
        offset: 0,
      });
      const auditEvents = repo.listAuditEvents({ tenantId });
      const dlpAuditEvents = repo.listDlpAudit({ tenantId, limit: 200 });

      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'getTelemetry',
        units: 1,
        latencyMs: performance.now() - startedAt,
        fallbackUsed: false,
      });

      return {
        featureId: F10_FEATURE_ID,
        routeSlug: F10_ROUTE_SLUG,
        eventType: F10_EVENT_TYPE,
        tableName: F10_TABLE_NAME,
        dlpAuditTableName: F10_DLP_AUDIT_TABLE,
        contractId: F10_CONTRACT_ID,
        contractSchema: F10_CONTRACT_SCHEMA,
        circuitBreaker: {
          state: circuitBreaker.getState(),
          failureThreshold: CIRCUIT_FAILURE_THRESHOLD,
          cooldownMs: CIRCUIT_COOLDOWN_MS,
        },
        usage,
        totalTraces,
        auditEventCount: auditEvents.length,
        dlpAuditEventCount: dlpAuditEvents.length,
        measuredAt: new Date().toISOString(),
      };
    },
  };
}
