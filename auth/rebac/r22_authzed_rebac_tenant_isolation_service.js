/**
 * Feature R32-F09: R22 Authzed ReBAC & Tenant Isolation — Core Domain Service.
 * Contract: OWN-19 (contracts.auth.rebac.grpc.v1)
 *
 * Implements:
 * - Authzed/Zanzibar-style ReBAC tuple graph evaluation with transitive BFS/DAG expansion,
 *   role hierarchy (`owner -> admin -> editor -> viewer`), group membership hops, and cycle protection.
 * - Live SQLite ReBAC tuple persistence (`gods_eye_rebac_tuples_f09`) and live permission checks.
 * - Strict fail-closed cross-tenant IDOR denial (`403` / `CROSS_TENANT_IDOR_DENIED`).
 * - Sliding-window circuit breaker (5 failures / 30000ms) with [SES-2] deterministic fallback.
 * - Real SQLite persistence (`gods_eye_reliability_incidents_f09`) and transactional outbox
 *   (`gods_eye_transactional_outbox`) with zero in-memory entity storage.
 */

import { performance } from 'node:perf_hooks';
import {
  createCircuitBreaker,
  sha256Json,
} from '../../core/db/sqliteClient.js';
import { createF09Adapter } from './r22_authzed_rebac_tenant_isolation_adapter.js';
import {
  CONTRACT_ID,
  CONTRACT_PROTO,
  EVENT_TYPE,
  FEATURE_ID,
  OUTBOX_TABLE_NAME,
  ROUTE_SLUG,
  TABLE_NAME,
  TUPLES_TABLE_NAME,
  validateCheckPermissionInput,
  validateCreateF09Input,
  validateTupleInput,
  validateUpdateF09Input,
} from './r22_authzed_rebac_tenant_isolation_schema.js';

const CIRCUIT_FAILURE_THRESHOLD = 5;
const CIRCUIT_COOLDOWN_MS = 30_000;
const CROSS_TENANT_REASON = 'CROSS_TENANT_IDOR_DENIED';

const DEFAULT_PERMISSION_IMPLICATIONS = Object.freeze({
  read: ['read', 'viewer', 'editor', 'write', 'admin', 'owner'],
  view: ['view', 'viewer', 'read', 'editor', 'write', 'admin', 'owner'],
  viewer: ['viewer', 'editor', 'admin', 'owner'],
  write: ['write', 'editor', 'admin', 'owner'],
  edit: ['edit', 'editor', 'write', 'admin', 'owner'],
  editor: ['editor', 'admin', 'owner'],
  delete: ['delete', 'admin', 'owner'],
  manage: ['manage', 'admin', 'owner'],
  admin: ['admin', 'owner'],
  owner: ['owner'],
  member: ['member', 'admin', 'owner'],
});

function createValidationError(errors) {
  const err = new Error(`Validation failed: ${errors.join('; ')}`);
  err.statusCode = 400;
  err.code = 'VALIDATION_ERROR';
  err.errors = errors;
  return err;
}

function createCrossTenantError(referencedTenant, activeTenantId) {
  const err = new Error(
    `Cross-tenant IDOR access denied: active tenant "${activeTenantId}" cannot reference tenant "${referencedTenant}"`,
  );
  err.statusCode = 403;
  err.code = CROSS_TENANT_REASON;
  err.reason = CROSS_TENANT_REASON;
  err.referencedTenant = referencedTenant;
  err.tenantId = activeTenantId;
  return err;
}

function requireTenantAndActor(tenantId, actorId) {
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    const err = new Error('tenantId is required');
    err.statusCode = 400;
    err.code = 'INVALID_TENANT';
    throw err;
  }
  if (
    actorId !== undefined &&
    (typeof actorId !== 'string' || !actorId.trim())
  ) {
    const err = new Error('actorId must be a non-empty string');
    err.statusCode = 400;
    err.code = 'INVALID_ACTOR';
    throw err;
  }
}

function parseTypedRef(ref, defaultType) {
  const trimmed = String(ref || '').trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && colonIdx < trimmed.length - 1) {
    return {
      type: trimmed.slice(0, colonIdx),
      id: trimmed.slice(colonIdx + 1),
    };
  }
  return {
    type: defaultType,
    id: trimmed,
  };
}

/**
 * Extract an explicit tenant identifier embedded inside a ReBAC resource or subject reference.
 * Supports patterns such as:
 * - `tenant:<id>/...` or `tenant:<id>:...` or `tenant:<id>`
 * - `<type>:tenant:<id>/...` or `<type>:tenant:<id>:...`
 * - `tenant_id=<id>` or `tenantId=<id>`
 * - `<type>:<tenant-xxx>/<id>` or `<tenant_xxx>/<type>:<id>` (when prefix starts with `tenant` or `tnt`)
 * @param {string} ref
 * @returns {string | null}
 */
export function extractEmbeddedTenantId(ref) {
  if (typeof ref !== 'string' || !ref.trim()) return null;
  const trimmed = ref.trim();

  const explicitTenantMatch = trimmed.match(
    /(?:^|[:/])tenant[:/]([A-Za-z0-9._-]+)/i,
  );
  if (explicitTenantMatch) {
    return explicitTenantMatch[1];
  }

  const kvMatch = trimmed.match(/(?:tenant_id|tenantId)=([A-Za-z0-9._-]+)/);
  if (kvMatch) {
    return kvMatch[1];
  }

  const prefixedPathMatch = trimmed.match(
    /^(?:[A-Za-z0-9_-]+:)?((?:tenant|tnt)[_-][A-Za-z0-9._-]+)(?:[:/]|$)/i,
  );
  if (prefixedPathMatch) {
    return prefixedPathMatch[1];
  }

  return null;
}

function hasCrossTenantViolation(ref, activeTenantId, explicitTenantId) {
  if (explicitTenantId && explicitTenantId !== activeTenantId) {
    return { violated: true, referencedTenant: explicitTenantId };
  }
  const embedded = extractEmbeddedTenantId(ref);
  if (embedded && embedded !== activeTenantId) {
    return { violated: true, referencedTenant: embedded };
  }
  return { violated: false, referencedTenant: null };
}

function checkStructuredCrossTenantViolation({
  activeTenantId,
  resourceType,
  resourceId,
  subjectType,
  subjectId,
  explicitTenantId,
}) {
  const candidates = [
    resourceId,
    `${resourceType}:${resourceId}`,
    subjectId,
    `${subjectType}:${subjectId}`,
  ];
  for (const candidate of candidates) {
    const check = hasCrossTenantViolation(
      candidate,
      activeTenantId,
      explicitTenantId,
    );
    if (check.violated) {
      return check;
    }
  }
  return { violated: false, referencedTenant: null };
}

function resolveAllowedRelations(permission, customPermissionMap) {
  const result = new Set([permission]);
  if (customPermissionMap && Array.isArray(customPermissionMap[permission])) {
    for (const rel of customPermissionMap[permission]) {
      result.add(rel);
    }
  }
  if (DEFAULT_PERMISSION_IMPLICATIONS[permission]) {
    for (const rel of DEFAULT_PERMISSION_IMPLICATIONS[permission]) {
      result.add(rel);
    }
  }
  return result;
}

/**
 * Evaluate a batch of ReBAC authorization checks over a tuple graph using
 * transitive BFS/DAG expansion with role hierarchy, group membership hops,
 * cycle protection, and strict fail-closed cross-tenant IDOR isolation.
 * @param {{ tenantId: string, tuples?: Array<{ resource: string, relation: string, subject: string, subjectRelation?: string, tenantId?: string }>, checks?: Array<{ resource: string, permission: string, subject: string, tenantId?: string }>, permissionMap?: Record<string, string[]>, maxDepth?: number }} params
 */
export function evaluateRebacGraph({
  tenantId,
  tuples = [],
  checks = [],
  permissionMap = undefined,
  maxDepth = 16,
}) {
  const safeTuples = [];
  const rejectedCrossTenantTuples = [];

  for (const tuple of tuples) {
    const resCheck = hasCrossTenantViolation(
      tuple.resource,
      tenantId,
      tuple.tenantId,
    );
    const subCheck = hasCrossTenantViolation(
      tuple.subject,
      tenantId,
      tuple.tenantId,
    );
    if (resCheck.violated || subCheck.violated) {
      rejectedCrossTenantTuples.push({
        tuple,
        reason: CROSS_TENANT_REASON,
        referencedTenant:
          resCheck.referencedTenant || subCheck.referencedTenant,
      });
      continue;
    }
    safeTuples.push(tuple);
  }

  // Build adjacency index scoped strictly to this single evaluation call (no module-level state).
  const byResource = new Map();
  for (const tuple of safeTuples) {
    const list = byResource.get(tuple.resource);
    if (list) {
      list.push(tuple);
    } else {
      byResource.set(tuple.resource, [tuple]);
    }
  }

  let allowedCount = 0;
  let deniedCount = 0;
  let crossTenantDenials = 0;
  let cyclesDetected = 0;

  const decisions = checks.map((check) => {
    const resViolation = hasCrossTenantViolation(
      check.resource,
      tenantId,
      check.tenantId,
    );
    const subViolation = hasCrossTenantViolation(
      check.subject,
      tenantId,
      check.tenantId,
    );

    if (resViolation.violated || subViolation.violated) {
      deniedCount += 1;
      crossTenantDenials += 1;
      return {
        resource: check.resource,
        permission: check.permission,
        subject: check.subject,
        allowed: false,
        reason: CROSS_TENANT_REASON,
        crossTenantViolation: true,
        referencedTenant:
          resViolation.referencedTenant || subViolation.referencedTenant,
        hops: 0,
        cycleDetected: false,
        path: [],
      };
    }

    const visited = new Set();
    const queue = [];
    const initialRelations = resolveAllowedRelations(
      check.permission,
      permissionMap,
    );

    for (const rel of initialRelations) {
      const key = `${check.resource}#${rel}`;
      visited.add(key);
      queue.push({
        resource: check.resource,
        relation: rel,
        depth: 0,
        path: [key],
      });
    }

    let matched = false;
    let matchedPath = [];
    let matchedHops = 0;
    let cycleDetected = false;
    let expandedNodes = 0;

    while (queue.length > 0 && !matched) {
      const current = queue.shift();
      expandedNodes += 1;

      const edges = byResource.get(current.resource) || [];
      for (const edge of edges) {
        if (edge.relation !== current.relation) continue;

        // Direct subject match (or same-tenant wildcard subject)
        if (
          !edge.subjectRelation &&
          (edge.subject === check.subject ||
            edge.subject === '*' ||
            edge.subject === 'user:*')
        ) {
          matched = true;
          matchedHops = current.depth + 1;
          matchedPath = [...current.path, edge.subject];
          break;
        }

        if (current.depth >= maxDepth) {
          continue;
        }

        // Userset / transitive tuple-to-userset expansion (e.g. group:eng#member)
        if (edge.subjectRelation) {
          const nextRelations = resolveAllowedRelations(
            edge.subjectRelation,
            permissionMap,
          );
          for (const nextRel of nextRelations) {
            const nextKey = `${edge.subject}#${nextRel}`;
            if (visited.has(nextKey)) {
              cycleDetected = true;
              continue;
            }
            visited.add(nextKey);
            queue.push({
              resource: edge.subject,
              relation: nextRel,
              depth: current.depth + 1,
              path: [...current.path, nextKey],
            });
          }
        } else if (byResource.has(edge.subject)) {
          // Implicit parent/container delegation and group membership hops
          const candidateRelations = new Set([current.relation]);
          const memberRelations = resolveAllowedRelations(
            'member',
            permissionMap,
          );
          for (const memberRel of memberRelations) {
            candidateRelations.add(memberRel);
          }

          for (const nextRel of candidateRelations) {
            const nextKey = `${edge.subject}#${nextRel}`;
            if (visited.has(nextKey)) {
              if (nextRel === current.relation || nextRel === 'member') {
                cycleDetected = true;
              }
              continue;
            }
            visited.add(nextKey);
            queue.push({
              resource: edge.subject,
              relation: nextRel,
              depth: current.depth + 1,
              path: [...current.path, nextKey],
            });
          }
        }
      }
    }

    if (cycleDetected) {
      cyclesDetected += 1;
    }

    if (matched) {
      allowedCount += 1;
      return {
        resource: check.resource,
        permission: check.permission,
        subject: check.subject,
        allowed: true,
        reason:
          matchedHops === 1 ? 'DIRECT_TUPLE_MATCH' : 'TRANSITIVE_DAG_MATCH',
        crossTenantViolation: false,
        hops: matchedHops,
        cycleDetected,
        expandedNodes,
        path: matchedPath,
      };
    }

    deniedCount += 1;
    return {
      resource: check.resource,
      permission: check.permission,
      subject: check.subject,
      allowed: false,
      reason: cycleDetected
        ? 'DENIED_CYCLE_GUARDED'
        : 'NO_MATCHING_RELATIONSHIP',
      crossTenantViolation: false,
      hops: 0,
      cycleDetected,
      expandedNodes,
      path: [],
    };
  });

  return {
    tenantId,
    contract: CONTRACT_ID,
    protocol: CONTRACT_PROTO,
    tupleCount: safeTuples.length,
    rejectedCrossTenantTupleCount: rejectedCrossTenantTuples.length,
    rejectedCrossTenantTuples,
    checkCount: checks.length,
    allowedCount,
    deniedCount,
    crossTenantDenials,
    cyclesDetected,
    decisions,
    graphChecksum: sha256Json({ tenantId, tuples: safeTuples, checks }),
  };
}

function buildSes2FallbackEvaluation({ tenantId, checks = [], reason }) {
  let crossTenantDenials = 0;
  const decisions = checks.map((check) => {
    const resViolation = hasCrossTenantViolation(
      check.resource,
      tenantId,
      check.tenantId,
    );
    const subViolation = hasCrossTenantViolation(
      check.subject,
      tenantId,
      check.tenantId,
    );
    const isCrossTenant = resViolation.violated || subViolation.violated;
    if (isCrossTenant) crossTenantDenials += 1;
    return {
      resource: check.resource,
      permission: check.permission,
      subject: check.subject,
      allowed: false,
      reason: isCrossTenant ? CROSS_TENANT_REASON : 'SES2_FALLBACK_FAIL_CLOSED',
      crossTenantViolation: isCrossTenant,
      referencedTenant: isCrossTenant
        ? resViolation.referencedTenant || subViolation.referencedTenant
        : null,
      hops: 0,
      cycleDetected: false,
      path: [],
    };
  });

  return {
    tenantId,
    contract: CONTRACT_ID,
    protocol: CONTRACT_PROTO,
    fallbackCode: 'SES-2',
    fallbackReason: reason,
    tupleCount: 0,
    rejectedCrossTenantTupleCount: 0,
    rejectedCrossTenantTuples: [],
    checkCount: checks.length,
    allowedCount: 0,
    deniedCount: checks.length,
    crossTenantDenials,
    cyclesDetected: 0,
    decisions,
    graphChecksum: sha256Json({ tenantId, fallback: 'SES-2', checks }),
  };
}

/**
 * Create the Feature R32-F09 service orchestrating live SQLite ReBAC tuple persistence,
 * transitive ReBAC permission evaluation, cross-tenant IDOR protection, sliding-window
 * circuit breaking (5 failures / 30000ms), [SES-2] deterministic fallback, SQLite record
 * persistence, and atomic transactional outbox replay.
 * @param {{ db?: import('node:sqlite').DatabaseSync, adapter?: ReturnType<typeof createF09Adapter> }} params
 */
export function createF09Service({ db, adapter } = {}) {
  const repo = adapter || createF09Adapter({ db });
  const breaker = createCircuitBreaker({
    failureThreshold: CIRCUIT_FAILURE_THRESHOLD,
    cooldownMs: CIRCUIT_COOLDOWN_MS,
  });

  /**
   * Persist a single ReBAC relationship tuple into `gods_eye_rebac_tuples_f09`,
   * enforcing strict cross-tenant IDOR rejection (403 `CROSS_TENANT_IDOR_DENIED`)
   * and enqueuing a CloudEvents 1.0 outbox event.
   * @param {{ tenantId: string, actorId?: string, input?: { resourceType: string, resourceId: string, relation: string, subjectType: string, subjectId: string, tenantId?: string }, resourceType?: string, resourceId?: string, relation?: string, subjectType?: string, subjectId?: string }} params
   */
  async function writeTuple({
    tenantId,
    actorId = 'system',
    input,
    ...rest
  } = {}) {
    const start = performance.now();
    requireTenantAndActor(tenantId, actorId);

    const rawInput = input !== undefined ? input : rest;
    const validation = validateTupleInput(rawInput);
    if (!validation.ok) {
      throw createValidationError(validation.errors);
    }

    const {
      resourceType,
      resourceId,
      relation,
      subjectType,
      subjectId,
      tenantId: explicitTenantId,
    } = validation.value;

    const idorCheck = checkStructuredCrossTenantViolation({
      activeTenantId: tenantId,
      resourceType,
      resourceId,
      subjectType,
      subjectId,
      explicitTenantId,
    });
    if (idorCheck.violated) {
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'write_tuple_idor_denied',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      throw createCrossTenantError(idorCheck.referencedTenant, tenantId);
    }

    const persisted = repo.writeTuple({
      tenantId,
      resourceType,
      resourceId,
      relation,
      subjectType,
      subjectId,
      actorId,
    });

    const outbox = repo.enqueueOutbox({
      tenantId,
      entityId: persisted.id,
      action: 'tuple_written',
      data: {
        tupleId: persisted.id,
        resourceType: persisted.resourceType,
        resourceId: persisted.resourceId,
        relation: persisted.relation,
        subjectType: persisted.subjectType,
        subjectId: persisted.subjectId,
        actorId,
      },
    });

    const latencyMs = Number((performance.now() - start).toFixed(3));
    repo.recordUsage({
      tenantId,
      actorId,
      action: 'write_tuple',
      units: 1,
      latencyMs,
      fallbackUsed: false,
    });

    return {
      featureId: FEATURE_ID,
      contract: CONTRACT_ID,
      tuple: persisted,
      outbox,
      latencyMs,
    };
  }

  /**
   * Delete a persisted ReBAC relationship tuple from `gods_eye_rebac_tuples_f09`,
   * enforcing strict cross-tenant IDOR rejection and enqueuing a deletion outbox event.
   * @param {{ tenantId: string, actorId?: string, input?: { resourceType: string, resourceId: string, relation: string, subjectType: string, subjectId: string, tenantId?: string }, resourceType?: string, resourceId?: string, relation?: string, subjectType?: string, subjectId?: string }} params
   */
  async function deleteTuple({
    tenantId,
    actorId = 'system',
    input,
    ...rest
  } = {}) {
    const start = performance.now();
    requireTenantAndActor(tenantId, actorId);

    const rawInput = input !== undefined ? input : rest;
    const validation = validateTupleInput(rawInput);
    if (!validation.ok) {
      throw createValidationError(validation.errors);
    }

    const {
      resourceType,
      resourceId,
      relation,
      subjectType,
      subjectId,
      tenantId: explicitTenantId,
    } = validation.value;

    const idorCheck = checkStructuredCrossTenantViolation({
      activeTenantId: tenantId,
      resourceType,
      resourceId,
      subjectType,
      subjectId,
      explicitTenantId,
    });
    if (idorCheck.violated) {
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId,
        action: 'delete_tuple_idor_denied',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      throw createCrossTenantError(idorCheck.referencedTenant, tenantId);
    }

    const result = repo.deleteTuple({
      tenantId,
      resourceType,
      resourceId,
      relation,
      subjectType,
      subjectId,
    });

    let outbox = null;
    if (result.deleted) {
      outbox = repo.enqueueOutbox({
        tenantId,
        entityId: `${resourceType}:${resourceId}`,
        action: 'tuple_deleted',
        data: {
          resourceType,
          resourceId,
          relation,
          subjectType,
          subjectId,
          deletedBy: actorId,
        },
      });
    }

    const latencyMs = Number((performance.now() - start).toFixed(3));
    repo.recordUsage({
      tenantId,
      actorId,
      action: 'delete_tuple',
      units: 1,
      latencyMs,
      fallbackUsed: false,
    });

    return {
      featureId: FEATURE_ID,
      contract: CONTRACT_ID,
      ...result,
      outbox,
      latencyMs,
    };
  }

  /**
   * List persisted ReBAC tuples for a tenant from `gods_eye_rebac_tuples_f09`.
   * @param {{ tenantId: string, resourceType?: string | null, resourceId?: string | null }} params
   */
  async function listTuples({
    tenantId,
    resourceType = null,
    resourceId = null,
  } = {}) {
    requireTenantAndActor(tenantId);
    return repo.listTuples({ tenantId, resourceType, resourceId });
  }

  /**
   * Evaluate a live ReBAC permission check against tuples persisted in `gods_eye_rebac_tuples_f09`
   * for `tenantId`. Supports direct relations, role hierarchy (`owner -> admin -> editor -> viewer`),
   * and transitive group membership hops, fails closed on cross-tenant IDOR (`403` / `allowed: false`),
   * and measures real execution latency.
   * @param {{ tenantId: string, resourceType: string, resourceId: string, permission: string, subjectType: string, subjectId: string, permissionMap?: Record<string, string[]>, maxDepth?: number }} params
   */
  async function checkPermission({
    tenantId,
    resourceType,
    resourceId,
    permission,
    subjectType,
    subjectId,
    permissionMap,
    maxDepth,
  } = {}) {
    const start = performance.now();
    requireTenantAndActor(tenantId);

    const validation = validateCheckPermissionInput({
      resourceType,
      resourceId,
      permission,
      subjectType,
      subjectId,
      permissionMap,
      maxDepth,
    });
    if (!validation.ok) {
      throw createValidationError(validation.errors);
    }

    const normalized = validation.value;
    const resourceRef = `${normalized.resourceType}:${normalized.resourceId}`;
    const subjectRef = `${normalized.subjectType}:${normalized.subjectId}`;

    const idorCheck = checkStructuredCrossTenantViolation({
      activeTenantId: tenantId,
      resourceType: normalized.resourceType,
      resourceId: normalized.resourceId,
      subjectType: normalized.subjectType,
      subjectId: normalized.subjectId,
    });

    if (idorCheck.violated) {
      const latencyMs = Number((performance.now() - start).toFixed(3));
      repo.recordUsage({
        tenantId,
        actorId: 'system',
        action: 'check_permission_idor_denied',
        units: 1,
        latencyMs,
        fallbackUsed: false,
      });
      return {
        featureId: FEATURE_ID,
        contract: CONTRACT_ID,
        tenantId,
        resourceType: normalized.resourceType,
        resourceId: normalized.resourceId,
        resource: resourceRef,
        permission: normalized.permission,
        subjectType: normalized.subjectType,
        subjectId: normalized.subjectId,
        subject: subjectRef,
        allowed: false,
        statusCode: 403,
        code: CROSS_TENANT_REASON,
        reason: CROSS_TENANT_REASON,
        crossTenantViolation: true,
        referencedTenant: idorCheck.referencedTenant,
        hops: 0,
        cycleDetected: false,
        path: [],
        tupleCount: 0,
        fallbackUsed: false,
        circuitState: breaker.getState(),
        latencyMs,
      };
    }

    const persistedRows = repo.listTuples({ tenantId });
    const graphTuples = persistedRows.map((row) => ({
      resource: `${row.resourceType}:${row.resourceId}`,
      relation: row.relation,
      subject: `${row.subjectType}:${row.subjectId}`,
      tenantId: row.tenantId,
    }));

    const checkSpec = [
      {
        resource: resourceRef,
        permission: normalized.permission,
        subject: subjectRef,
      },
    ];

    const execResult = await breaker.execute(
      async () =>
        evaluateRebacGraph({
          tenantId,
          tuples: graphTuples,
          checks: checkSpec,
          permissionMap: normalized.permissionMap,
          maxDepth: normalized.maxDepth,
        }),
      async ({ reason }) =>
        buildSes2FallbackEvaluation({
          tenantId,
          checks: checkSpec,
          reason,
        }),
    );

    const decision = execResult.data.decisions[0] || {
      allowed: false,
      reason: 'NO_MATCHING_RELATIONSHIP',
      crossTenantViolation: false,
      hops: 0,
      cycleDetected: false,
      path: [],
    };

    const latencyMs = Number((performance.now() - start).toFixed(3));
    repo.recordUsage({
      tenantId,
      actorId: 'system',
      action: 'check_permission',
      units: 1,
      latencyMs,
      fallbackUsed: execResult.fallbackUsed,
    });

    return {
      featureId: FEATURE_ID,
      contract: CONTRACT_ID,
      tenantId,
      resourceType: normalized.resourceType,
      resourceId: normalized.resourceId,
      resource: resourceRef,
      permission: normalized.permission,
      subjectType: normalized.subjectType,
      subjectId: normalized.subjectId,
      subject: subjectRef,
      allowed: Boolean(decision.allowed),
      statusCode: decision.allowed ? 200 : 403,
      reason: decision.reason,
      crossTenantViolation: Boolean(decision.crossTenantViolation),
      referencedTenant: decision.referencedTenant || null,
      hops: decision.hops || 0,
      cycleDetected: Boolean(decision.cycleDetected),
      path: decision.path || [],
      tupleCount: execResult.data.tupleCount,
      fallbackUsed: execResult.fallbackUsed,
      circuitState: execResult.circuitState,
      latencyMs,
    };
  }

  /**
   * Create and persist a new R32-F09 ReBAC policy evaluation record with idempotency,
   * circuit-breaker protection, tuple persistence into `gods_eye_rebac_tuples_f09`,
   * transactional outbox write, and usage telemetry.
   * @param {{ tenantId: string, actorId: string, input: Record<string, unknown>, idempotencyKey?: string, simulateFailure?: boolean }} params
   */
  async function create({
    tenantId,
    actorId,
    input,
    idempotencyKey,
    simulateFailure = false,
  }) {
    const start = performance.now();
    requireTenantAndActor(tenantId, actorId);

    if (idempotencyKey) {
      const cached = repo.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        const latencyMs = performance.now() - start;
        repo.recordUsage({
          tenantId,
          actorId,
          action: 'create_idempotent_replay',
          units: 1,
          latencyMs,
          fallbackUsed: Boolean(cached.fallbackUsed),
        });
        return { ...cached, idempotentReplay: true };
      }
    }

    const validation = validateCreateF09Input(input);
    if (!validation.ok) {
      throw createValidationError(validation.errors);
    }

    const normalized = validation.value;
    const execResult = await breaker.execute(
      async () => {
        if (simulateFailure) {
          throw new Error('Simulated Authzed ReBAC evaluator failure');
        }
        return evaluateRebacGraph({
          tenantId,
          tuples: normalized.tuples,
          checks: normalized.checks,
          permissionMap: normalized.permissionMap,
          maxDepth: normalized.maxDepth,
        });
      },
      async ({ reason }) =>
        buildSes2FallbackEvaluation({
          tenantId,
          checks: normalized.checks,
          reason,
        }),
    );

    // Persist all same-tenant tuples from `create` into `gods_eye_rebac_tuples_f09`.
    if (!execResult.fallbackUsed && normalized.tuples.length > 0) {
      for (const tuple of normalized.tuples) {
        const resCheck = hasCrossTenantViolation(
          tuple.resource,
          tenantId,
          tuple.tenantId,
        );
        const subCheck = hasCrossTenantViolation(
          tuple.subject,
          tenantId,
          tuple.tenantId,
        );
        if (resCheck.violated || subCheck.violated) {
          continue;
        }
        const parsedRes =
          tuple.resourceType && tuple.resourceId
            ? { type: tuple.resourceType, id: tuple.resourceId }
            : parseTypedRef(tuple.resource, 'resource');
        const parsedSub =
          tuple.subjectType && tuple.subjectId
            ? { type: tuple.subjectType, id: tuple.subjectId }
            : parseTypedRef(tuple.subject, 'subject');
        repo.writeTuple({
          tenantId,
          resourceType: parsedRes.type,
          resourceId: parsedRes.id,
          relation: tuple.relation,
          subjectType: parsedSub.type,
          subjectId: parsedSub.id,
          actorId,
        });
      }
    }

    const effectiveStatus = execResult.fallbackUsed
      ? 'degraded'
      : normalized.status;

    const payload = {
      contract: CONTRACT_ID,
      protocol: CONTRACT_PROTO,
      routeSlug: ROUTE_SLUG,
      description: normalized.description,
      tuples: normalized.tuples,
      checks: normalized.checks,
      permissionMap: normalized.permissionMap || null,
      maxDepth: normalized.maxDepth,
      metadata: normalized.metadata,
      evaluation: execResult.data,
      fallbackUsed: execResult.fallbackUsed,
      circuitState: execResult.circuitState,
    };

    const persisted = repo.create({
      tenantId,
      title: normalized.title,
      status: effectiveStatus,
      payload,
      actorId,
    });

    const response = {
      featureId: FEATURE_ID,
      contract: CONTRACT_ID,
      record: persisted.record,
      evaluation: execResult.data,
      audit: persisted.audit,
      outbox: persisted.outbox,
      fallbackUsed: execResult.fallbackUsed,
      circuitState: execResult.circuitState,
      idempotentReplay: false,
    };

    if (idempotencyKey) {
      repo.saveIdempotent({ tenantId, idempotencyKey, response });
    }

    const latencyMs = performance.now() - start;
    repo.recordUsage({
      tenantId,
      actorId,
      action: 'create',
      units: Math.max(1, normalized.checks.length),
      latencyMs,
      fallbackUsed: execResult.fallbackUsed,
    });

    return response;
  }

  /**
   * List R32-F09 records scoped strictly to tenantId.
   * @param {{ tenantId: string, status?: string | null, limit?: number, offset?: number }} params
   */
  async function list({ tenantId, status = null, limit = 50, offset = 0 }) {
    const start = performance.now();
    requireTenantAndActor(tenantId);
    const result = repo.list({ tenantId, status, limit, offset });
    const latencyMs = performance.now() - start;
    repo.recordUsage({
      tenantId,
      actorId: 'system',
      action: 'list',
      units: 1,
      latencyMs,
      fallbackUsed: false,
    });
    return result;
  }

  /**
   * Retrieve a single R32-F09 record by ID scoped strictly to tenantId.
   * @param {{ tenantId: string, id: string }} params
   */
  async function getById({ tenantId, id }) {
    const start = performance.now();
    requireTenantAndActor(tenantId);
    const record = repo.getById({ tenantId, id });
    const latencyMs = performance.now() - start;
    repo.recordUsage({
      tenantId,
      actorId: 'system',
      action: 'get_by_id',
      units: 1,
      latencyMs,
      fallbackUsed: false,
    });
    if (!record) {
      const err = new Error(`R32-F09 record not found: ${id}`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }
    return record;
  }

  /**
   * Update an existing R32-F09 record with optimistic locking, ReBAC re-evaluation,
   * transactional outbox event write, and usage telemetry.
   * @param {{ tenantId: string, actorId: string, id: string, expectedVersion?: number, input: Record<string, unknown> }} params
   */
  async function update({ tenantId, actorId, id, expectedVersion, input }) {
    const start = performance.now();
    requireTenantAndActor(tenantId, actorId);

    const validation = validateUpdateF09Input(input);
    if (!validation.ok) {
      throw createValidationError(validation.errors);
    }

    const existing = repo.getById({ tenantId, id });
    if (!existing) {
      const err = new Error(`R32-F09 record not found: ${id}`);
      err.statusCode = 404;
      err.code = 'NOT_FOUND';
      throw err;
    }

    const patch = validation.value;
    const prevPayload = existing.payload || {};
    const nextTuples =
      patch.tuples !== undefined ? patch.tuples : prevPayload.tuples || [];
    const nextChecks =
      patch.checks !== undefined ? patch.checks : prevPayload.checks || [];
    const nextPermissionMap =
      patch.permissionMap !== undefined
        ? patch.permissionMap
        : prevPayload.permissionMap || undefined;
    const nextMaxDepth =
      patch.maxDepth !== undefined
        ? patch.maxDepth
        : prevPayload.maxDepth || 16;

    const execResult = await breaker.execute(
      async () =>
        evaluateRebacGraph({
          tenantId,
          tuples: nextTuples,
          checks: nextChecks,
          permissionMap: nextPermissionMap,
          maxDepth: nextMaxDepth,
        }),
      async ({ reason }) =>
        buildSes2FallbackEvaluation({
          tenantId,
          checks: nextChecks,
          reason,
        }),
    );

    const nextPayload = {
      ...prevPayload,
      contract: CONTRACT_ID,
      protocol: CONTRACT_PROTO,
      routeSlug: ROUTE_SLUG,
      description:
        patch.description !== undefined
          ? patch.description
          : prevPayload.description || '',
      tuples: nextTuples,
      checks: nextChecks,
      permissionMap: nextPermissionMap || null,
      maxDepth: nextMaxDepth,
      metadata:
        patch.metadata !== undefined
          ? { ...(prevPayload.metadata || {}), ...patch.metadata }
          : prevPayload.metadata || {},
      evaluation: execResult.data,
      fallbackUsed: execResult.fallbackUsed,
      circuitState: execResult.circuitState,
    };

    const updated = repo.update({
      tenantId,
      id,
      expectedVersion,
      title: patch.title,
      status: execResult.fallbackUsed ? 'degraded' : patch.status,
      payload: nextPayload,
      actorId,
    });

    const latencyMs = performance.now() - start;
    repo.recordUsage({
      tenantId,
      actorId,
      action: 'update',
      units: Math.max(1, nextChecks.length),
      latencyMs,
      fallbackUsed: execResult.fallbackUsed,
    });

    return {
      featureId: FEATURE_ID,
      contract: CONTRACT_ID,
      record: updated.record,
      evaluation: execResult.data,
      audit: updated.audit,
      outbox: updated.outbox,
      fallbackUsed: execResult.fallbackUsed,
      circuitState: execResult.circuitState,
    };
  }

  /**
   * Delete an R32-F09 record scoped strictly to tenantId and enqueue a deletion outbox event.
   * @param {{ tenantId: string, actorId: string, id: string }} params
   */
  async function deleteRecord({ tenantId, actorId, id }) {
    const start = performance.now();
    requireTenantAndActor(tenantId, actorId);
    const result = repo.delete({ tenantId, id, actorId });
    const latencyMs = performance.now() - start;
    repo.recordUsage({
      tenantId,
      actorId,
      action: 'delete',
      units: 1,
      latencyMs,
      fallbackUsed: false,
    });
    return result;
  }

  /**
   * Return tenant-scoped telemetry including usage ledger aggregates, outbox backlog,
   * persisted ReBAC tuple count, and sliding-window circuit breaker state.
   * @param {{ tenantId: string }} params
   */
  async function getTelemetry({ tenantId }) {
    requireTenantAndActor(tenantId);
    const usage = repo.getUsageSummary({ tenantId });
    const outbox = repo.getOutboxSummary({ tenantId });
    const tuples = repo.listTuples({ tenantId });
    return {
      featureId: FEATURE_ID,
      routeSlug: ROUTE_SLUG,
      eventType: EVENT_TYPE,
      contract: CONTRACT_ID,
      protocol: CONTRACT_PROTO,
      tableName: TABLE_NAME,
      tuplesTableName: TUPLES_TABLE_NAME,
      outboxTableName: OUTBOX_TABLE_NAME,
      tenantId,
      tupleCount: tuples.length,
      circuitBreaker: {
        state: breaker.getState(),
        failureThreshold: CIRCUIT_FAILURE_THRESHOLD,
        cooldownMs: CIRCUIT_COOLDOWN_MS,
      },
      usage,
      outbox,
    };
  }

  /**
   * List transactional outbox entries scoped to `tenantId`.
   * @param {{ tenantId: string, status?: string | null, limit?: number }} params
   */
  async function listOutbox({ tenantId, status = null, limit = 50 } = {}) {
    requireTenantAndActor(tenantId);
    return repo.listOutbox({ tenantId, status, limit });
  }

  /**
   * Atomically replay pending transactional outbox events for a tenant (`pending` -> `delivered`).
   * @param {{ tenantId: string, actorId?: string, limit?: number, dispatcher?: (entry: object) => (Promise<void> | void) }} params
   */
  async function replayOutbox({
    tenantId,
    actorId = 'system',
    limit = 50,
    dispatcher = null,
  } = {}) {
    const start = performance.now();
    requireTenantAndActor(tenantId, actorId);
    const result = await repo.replayOutbox({ tenantId, limit, dispatcher });
    const latencyMs = Number((performance.now() - start).toFixed(3));
    repo.recordUsage({
      tenantId,
      actorId,
      action: 'replay_outbox',
      units: Math.max(1, result.replayedCount),
      latencyMs,
      fallbackUsed: false,
    });
    return result;
  }

  return {
    create,
    list,
    getById,
    update,
    delete: deleteRecord,
    getTelemetry,
    writeTuple,
    deleteTuple,
    listTuples,
    checkPermission,
    listOutbox,
    replayOutbox,
    evaluateRebacGraph,
    getCircuitState: () => breaker.getState(),
    resetCircuitBreaker: () => breaker.reset(),
  };
}
