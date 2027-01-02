/**
 * Domain service for Feature R32-F05: OSINT Entity & Sanctions Graph (R42).
 * Implements Kahn's topological DAG rule evaluator (422 CYCLE_DETECTED),
 * directed ownership/control sanctions risk propagation, fail-closed boundary
 * enforcement, Ed25519 cryptographic signing/verification, and [SES-2] fallback.
 * @module core/osint/osint_entity_sanctions_graph_r42_service
 */

import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createCircuitBreaker, sha256Json } from '../db/sqliteClient.js';
import { createF05Adapter } from './osint_entity_sanctions_graph_r42_adapter.js';
import {
  F05_EVENT_TYPE,
  F05_FEATURE_ID,
  F05_ROUTE_SLUG,
  validateCreateF05Input,
  validateUpdateF05Input,
} from './osint_entity_sanctions_graph_r42_schema.js';

/**
 * Normalize a raw numeric weight (either 0..1 or 0..100) into [0, 1].
 * @param {number} value
 * @returns {number}
 */
function normalizeUnitScore(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  const scaled = value > 1 ? value / 100 : value;
  return Math.min(1, Math.max(0, scaled));
}

/**
 * Map a normalized [0, 1] risk score to a discrete risk tier.
 * @param {number} score
 * @returns {'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW'}
 */
function classifyRiskTier(score) {
  if (score >= 0.8) return 'CRITICAL';
  if (score >= 0.6) return 'HIGH';
  if (score >= 0.3) return 'MEDIUM';
  return 'LOW';
}

/**
 * Create a structured domain error with HTTP statusCode and machine code.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 * @param {unknown} [details]
 * @returns {Error & { statusCode: number, code: string, details?: unknown }}
 */
function createDomainError(message, statusCode, code, details) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  if (details !== undefined) {
    err.details = details;
  }
  return err;
}

/**
 * Compute topological ordering of rule nodes using Kahn's algorithm.
 * Rejects cyclic rule graphs with HTTP 422 CYCLE_DETECTED.
 * Tracks unknown dependencies for fail-closed boundary enforcement.
 * @param {Array<{ id: string, dependsOn: string[], threshold: number, verified?: boolean }>} rules
 * @returns {{
 *   topologicalOrder: string[],
 *   ruleById: Map<string, object>,
 *   unknownDependenciesByRule: Map<string, string[]>,
 * }}
 */
export function sortRulesKahnDag(rules) {
  const ruleById = new Map();
  for (const rule of rules) {
    ruleById.set(rule.id, rule);
  }

  const inDegree = new Map();
  const dependents = new Map();
  const unknownDependenciesByRule = new Map();

  for (const rule of rules) {
    inDegree.set(rule.id, 0);
    dependents.set(rule.id, []);
    unknownDependenciesByRule.set(rule.id, []);
  }

  for (const rule of rules) {
    const seenDeps = new Set();
    for (const depId of rule.dependsOn || []) {
      if (seenDeps.has(depId)) continue;
      seenDeps.add(depId);

      if (!ruleById.has(depId)) {
        unknownDependenciesByRule.get(rule.id).push(depId);
        continue;
      }

      if (depId === rule.id) {
        throw createDomainError(
          `Cyclic rule graph detected: self-dependency on rule "${rule.id}"`,
          422,
          'CYCLE_DETECTED',
          { cycleNodes: [rule.id] },
        );
      }

      dependents.get(depId).push(rule.id);
      inDegree.set(rule.id, inDegree.get(rule.id) + 1);
    }
  }

  const queue = [];
  for (const rule of rules) {
    if (inDegree.get(rule.id) === 0) {
      queue.push(rule.id);
    }
  }

  const topologicalOrder = [];
  let head = 0;
  while (head < queue.length) {
    const currentId = queue[head];
    head += 1;
    topologicalOrder.push(currentId);

    for (const nextId of dependents.get(currentId)) {
      const nextDegree = inDegree.get(nextId) - 1;
      inDegree.set(nextId, nextDegree);
      if (nextDegree === 0) {
        queue.push(nextId);
      }
    }
  }

  if (topologicalOrder.length !== rules.length) {
    const cycleNodes = rules
      .filter((r) => inDegree.get(r.id) > 0)
      .map((r) => r.id);
    throw createDomainError(
      `Cyclic rule graph detected involving rules: ${cycleNodes.join(', ')}`,
      422,
      'CYCLE_DETECTED',
      { cycleNodes },
    );
  }

  return {
    topologicalOrder,
    ruleById,
    unknownDependenciesByRule,
  };
}

/**
 * Score entity and sanctions risk across nodes and directed ownership/control edges.
 * @param {Array<{ id: string, name: string, type: string, sanctioned: boolean, riskWeight: number }>} entities
 * @param {Array<{ from: string, to: string, relation: string, weight: number }>} edges
 * @returns {{
 *   aggregateRiskScore: number,
 *   maxEntityRisk: number,
 *   riskTier: string,
 *   sanctionedEntityCount: number,
 *   exposedEntityCount: number,
 *   danglingEdges: Array<{ from: string, to: string, relation: string }>,
 *   entityScores: Array<{
 *     id: string,
 *     name: string,
 *     type: string,
 *     sanctioned: boolean,
 *     directRisk: number,
 *     propagatedRisk: number,
 *     compositeRisk: number,
 *     riskTier: string,
 *   }>,
 * }}
 */
export function scoreSanctionsGraph(entities, edges) {
  const entityMap = new Map();
  const directRiskMap = new Map();
  const currentRiskMap = new Map();

  for (const entity of entities) {
    entityMap.set(entity.id, entity);
    const normalized = normalizeUnitScore(entity.riskWeight);
    const direct = entity.sanctioned ? Math.max(normalized, 0.85) : normalized;
    directRiskMap.set(entity.id, direct);
    currentRiskMap.set(entity.id, direct);
  }

  const validEdges = [];
  const danglingEdges = [];
  for (const edge of edges) {
    if (!entityMap.has(edge.from) || !entityMap.has(edge.to)) {
      danglingEdges.push({
        from: edge.from,
        to: edge.to,
        relation: edge.relation,
      });
      continue;
    }
    validEdges.push({
      ...edge,
      normalizedWeight: normalizeUnitScore(edge.weight),
    });
  }

  const FORWARD_DAMPING = 0.65;
  const REVERSE_EXPOSURE_DAMPING = 0.45;
  const MAX_ITERATIONS = 5;

  for (let iter = 0; iter < MAX_ITERATIONS; iter += 1) {
    let maxDelta = 0;
    const nextRiskMap = new Map(currentRiskMap);

    for (const edge of validEdges) {
      const fromRisk = currentRiskMap.get(edge.from) || 0;
      const toRisk = currentRiskMap.get(edge.to) || 0;

      const forwardCandidate = Math.min(
        1,
        fromRisk * edge.normalizedWeight * FORWARD_DAMPING,
      );
      if (forwardCandidate > (nextRiskMap.get(edge.to) || 0)) {
        const delta = forwardCandidate - (nextRiskMap.get(edge.to) || 0);
        if (delta > maxDelta) maxDelta = delta;
        nextRiskMap.set(edge.to, forwardCandidate);
      }

      const reverseCandidate = Math.min(
        1,
        toRisk * edge.normalizedWeight * REVERSE_EXPOSURE_DAMPING,
      );
      if (reverseCandidate > (nextRiskMap.get(edge.from) || 0)) {
        const delta = reverseCandidate - (nextRiskMap.get(edge.from) || 0);
        if (delta > maxDelta) maxDelta = delta;
        nextRiskMap.set(edge.from, reverseCandidate);
      }
    }

    for (const [id, score] of nextRiskMap.entries()) {
      currentRiskMap.set(id, score);
    }
    if (maxDelta < 0.0001) break;
  }

  const entityScores = entities.map((entity) => {
    const directRisk = Number((directRiskMap.get(entity.id) || 0).toFixed(4));
    const compositeRisk = Number(
      (currentRiskMap.get(entity.id) || 0).toFixed(4),
    );
    const propagatedRisk = Number(
      Math.max(0, compositeRisk - directRisk).toFixed(4),
    );
    return {
      id: entity.id,
      name: entity.name,
      type: entity.type,
      sanctioned: entity.sanctioned,
      directRisk,
      propagatedRisk,
      compositeRisk,
      riskTier: classifyRiskTier(compositeRisk),
    };
  });

  const sanctionedEntityCount = entityScores.filter((e) => e.sanctioned).length;
  const exposedEntityCount = entityScores.filter(
    (e) => !e.sanctioned && e.propagatedRisk > 0,
  ).length;
  const maxEntityRisk =
    entityScores.length > 0
      ? Math.max(...entityScores.map((e) => e.compositeRisk))
      : 0;
  const avgEntityRisk =
    entityScores.length > 0
      ? entityScores.reduce((acc, e) => acc + e.compositeRisk, 0) /
        entityScores.length
      : 0;

  const aggregateRiskScore = Number(
    Math.min(1, 0.6 * maxEntityRisk + 0.4 * avgEntityRisk).toFixed(4),
  );

  return {
    aggregateRiskScore,
    maxEntityRisk: Number(maxEntityRisk.toFixed(4)),
    riskTier: classifyRiskTier(aggregateRiskScore),
    sanctionedEntityCount,
    exposedEntityCount,
    danglingEdges,
    entityScores,
  };
}

/**
 * Evaluate sorted DAG rules with fail-closed boundary enforcement.
 * Unknown dependency nodes or unverified rule nodes fail closed.
 * @param {Array<{ id: string, dependsOn: string[], threshold: number, verified?: boolean }>} rules
 * @param {{ aggregateRiskScore: number, danglingEdges: Array<object> }} graphRisk
 * @returns {{
 *   topologicalOrder: string[],
 *   boundaryDecision: 'ALLOW' | 'BLOCK' | 'FAIL_CLOSED',
 *   failClosed: boolean,
 *   failClosedRuleIds: string[],
 *   triggeredRuleIds: string[],
 *   results: Array<{
 *     id: string,
 *     threshold: number,
 *     normalizedThreshold: number,
 *     passed: boolean,
 *     triggered: boolean,
 *     failClosed: boolean,
 *     decision: 'ALLOW' | 'BLOCK' | 'FAIL_CLOSED',
 *     reason: string,
 *   }>,
 * }}
 */
export function evaluateRulesDag(rules, graphRisk) {
  const { topologicalOrder, ruleById, unknownDependenciesByRule } =
    sortRulesKahnDag(rules);

  const resultById = new Map();
  const results = [];
  const failClosedRuleIds = [];
  const triggeredRuleIds = [];

  for (const ruleId of topologicalOrder) {
    const rule = ruleById.get(ruleId);
    const unknownDeps = unknownDependenciesByRule.get(ruleId) || [];
    const normalizedThreshold = normalizeUnitScore(rule.threshold);

    let upstreamFailClosed = false;
    for (const depId of rule.dependsOn || []) {
      const depResult = resultById.get(depId);
      if (depResult && depResult.failClosed) {
        upstreamFailClosed = true;
        break;
      }
    }

    let entry;
    if (unknownDeps.length > 0) {
      entry = {
        id: rule.id,
        threshold: rule.threshold,
        normalizedThreshold,
        passed: false,
        triggered: true,
        failClosed: true,
        decision: 'FAIL_CLOSED',
        reason: `UNKNOWN_DEPENDENCY_NODE:${unknownDeps.join(',')}`,
      };
    } else if (rule.verified === false) {
      entry = {
        id: rule.id,
        threshold: rule.threshold,
        normalizedThreshold,
        passed: false,
        triggered: true,
        failClosed: true,
        decision: 'FAIL_CLOSED',
        reason: 'UNVERIFIED_RULE_NODE',
      };
    } else if (upstreamFailClosed) {
      entry = {
        id: rule.id,
        threshold: rule.threshold,
        normalizedThreshold,
        passed: false,
        triggered: true,
        failClosed: true,
        decision: 'FAIL_CLOSED',
        reason: 'UPSTREAM_FAIL_CLOSED',
      };
    } else if (graphRisk.aggregateRiskScore >= normalizedThreshold) {
      entry = {
        id: rule.id,
        threshold: rule.threshold,
        normalizedThreshold,
        passed: false,
        triggered: true,
        failClosed: false,
        decision: 'BLOCK',
        reason: 'RISK_THRESHOLD_EXCEEDED',
      };
    } else {
      entry = {
        id: rule.id,
        threshold: rule.threshold,
        normalizedThreshold,
        passed: true,
        triggered: false,
        failClosed: false,
        decision: 'ALLOW',
        reason: 'WITHIN_THRESHOLD',
      };
    }

    resultById.set(rule.id, entry);
    results.push(entry);
    if (entry.failClosed) failClosedRuleIds.push(rule.id);
    if (entry.triggered) triggeredRuleIds.push(rule.id);
  }

  const hasDanglingEdges =
    Array.isArray(graphRisk.danglingEdges) &&
    graphRisk.danglingEdges.length > 0;
  const failClosed = failClosedRuleIds.length > 0 || hasDanglingEdges;

  let boundaryDecision = 'ALLOW';
  if (failClosed) {
    boundaryDecision = 'FAIL_CLOSED';
  } else if (triggeredRuleIds.length > 0) {
    boundaryDecision = 'BLOCK';
  }

  return {
    topologicalOrder,
    boundaryDecision,
    failClosed,
    failClosedRuleIds,
    triggeredRuleIds,
    results,
  };
}

/**
 * Verify a real Ed25519 signature over a payload SHA-256 hex digest.
 * @param {{ payloadDigest: string, signatureBase64: string, publicKeyPem: string }} params
 * @returns {{ valid: boolean, algorithm: 'ed25519', payloadDigest: string, reason?: string }}
 */
export function verifyEd25519DigestSignature({
  payloadDigest,
  signatureBase64,
  publicKeyPem,
}) {
  if (
    typeof payloadDigest !== 'string' ||
    !payloadDigest.trim() ||
    typeof signatureBase64 !== 'string' ||
    !signatureBase64.trim() ||
    typeof publicKeyPem !== 'string' ||
    !publicKeyPem.trim()
  ) {
    return {
      valid: false,
      algorithm: 'ed25519',
      payloadDigest: String(payloadDigest || ''),
      reason: 'MISSING_SIGNATURE_PARAMETERS',
    };
  }

  try {
    const publicKey = crypto.createPublicKey(publicKeyPem);
    const valid = crypto.verify(
      null,
      Buffer.from(payloadDigest, 'utf8'),
      publicKey,
      Buffer.from(signatureBase64, 'base64'),
    );
    return {
      valid: Boolean(valid),
      algorithm: 'ed25519',
      payloadDigest,
    };
  } catch (err) {
    return {
      valid: false,
      algorithm: 'ed25519',
      payloadDigest,
      reason: err?.message || 'SIGNATURE_VERIFICATION_ERROR',
    };
  }
}

/**
 * Create the Feature R32-F05 OSINT Entity & Sanctions Graph (R42) service.
 * @param {{
 *   db?: import('node:sqlite').DatabaseSync,
 *   adapter?: ReturnType<typeof createF05Adapter>,
 *   keyPair?: { publicKey: crypto.KeyObject | string, privateKey: crypto.KeyObject | string },
 * }} [options]
 */
export function createF05Service({ db, adapter, keyPair } = {}) {
  const repo = adapter || createF05Adapter({ db });
  const breaker = createCircuitBreaker({
    failureThreshold: 3,
    cooldownMs: 5_000,
  });

  if (!keyPair)
    throw createDomainError(
      'Graph signing unavailable',
      503,
      'SIGNING_UNAVAILABLE',
    );
  const resolvedKeyPair = keyPair;
  const privateKey =
    typeof resolvedKeyPair.privateKey === 'string'
      ? crypto.createPrivateKey(resolvedKeyPair.privateKey)
      : resolvedKeyPair.privateKey;
  const publicKey =
    typeof resolvedKeyPair.publicKey === 'string'
      ? crypto.createPublicKey(resolvedKeyPair.publicKey)
      : resolvedKeyPair.publicKey;
  const publicKeyPem = publicKey
    .export({ type: 'spki', format: 'pem' })
    .toString();

  /**
   * Sign a canonical evaluation payload with Ed25519 over its SHA-256 digest.
   * @param {object} canonicalPayload
   */
  function signPayload(canonicalPayload) {
    const payloadDigest = sha256Json(canonicalPayload);
    const signatureBase64 = crypto
      .sign(null, Buffer.from(payloadDigest, 'utf8'), privateKey)
      .toString('base64');
    return {
      payloadDigest,
      signature: {
        algorithm: 'ed25519',
        payloadDigest,
        signatureBase64,
        publicKeyPem,
      },
    };
  }

  /**
   * Build deterministic [SES-2] fallback evaluation when primary graph evaluation fails.
   * @param {{ tenantId: string, title: string, entities: Array<object>, edges: Array<object>, rules: Array<object>, metadata: object, reason: string }} params
   */
  function buildSes2Fallback({
    tenantId,
    title,
    entities,
    edges,
    rules,
    metadata,
    reason,
  }) {
    const entityScores = entities.map((entity) => {
      const compositeRisk = entity.sanctioned ? 1 : 0.5;
      return {
        id: entity.id,
        name: entity.name,
        type: entity.type,
        sanctioned: entity.sanctioned,
        directRisk: compositeRisk,
        propagatedRisk: 0,
        compositeRisk,
        riskTier: classifyRiskTier(compositeRisk),
      };
    });

    const sanctionedEntityCount = entityScores.filter(
      (e) => e.sanctioned,
    ).length;
    const aggregateRiskScore =
      sanctionedEntityCount > 0 ? 1 : entityScores.length > 0 ? 0.5 : 0;

    const graphRisk = {
      aggregateRiskScore,
      maxEntityRisk: aggregateRiskScore,
      riskTier: classifyRiskTier(aggregateRiskScore),
      sanctionedEntityCount,
      exposedEntityCount: 0,
      danglingEdges: [],
      entityScores,
    };

    const ruleEvaluation = {
      topologicalOrder: rules.map((r) => r.id),
      boundaryDecision: 'FAIL_CLOSED',
      failClosed: true,
      failClosedRuleIds: rules.map((r) => r.id),
      triggeredRuleIds: rules.map((r) => r.id),
      results: rules.map((r) => ({
        id: r.id,
        threshold: r.threshold,
        normalizedThreshold: normalizeUnitScore(r.threshold),
        passed: false,
        triggered: true,
        failClosed: true,
        decision: 'FAIL_CLOSED',
        reason: 'SES-2_DETERMINISTIC_FALLBACK',
      })),
    };

    const canonical = {
      tenantId,
      title,
      entities,
      edges,
      rules,
      metadata,
      graphRisk,
      ruleEvaluation,
      fallbackCode: 'SES-2',
      fallbackReason: reason,
    };
    const { payloadDigest, signature } = signPayload(canonical);

    return {
      degraded: true,
      fallbackCode: 'SES-2',
      fallbackReason: reason,
      graphRisk,
      ruleEvaluation,
      payloadDigest,
      signature,
    };
  }

  return {
    featureId: F05_FEATURE_ID,
    routeSlug: F05_ROUTE_SLUG,
    eventType: F05_EVENT_TYPE,

    /**
     * Create and evaluate a new OSINT Entity & Sanctions Graph record.
     * @param {{ tenantId: string, actorId: string, input: object, idempotencyKey?: string, simulateFailure?: boolean }} params
     */
    async create({
      tenantId,
      actorId,
      input,
      idempotencyKey,
      simulateFailure = false,
    }) {
      const startTime = performance.now();

      if (idempotencyKey) {
        const cached = repo.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          const latencyMs = performance.now() - startTime;
          repo.recordUsage({
            tenantId,
            actorId,
            action: 'create_idempotent_replay',
            units: 1,
            latencyMs,
            fallbackUsed: Boolean(cached.fallbackUsed),
          });
          return {
            ...cached,
            idempotentReplay: true,
            latencyMs: Number(latencyMs.toFixed(3)),
          };
        }
      }

      const validation = validateCreateF05Input(input);
      if (!validation.ok) {
        throw createDomainError(
          `Invalid R32-F05 create input: ${validation.errors.join('; ')}`,
          400,
          'VALIDATION_ERROR',
          { errors: validation.errors },
        );
      }

      const { title, status, edges, rules } = validation.value;
      const { entities, metadata } = screenEntities(
        validation.value.entities,
        validation.value.metadata,
      );

      // Enforce Kahn's DAG acyclicity strictly before circuit breaker so cycles always return 422 CYCLE_DETECTED.
      sortRulesKahnDag(rules);

      const execution = await breaker.execute(
        async () => {
          if (simulateFailure) {
            throw new Error('Simulated OSINT graph enrichment failure');
          }
          const graphRisk = scoreSanctionsGraph(entities, edges);
          const ruleEvaluation = evaluateRulesDag(rules, graphRisk);
          const canonical = {
            tenantId,
            title,
            entities,
            edges,
            rules,
            metadata,
            graphRisk,
            ruleEvaluation,
          };
          const { payloadDigest, signature } = signPayload(canonical);
          return {
            degraded: false,
            fallbackCode: null,
            fallbackReason: null,
            graphRisk,
            ruleEvaluation,
            payloadDigest,
            signature,
          };
        },
        async ({ reason }) =>
          buildSes2Fallback({
            tenantId,
            title,
            entities,
            edges,
            rules,
            metadata,
            reason,
          }),
      );

      const evaluation = execution.data;
      const persistedStatus = execution.fallbackUsed
        ? 'degraded'
        : evaluation.ruleEvaluation.failClosed
          ? 'flagged'
          : status;

      const payload = {
        entities,
        edges,
        rules,
        metadata,
        graphRisk: evaluation.graphRisk,
        ruleEvaluation: evaluation.ruleEvaluation,
        signature: evaluation.signature,
        degraded: evaluation.degraded,
        fallbackCode: evaluation.fallbackCode,
        fallbackReason: evaluation.fallbackReason,
      };

      const { record, audit } = repo.create({
        tenantId,
        title,
        status: persistedStatus,
        payload,
        actorId,
        checksum: evaluation.payloadDigest,
      });

      const latencyMs = Number((performance.now() - startTime).toFixed(3));
      const units = Math.max(1, entities.length + edges.length + rules.length);
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'create',
        units,
        latencyMs,
        fallbackUsed: execution.fallbackUsed,
      });

      const response = {
        record,
        audit,
        evaluation,
        signature: evaluation.signature,
        fallbackUsed: execution.fallbackUsed,
        circuitState: execution.circuitState,
        latencyMs,
      };

      if (idempotencyKey) {
        repo.saveIdempotent({ tenantId, idempotencyKey, response });
      }

      return response;
    },

    /**
     * List persisted R32-F05 records scoped strictly by tenantId.
     * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
     */
    async list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const startTime = performance.now();
      const result = repo.list({ tenantId, status, limit, offset });
      const latencyMs = Number((performance.now() - startTime).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'list',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return {
        ...result,
        latencyMs,
      };
    },

    /**
     * Fetch a single R32-F05 record by ID, strictly scoped by tenantId.
     * @param {{ tenantId: string, id: string }} params
     */
    async getById({ tenantId, id }) {
      const startTime = performance.now();
      const record = repo.getById({ tenantId, id });
      const latencyMs = Number((performance.now() - startTime).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'get_by_id',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return record;
    },

    /**
     * Update an existing R32-F05 record with optimistic locking and re-evaluation.
     * @param {{ tenantId: string, actorId: string, id: string, expectedVersion?: number, input: object }} params
     */
    async update({ tenantId, actorId, id, expectedVersion, input }) {
      const startTime = performance.now();

      const validation = validateUpdateF05Input(input);
      if (!validation.ok) {
        throw createDomainError(
          `Invalid R32-F05 update input: ${validation.errors.join('; ')}`,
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
      const nextTitle =
        patch.title !== undefined ? patch.title : existing.title;
      const sourceEntities =
        patch.entities !== undefined
          ? patch.entities
          : existing.payload.entities || [];
      const nextEdges =
        patch.edges !== undefined ? patch.edges : existing.payload.edges || [];
      const nextRules =
        patch.rules !== undefined ? patch.rules : existing.payload.rules || [];
      const sourceMetadata =
        patch.metadata !== undefined
          ? patch.metadata
          : existing.payload.metadata || {};

      const { entities: nextEntities, metadata: nextMetadata } = screenEntities(
        sourceEntities,
        sourceMetadata,
        existing.payload.metadata?.sanctions,
      );
      const graphRisk = scoreSanctionsGraph(nextEntities, nextEdges);
      const ruleEvaluation = evaluateRulesDag(nextRules, graphRisk);
      const canonical = {
        tenantId,
        title: nextTitle,
        entities: nextEntities,
        edges: nextEdges,
        rules: nextRules,
        metadata: nextMetadata,
        graphRisk,
        ruleEvaluation,
      };
      const { payloadDigest, signature } = signPayload(canonical);

      const nextStatus =
        patch.status !== undefined
          ? patch.status
          : ruleEvaluation.failClosed
            ? 'flagged'
            : existing.status;

      const nextPayload = {
        entities: nextEntities,
        edges: nextEdges,
        rules: nextRules,
        metadata: nextMetadata,
        graphRisk,
        ruleEvaluation,
        signature,
        degraded: false,
        fallbackCode: null,
        fallbackReason: null,
      };

      const { record, audit } = repo.update({
        tenantId,
        id,
        expectedVersion,
        title: nextTitle,
        status: nextStatus,
        payload: nextPayload,
        actorId,
        checksum: payloadDigest,
      });

      const latencyMs = Number((performance.now() - startTime).toFixed(3));
      const units = Math.max(
        1,
        nextEntities.length + nextEdges.length + nextRules.length,
      );
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'update',
        units,
        latencyMs,
        fallbackUsed: false,
      });

      return {
        record,
        audit,
        evaluation: {
          degraded: false,
          fallbackCode: null,
          fallbackReason: null,
          graphRisk,
          ruleEvaluation,
          payloadDigest,
          signature,
        },
        signature,
        latencyMs,
      };
    },

    /**
     * Delete an R32-F05 record scoped by tenantId.
     * @param {{ tenantId: string, actorId: string, id: string }} params
     */
    async delete({ tenantId, actorId, id, expectedVersion }) {
      const startTime = performance.now();
      const result = repo.delete({ tenantId, id, actorId, expectedVersion });
      const latencyMs = Number((performance.now() - startTime).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return {
        ...result,
        latencyMs,
      };
    },

    /**
     * Verify an Ed25519 signature over a payload SHA-256 hex digest.
     * Defaults to the service instance's public key PEM when publicKeyPem is omitted.
     * @param {{ payloadDigest: string, signatureBase64: string, publicKeyPem?: string }} params
     */
    verifyDigestSignature({
      payloadDigest,
      signatureBase64,
      publicKeyPem: providedPublicKeyPem,
    }) {
      return verifyEd25519DigestSignature({
        payloadDigest,
        signatureBase64,
        publicKeyPem: providedPublicKeyPem || publicKeyPem,
      });
    },

    /**
     * Retrieve tenant-scoped telemetry, usage summary, audit chain count, and circuit state.
     * @param {{ tenantId: string }} params
     */
    async getTelemetry({ tenantId }) {
      const usage = repo.getUsageSummary({ tenantId });
      const auditEvents = repo.listAuditEvents({ tenantId });
      return {
        featureId: F05_FEATURE_ID,
        routeSlug: F05_ROUTE_SLUG,
        eventType: F05_EVENT_TYPE,
        circuitState: breaker.getState(),
        usage,
        auditEventCount: auditEvents.length,
        publicKeyPem,
      };
    },
  };
}

// A name collision is evidence for review only. Mark an entity as listed
// only when both the identifier and normalized name match the same record.
export function screenEntities(entities, meta = {}, previous) {
  const list = meta.sanctions;
  const matches = [];
  if (
    previous &&
    (!list ||
      list.version < previous.version ||
      (list.version === previous.version &&
        sha256Json(list) !== sha256Json(previous)))
  )
    throw createDomainError('Stale list', 409, 'LIST_VERSION_CONFLICT');
  if (list === undefined) return { entities, metadata: { ...meta, matches } };
  const invalid = () => {
    throw createDomainError('Invalid sanctions data', 400, 'INVALID_LIST');
  };
  if (
    !Number.isSafeInteger(list?.version) ||
    list.version < 1 ||
    !Array.isArray(list.entries) ||
    list.entries.length > 5000
  )
    invalid();
  const byId = new Map(),
    byName = new Map();
  const key = (name) => name.trim().normalize('NFKC').toLowerCase();
  for (const entry of list.entries) {
    if (
      typeof entry?.id !== 'string' ||
      !entry.id.trim() ||
      entry.id !== entry.id.trim() ||
      byId.has(entry.id) ||
      typeof entry.name !== 'string' ||
      !key(entry.name) ||
      typeof entry.url !== 'string' ||
      !URL.canParse(entry.url)
    )
      invalid();
    const url = new URL(entry.url);
    if (url.protocol !== 'https:' || url.username || url.password) invalid();
    byId.set(entry.id, entry);
    const name = key(entry.name);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(entry);
  }
  const screened = entities.map((entity) => {
    const name = key(entity.name),
      same = byId.get(entity.id);
    const entries = new Set(byName.get(name));
    if (same) entries.add(same);
    let sanctioned = false;
    for (const entry of entries) {
      if (matches.length >= 5000) invalid();
      const exact = entry === same && key(entry.name) === name;
      sanctioned ||= exact;
      matches.push({
        entityId: entity.id,
        listId: entry.id,
        exact,
        url: new URL(entry.url).href,
      });
    }
    return { ...entity, sanctioned };
  });
  return { entities: screened, metadata: { ...meta, matches } };
}
