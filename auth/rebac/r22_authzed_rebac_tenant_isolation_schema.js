/**
 * Feature R32-F09: R22 Authzed ReBAC & Tenant Isolation — Schema & Input Validators.
 * Contract: OWN-19 (contracts.auth.rebac.grpc.v1)
 */

export const FEATURE_ID = 'R32-F09';
export const ROUTE_SLUG = '/api/v2/gods_eye/r22-authzed-rebac-tenant-isolation';
export const EVENT_TYPE =
  'com.aether.r32.r22_authzed_rebac_tenant_isolation.v1';
export const TABLE_NAME = 'gods_eye_reliability_incidents_f09';
export const TUPLES_TABLE_NAME = 'gods_eye_rebac_tuples_f09';
export const OUTBOX_TABLE_NAME = 'gods_eye_transactional_outbox';
export const CONTRACT_ID = 'OWN-19';
export const CONTRACT_PROTO = 'contracts.auth.rebac.grpc.v1';

export const ALLOWED_STATUSES = Object.freeze([
  'active',
  'degraded',
  'open',
  'mitigated',
  'resolved',
  'closed',
  'archived',
]);

const ALLOWED_STATUS_SET = new Set(ALLOWED_STATUSES);
const MAX_TITLE_LENGTH = 200;
const MAX_DESCRIPTION_LENGTH = 2000;
const MAX_IDENTIFIER_LENGTH = 256;
const MAX_TUPLES = 500;
const MAX_CHECKS = 200;
const DEFAULT_MAX_DEPTH = 16;
const MAX_ALLOWED_DEPTH = 64;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeNonEmptyString(value, fieldName, maxLen, errors) {
  if (typeof value !== 'string' || !value.trim()) {
    errors.push(`${fieldName} must be a non-empty string`);
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen) {
    errors.push(`${fieldName} exceeds max length of ${maxLen}`);
    return null;
  }
  return trimmed;
}

function validateTuples(rawTuples, errors) {
  if (!Array.isArray(rawTuples)) {
    errors.push('tuples must be an array');
    return [];
  }
  if (rawTuples.length > MAX_TUPLES) {
    errors.push(`tuples exceeds maximum count of ${MAX_TUPLES}`);
    return [];
  }
  const normalized = [];
  for (let i = 0; i < rawTuples.length; i += 1) {
    const item = rawTuples[i];
    if (!isPlainObject(item)) {
      errors.push(`tuples[${i}] must be an object`);
      continue;
    }

    const hasStructuredResource =
      item.resource === undefined &&
      (item.resourceType !== undefined || item.resourceId !== undefined);
    const hasStructuredSubject =
      item.subject === undefined &&
      (item.subjectType !== undefined || item.subjectId !== undefined);

    let resource = null;
    let resourceType;
    let resourceId;
    if (hasStructuredResource) {
      resourceType = normalizeNonEmptyString(
        item.resourceType,
        `tuples[${i}].resourceType`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
      resourceId = normalizeNonEmptyString(
        item.resourceId,
        `tuples[${i}].resourceId`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
      if (resourceType && resourceId) {
        resource = `${resourceType}:${resourceId}`;
      }
    } else {
      resource = normalizeNonEmptyString(
        item.resource,
        `tuples[${i}].resource`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
    }

    const relation = normalizeNonEmptyString(
      item.relation,
      `tuples[${i}].relation`,
      MAX_IDENTIFIER_LENGTH,
      errors,
    );

    let subject = null;
    let subjectType;
    let subjectId;
    if (hasStructuredSubject) {
      subjectType = normalizeNonEmptyString(
        item.subjectType,
        `tuples[${i}].subjectType`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
      subjectId = normalizeNonEmptyString(
        item.subjectId,
        `tuples[${i}].subjectId`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
      if (subjectType && subjectId) {
        subject = `${subjectType}:${subjectId}`;
      }
    } else {
      subject = normalizeNonEmptyString(
        item.subject,
        `tuples[${i}].subject`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
    }

    let subjectRelation;
    if (item.subjectRelation !== undefined && item.subjectRelation !== null) {
      subjectRelation = normalizeNonEmptyString(
        item.subjectRelation,
        `tuples[${i}].subjectRelation`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
    }
    let tupleTenantId;
    if (item.tenantId !== undefined && item.tenantId !== null) {
      tupleTenantId = normalizeNonEmptyString(
        item.tenantId,
        `tuples[${i}].tenantId`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
    }
    if (resource && relation && subject) {
      const entry = { resource, relation, subject };
      if (resourceType && resourceId) {
        entry.resourceType = resourceType;
        entry.resourceId = resourceId;
      }
      if (subjectType && subjectId) {
        entry.subjectType = subjectType;
        entry.subjectId = subjectId;
      }
      if (subjectRelation) entry.subjectRelation = subjectRelation;
      if (tupleTenantId) entry.tenantId = tupleTenantId;
      normalized.push(entry);
    }
  }
  return normalized;
}

function validateChecks(rawChecks, errors) {
  if (!Array.isArray(rawChecks)) {
    errors.push('checks must be an array');
    return [];
  }
  if (rawChecks.length > MAX_CHECKS) {
    errors.push(`checks exceeds maximum count of ${MAX_CHECKS}`);
    return [];
  }
  const normalized = [];
  for (let i = 0; i < rawChecks.length; i += 1) {
    const item = rawChecks[i];
    if (!isPlainObject(item)) {
      errors.push(`checks[${i}] must be an object`);
      continue;
    }
    const resource = normalizeNonEmptyString(
      item.resource,
      `checks[${i}].resource`,
      MAX_IDENTIFIER_LENGTH,
      errors,
    );
    const permission = normalizeNonEmptyString(
      item.permission,
      `checks[${i}].permission`,
      MAX_IDENTIFIER_LENGTH,
      errors,
    );
    const subject = normalizeNonEmptyString(
      item.subject,
      `checks[${i}].subject`,
      MAX_IDENTIFIER_LENGTH,
      errors,
    );
    let checkTenantId;
    if (item.tenantId !== undefined && item.tenantId !== null) {
      checkTenantId = normalizeNonEmptyString(
        item.tenantId,
        `checks[${i}].tenantId`,
        MAX_IDENTIFIER_LENGTH,
        errors,
      );
    }
    if (resource && permission && subject) {
      const entry = { resource, permission, subject };
      if (checkTenantId) entry.tenantId = checkTenantId;
      normalized.push(entry);
    }
  }
  return normalized;
}

function validatePermissionMap(rawMap, errors) {
  if (!isPlainObject(rawMap)) {
    errors.push('permissionMap must be a plain object');
    return undefined;
  }
  const normalized = {};
  for (const [perm, rels] of Object.entries(rawMap)) {
    const cleanPerm = perm.trim();
    if (!cleanPerm) {
      errors.push('permissionMap keys must be non-empty strings');
      continue;
    }
    if (
      !Array.isArray(rels) ||
      rels.some((r) => typeof r !== 'string' || !r.trim())
    ) {
      errors.push(
        `permissionMap.${cleanPerm} must be an array of non-empty strings`,
      );
      continue;
    }
    normalized[cleanPerm] = rels.map((r) => r.trim());
  }
  return normalized;
}

/**
 * Validate input payload for writing or deleting a persisted ReBAC relationship tuple.
 * @param {unknown} input
 * @returns {{ ok: true, value: { resourceType: string, resourceId: string, relation: string, subjectType: string, subjectId: string, tenantId?: string } } | { ok: false, errors: string[] }}
 */
export function validateTupleInput(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  const resourceType = normalizeNonEmptyString(
    input.resourceType,
    'resourceType',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );
  const resourceId = normalizeNonEmptyString(
    input.resourceId,
    'resourceId',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );
  const relation = normalizeNonEmptyString(
    input.relation,
    'relation',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );
  const subjectType = normalizeNonEmptyString(
    input.subjectType,
    'subjectType',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );
  const subjectId = normalizeNonEmptyString(
    input.subjectId,
    'subjectId',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );

  let tupleTenantId;
  if (input.tenantId !== undefined && input.tenantId !== null) {
    tupleTenantId = normalizeNonEmptyString(
      input.tenantId,
      'tenantId',
      MAX_IDENTIFIER_LENGTH,
      errors,
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const value = {
    resourceType,
    resourceId,
    relation,
    subjectType,
    subjectId,
  };
  if (tupleTenantId) {
    value.tenantId = tupleTenantId;
  }

  return { ok: true, value };
}

/**
 * Validate input payload for a live ReBAC permission check against persisted tuples.
 * @param {unknown} input
 * @returns {{ ok: true, value: { resourceType: string, resourceId: string, permission: string, subjectType: string, subjectId: string, permissionMap?: Record<string, string[]>, maxDepth: number } } | { ok: false, errors: string[] }}
 */
export function validateCheckPermissionInput(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  const resourceType = normalizeNonEmptyString(
    input.resourceType,
    'resourceType',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );
  const resourceId = normalizeNonEmptyString(
    input.resourceId,
    'resourceId',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );
  const permission = normalizeNonEmptyString(
    input.permission,
    'permission',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );
  const subjectType = normalizeNonEmptyString(
    input.subjectType,
    'subjectType',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );
  const subjectId = normalizeNonEmptyString(
    input.subjectId,
    'subjectId',
    MAX_IDENTIFIER_LENGTH,
    errors,
  );

  let permissionMap;
  if (input.permissionMap !== undefined) {
    permissionMap = validatePermissionMap(input.permissionMap, errors);
  }

  let maxDepth = DEFAULT_MAX_DEPTH;
  if (input.maxDepth !== undefined) {
    if (
      typeof input.maxDepth !== 'number' ||
      !Number.isInteger(input.maxDepth) ||
      input.maxDepth < 1 ||
      input.maxDepth > MAX_ALLOWED_DEPTH
    ) {
      errors.push(
        `maxDepth must be an integer between 1 and ${MAX_ALLOWED_DEPTH}`,
      );
    } else {
      maxDepth = input.maxDepth;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const value = {
    resourceType,
    resourceId,
    permission,
    subjectType,
    subjectId,
    maxDepth,
  };
  if (permissionMap !== undefined) {
    value.permissionMap = permissionMap;
  }

  return { ok: true, value };
}

/**
 * Validate input payload for creating an R32-F09 Authzed ReBAC & Tenant Isolation record.
 * @param {unknown} input
 * @returns {{ ok: true, value: { title: string, status: string, description: string, tuples: Array<{ resource: string, relation: string, subject: string, resourceType?: string, resourceId?: string, subjectType?: string, subjectId?: string, subjectRelation?: string, tenantId?: string }>, checks: Array<{ resource: string, permission: string, subject: string, tenantId?: string }>, permissionMap?: Record<string, string[]>, maxDepth: number, metadata: Record<string, unknown> } } | { ok: false, errors: string[] }}
 */
export function validateCreateF09Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  const title = normalizeNonEmptyString(
    input.title,
    'title',
    MAX_TITLE_LENGTH,
    errors,
  );

  let status = 'active';
  if (input.status !== undefined) {
    if (
      typeof input.status !== 'string' ||
      !ALLOWED_STATUS_SET.has(input.status.trim())
    ) {
      errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
    } else {
      status = input.status.trim();
    }
  }

  let description = '';
  if (input.description !== undefined) {
    if (typeof input.description !== 'string') {
      errors.push('description must be a string');
    } else if (input.description.trim().length > MAX_DESCRIPTION_LENGTH) {
      errors.push(
        `description exceeds max length of ${MAX_DESCRIPTION_LENGTH}`,
      );
    } else {
      description = input.description.trim();
    }
  }

  const tuples =
    input.tuples !== undefined ? validateTuples(input.tuples, errors) : [];
  const checks =
    input.checks !== undefined ? validateChecks(input.checks, errors) : [];

  let permissionMap;
  if (input.permissionMap !== undefined) {
    permissionMap = validatePermissionMap(input.permissionMap, errors);
  }

  let maxDepth = DEFAULT_MAX_DEPTH;
  if (input.maxDepth !== undefined) {
    if (
      typeof input.maxDepth !== 'number' ||
      !Number.isInteger(input.maxDepth) ||
      input.maxDepth < 1 ||
      input.maxDepth > MAX_ALLOWED_DEPTH
    ) {
      errors.push(
        `maxDepth must be an integer between 1 and ${MAX_ALLOWED_DEPTH}`,
      );
    } else {
      maxDepth = input.maxDepth;
    }
  }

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

  const value = {
    title,
    status,
    description,
    tuples,
    checks,
    maxDepth,
    metadata,
  };
  if (permissionMap !== undefined) {
    value.permissionMap = permissionMap;
  }

  return { ok: true, value };
}

/**
 * Validate input payload for updating an R32-F09 Authzed ReBAC & Tenant Isolation record.
 * @param {unknown} input
 * @returns {{ ok: true, value: Record<string, unknown> } | { ok: false, errors: string[] }}
 */
export function validateUpdateF09Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a plain object'] };
  }

  const errors = [];
  const value = {};

  if (input.title !== undefined) {
    const title = normalizeNonEmptyString(
      input.title,
      'title',
      MAX_TITLE_LENGTH,
      errors,
    );
    if (title) value.title = title;
  }

  if (input.status !== undefined) {
    if (
      typeof input.status !== 'string' ||
      !ALLOWED_STATUS_SET.has(input.status.trim())
    ) {
      errors.push(`status must be one of: ${ALLOWED_STATUSES.join(', ')}`);
    } else {
      value.status = input.status.trim();
    }
  }

  if (input.description !== undefined) {
    if (typeof input.description !== 'string') {
      errors.push('description must be a string');
    } else if (input.description.trim().length > MAX_DESCRIPTION_LENGTH) {
      errors.push(
        `description exceeds max length of ${MAX_DESCRIPTION_LENGTH}`,
      );
    } else {
      value.description = input.description.trim();
    }
  }

  if (input.tuples !== undefined) {
    value.tuples = validateTuples(input.tuples, errors);
  }

  if (input.checks !== undefined) {
    value.checks = validateChecks(input.checks, errors);
  }

  if (input.permissionMap !== undefined) {
    value.permissionMap = validatePermissionMap(input.permissionMap, errors);
  }

  if (input.maxDepth !== undefined) {
    if (
      typeof input.maxDepth !== 'number' ||
      !Number.isInteger(input.maxDepth) ||
      input.maxDepth < 1 ||
      input.maxDepth > MAX_ALLOWED_DEPTH
    ) {
      errors.push(
        `maxDepth must be an integer between 1 and ${MAX_ALLOWED_DEPTH}`,
      );
    } else {
      value.maxDepth = input.maxDepth;
    }
  }

  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      value.metadata = { ...input.metadata };
    }
  }

  if (Object.keys(value).length === 0 && errors.length === 0) {
    errors.push('At least one updatable field must be provided');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value };
}
