/**
 * Schema and input validation for Feature R32-F05: OSINT Entity & Sanctions Graph (R42).
 * @module core/osint/osint_entity_sanctions_graph_r42_schema
 */

export const F05_FEATURE_ID = 'R32-F05';
export const F05_ROUTE_SLUG =
  '/api/v2/gods_eye/osint-entity-sanctions-graph-r42';
export const F05_EVENT_TYPE =
  'com.aether.r32.osint_entity_sanctions_graph_r42.v1';
export const F05_TABLE_NAME = 'gods_eye_core_f05_state_f05';

const ALLOWED_STATUSES = new Set([
  'active',
  'archived',
  'flagged',
  'under_review',
  'cleared',
  'degraded',
]);

/**
 * Check whether a value is a non-null plain object.
 * @param {unknown} val
 * @returns {boolean}
 */
function isPlainObject(val) {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Validate and normalize an entities array.
 * @param {unknown} entities
 * @param {string[]} errors
 * @returns {Array<{ id: string, name: string, type: string, sanctioned: boolean, riskWeight: number }>}
 */
function validateEntities(entities, errors) {
  if (!Array.isArray(entities) || entities.length === 0) {
    errors.push('entities must be a non-empty array');
    return [];
  }
  const seenIds = new Set();
  const normalized = [];
  for (let i = 0; i < entities.length; i += 1) {
    const item = entities[i];
    const prefix = `entities[${i}]`;
    if (!isPlainObject(item)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) {
      errors.push(`${prefix}.id must be a non-empty string`);
    } else if (seenIds.has(id)) {
      errors.push(`${prefix}.id duplicate entity id: ${id}`);
    } else {
      seenIds.add(id);
    }

    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) {
      errors.push(`${prefix}.name must be a non-empty string`);
    }

    const type = typeof item.type === 'string' ? item.type.trim() : '';
    if (!type) {
      errors.push(`${prefix}.type must be a non-empty string`);
    }

    let sanctioned = false;
    if (item.sanctioned !== undefined) {
      if (typeof item.sanctioned !== 'boolean') {
        errors.push(`${prefix}.sanctioned must be a boolean`);
      } else {
        sanctioned = item.sanctioned;
      }
    }

    let riskWeight = 0;
    if (item.riskWeight !== undefined) {
      if (
        typeof item.riskWeight !== 'number' ||
        !Number.isFinite(item.riskWeight) ||
        item.riskWeight < 0 ||
        item.riskWeight > 100
      ) {
        errors.push(
          `${prefix}.riskWeight must be a finite number between 0 and 100`,
        );
      } else {
        riskWeight = item.riskWeight;
      }
    }

    normalized.push({
      id,
      name,
      type,
      sanctioned,
      riskWeight,
    });
  }
  return normalized;
}

/**
 * Validate and normalize an edges array.
 * @param {unknown} edges
 * @param {string[]} errors
 * @returns {Array<{ from: string, to: string, relation: string, weight: number }>}
 */
function validateEdges(edges, errors) {
  if (!Array.isArray(edges)) {
    errors.push('edges must be an array');
    return [];
  }
  const normalized = [];
  for (let i = 0; i < edges.length; i += 1) {
    const item = edges[i];
    const prefix = `edges[${i}]`;
    if (!isPlainObject(item)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }
    const from = typeof item.from === 'string' ? item.from.trim() : '';
    if (!from) {
      errors.push(`${prefix}.from must be a non-empty string`);
    }

    const to = typeof item.to === 'string' ? item.to.trim() : '';
    if (!to) {
      errors.push(`${prefix}.to must be a non-empty string`);
    }

    const relation =
      typeof item.relation === 'string' ? item.relation.trim() : '';
    if (!relation) {
      errors.push(`${prefix}.relation must be a non-empty string`);
    }

    let weight = 1;
    if (item.weight !== undefined) {
      if (
        typeof item.weight !== 'number' ||
        !Number.isFinite(item.weight) ||
        item.weight < 0 ||
        item.weight > 100
      ) {
        errors.push(
          `${prefix}.weight must be a finite number between 0 and 100`,
        );
      } else {
        weight = item.weight;
      }
    }

    normalized.push({
      from,
      to,
      relation,
      weight,
    });
  }
  return normalized;
}

/**
 * Validate and normalize a rules array.
 * @param {unknown} rules
 * @param {string[]} errors
 * @returns {Array<{ id: string, dependsOn: string[], threshold: number, verified: boolean }>}
 */
function validateRules(rules, errors) {
  if (!Array.isArray(rules)) {
    errors.push('rules must be an array');
    return [];
  }
  const seenIds = new Set();
  const normalized = [];
  for (let i = 0; i < rules.length; i += 1) {
    const item = rules[i];
    const prefix = `rules[${i}]`;
    if (!isPlainObject(item)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) {
      errors.push(`${prefix}.id must be a non-empty string`);
    } else if (seenIds.has(id)) {
      errors.push(`${prefix}.id duplicate rule id: ${id}`);
    } else {
      seenIds.add(id);
    }

    let dependsOn = [];
    if (item.dependsOn !== undefined) {
      if (!Array.isArray(item.dependsOn)) {
        errors.push(
          `${prefix}.dependsOn must be an array of non-empty strings`,
        );
      } else {
        const deps = [];
        for (let j = 0; j < item.dependsOn.length; j += 1) {
          const dep = item.dependsOn[j];
          if (typeof dep !== 'string' || !dep.trim()) {
            errors.push(`${prefix}.dependsOn[${j}] must be a non-empty string`);
          } else {
            deps.push(dep.trim());
          }
        }
        dependsOn = deps;
      }
    }

    let threshold = 0;
    if (
      typeof item.threshold !== 'number' ||
      !Number.isFinite(item.threshold) ||
      item.threshold < 0 ||
      item.threshold > 100
    ) {
      errors.push(
        `${prefix}.threshold must be a finite number between 0 and 100`,
      );
    } else {
      threshold = item.threshold;
    }

    let verified = true;
    if (item.verified !== undefined) {
      if (typeof item.verified !== 'boolean') {
        errors.push(`${prefix}.verified must be a boolean`);
      } else {
        verified = item.verified;
      }
    }

    normalized.push({
      id,
      dependsOn,
      threshold,
      verified,
    });
  }
  return normalized;
}

/**
 * Validate input payload for creating an R32-F05 OSINT entity & sanctions graph record.
 * @param {unknown} input
 * @returns {{ ok: true, value: { title: string, status: string, entities: Array<object>, edges: Array<object>, rules: Array<object>, metadata: object } } | { ok: false, errors: string[] }}
 */
export function validateCreateF05Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a JSON object'] };
  }

  const errors = [];

  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title || title.length > 200) {
    errors.push('title must be a non-empty string up to 200 characters');
  }

  let status = 'active';
  if (input.status !== undefined) {
    if (
      typeof input.status !== 'string' ||
      !ALLOWED_STATUSES.has(input.status)
    ) {
      errors.push(
        `status must be one of: ${Array.from(ALLOWED_STATUSES).join(', ')}`,
      );
    } else {
      status = input.status;
    }
  }

  const entities = validateEntities(input.entities, errors);
  const edges =
    input.edges === undefined ? [] : validateEdges(input.edges, errors);
  const rules =
    input.rules === undefined ? [] : validateRules(input.rules, errors);

  let metadata = {};
  if (input.metadata !== undefined) {
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      metadata = input.metadata;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    value: {
      title,
      status,
      entities,
      edges,
      rules,
      metadata,
    },
  };
}

/**
 * Validate input payload for updating an R32-F05 OSINT entity & sanctions graph record.
 * @param {unknown} input
 * @returns {{ ok: true, value: { title?: string, status?: string, entities?: Array<object>, edges?: Array<object>, rules?: Array<object>, metadata?: object } } | { ok: false, errors: string[] }}
 */
export function validateUpdateF05Input(input) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['input must be a JSON object'] };
  }

  const errors = [];
  const value = {};
  let fieldCount = 0;

  if (input.title !== undefined) {
    fieldCount += 1;
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 200) {
      errors.push('title must be a non-empty string up to 200 characters');
    } else {
      value.title = title;
    }
  }

  if (input.status !== undefined) {
    fieldCount += 1;
    if (
      typeof input.status !== 'string' ||
      !ALLOWED_STATUSES.has(input.status)
    ) {
      errors.push(
        `status must be one of: ${Array.from(ALLOWED_STATUSES).join(', ')}`,
      );
    } else {
      value.status = input.status;
    }
  }

  if (input.entities !== undefined) {
    fieldCount += 1;
    value.entities = validateEntities(input.entities, errors);
  }

  if (input.edges !== undefined) {
    fieldCount += 1;
    value.edges = validateEdges(input.edges, errors);
  }

  if (input.rules !== undefined) {
    fieldCount += 1;
    value.rules = validateRules(input.rules, errors);
  }

  if (input.metadata !== undefined) {
    fieldCount += 1;
    if (!isPlainObject(input.metadata)) {
      errors.push('metadata must be a plain object');
    } else {
      value.metadata = input.metadata;
    }
  }

  if (fieldCount === 0) {
    errors.push(
      'at least one updatable field (title, status, entities, edges, rules, metadata) must be provided',
    );
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return { ok: true, value };
}
