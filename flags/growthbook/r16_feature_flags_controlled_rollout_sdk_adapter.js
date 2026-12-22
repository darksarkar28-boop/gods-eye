import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const FEATURE_ID = 'R32-F25';
export const CONTRACT = 'OWN-14';
export const CONTRACT_SCHEMA = 'contracts.telemetry.otel.v1';
export const EVENT_TYPE =
  'com.aether.r32.r16_feature_flags_controlled_rollout_sdk.v1';
export const PRIMARY_TABLE = 'gods_eye_experiment_assignments_f25';
export const RULES_TABLE = 'gods_eye_f25_flag_rules';
export const DEFAULT_VARIANT = 'control';
export const LOCAL_SLA_MS = 2;

/**
 * Pure JavaScript MurmurHash3 (x86 32-bit) using Math.imul.
 * Returns an unsigned 32-bit integer for deterministic sticky bucketing.
 * @param {string} key
 * @param {number} [seed=0]
 * @returns {number}
 */
export function murmurHash3_32(key, seed = 0) {
  const bytes = Buffer.from(String(key ?? ''), 'utf8');
  const len = bytes.length;
  const nblocks = len >> 2;

  let h1 = seed >>> 0;
  const c1 = 0xcc9e2d51;
  const c2 = 0x1b873593;

  for (let i = 0; i < nblocks; i += 1) {
    const idx = i << 2;
    let k1 =
      (bytes[idx] & 0xff) |
      ((bytes[idx + 1] & 0xff) << 8) |
      ((bytes[idx + 2] & 0xff) << 16) |
      ((bytes[idx + 3] & 0xff) << 24);

    k1 = Math.imul(k1, c1);
    k1 = (k1 << 15) | (k1 >>> 17);
    k1 = Math.imul(k1, c2);

    h1 ^= k1;
    h1 = (h1 << 13) | (h1 >>> 19);
    h1 = (Math.imul(h1, 5) + 0xe6546b64) | 0;
  }

  let k1 = 0;
  const tailIndex = nblocks << 2;
  switch (len & 3) {
    case 3:
      k1 ^= (bytes[tailIndex + 2] & 0xff) << 16;
    // falls through
    case 2:
      k1 ^= (bytes[tailIndex + 1] & 0xff) << 8;
    // falls through
    case 1:
      k1 ^= bytes[tailIndex] & 0xff;
      k1 = Math.imul(k1, c1);
      k1 = (k1 << 15) | (k1 >>> 17);
      k1 = Math.imul(k1, c2);
      h1 ^= k1;
      break;
    default:
      break;
  }

  h1 ^= len;
  h1 ^= h1 >>> 16;
  h1 = Math.imul(h1, 0x85ebca6b);
  h1 ^= h1 >>> 13;
  h1 = Math.imul(h1, 0xc2b2ae35);
  h1 ^= h1 >>> 16;

  return h1 >>> 0;
}

/**
 * Compute deterministic sticky bucket in [0, 100) using MurmurHash3 32-bit.
 * @param {string} flagKey
 * @param {string} subjectKey
 * @param {string} [salt='']
 * @returns {{ hash: number, bucket: number }}
 */
export function computeStickyBucket(flagKey, subjectKey, salt = '') {
  const input = `${salt}:${flagKey}:${subjectKey}`;
  const hash = murmurHash3_32(input, 0);
  const bucket = (hash % 10000) / 100;
  return { hash, bucket };
}

/**
 * Evaluate declarative targeting rules against subject attributes.
 * @param {Record<string, unknown>} targeting
 * @param {Record<string, unknown>} attributes
 * @returns {{ matched: boolean, reason: string }}
 */
export function matchesTargeting(targeting = {}, attributes = {}) {
  if (!targeting || typeof targeting !== 'object') {
    return { matched: true, reason: 'no_targeting_rules' };
  }
  const entries = Object.entries(targeting);
  if (entries.length === 0) {
    return { matched: true, reason: 'no_targeting_rules' };
  }
  const attrs = attributes && typeof attributes === 'object' ? attributes : {};

  for (const [attrKey, rule] of entries) {
    const actual = attrs[attrKey];
    if (Array.isArray(rule)) {
      if (!rule.includes(actual)) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      continue;
    }
    if (rule !== null && typeof rule === 'object') {
      if ('exists' in rule) {
        const exists = actual !== undefined && actual !== null;
        if (Boolean(rule.exists) !== exists) {
          return { matched: false, reason: `targeting_mismatch:${attrKey}` };
        }
      }
      if ('eq' in rule && actual !== rule.eq) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      if ('neq' in rule && actual === rule.neq) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      if (
        'in' in rule &&
        (!Array.isArray(rule.in) || !rule.in.includes(actual))
      ) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      if (
        'notIn' in rule &&
        Array.isArray(rule.notIn) &&
        rule.notIn.includes(actual)
      ) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      if ('gt' in rule && !(Number(actual) > Number(rule.gt))) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      if ('gte' in rule && !(Number(actual) >= Number(rule.gte))) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      if ('lt' in rule && !(Number(actual) < Number(rule.lt))) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      if ('lte' in rule && !(Number(actual) <= Number(rule.lte))) {
        return { matched: false, reason: `targeting_mismatch:${attrKey}` };
      }
      continue;
    }
    if (actual !== rule) {
      return { matched: false, reason: `targeting_mismatch:${attrKey}` };
    }
  }

  return { matched: true, reason: 'targeting_matched' };
}

/**
 * Deterministically select a variant given a bucket in [0, 100) and rolloutPct.
 * @param {{ variants?: string[], bucket: number, rolloutPct: number }} params
 * @returns {{ variant: string, inRollout: boolean }}
 */
export function selectVariant({ variants, bucket, rolloutPct }) {
  const normalized =
    Array.isArray(variants) && variants.length > 0
      ? variants
      : [DEFAULT_VARIANT, 'treatment'];
  const safeDefault = normalized[0] || DEFAULT_VARIANT;

  if (rolloutPct <= 0 || bucket >= rolloutPct) {
    return { variant: safeDefault, inRollout: false };
  }

  if (normalized.length === 1) {
    return { variant: normalized[0], inRollout: true };
  }

  const ratio = bucket / rolloutPct;
  const idx = Math.min(
    normalized.length - 1,
    Math.max(0, Math.floor(ratio * normalized.length)),
  );
  return { variant: normalized[idx], inRollout: true };
}

function hydrateRule(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    flagKey: row.flag_key,
    enabled: Boolean(row.enabled),
    rolloutPct: Number(row.rollout_pct),
    variants: JSON.parse(row.variants_json || '["control","treatment"]'),
    targeting: JSON.parse(row.targeting_json || '{}'),
    salt: row.salt,
    version: Number(row.version),
    updatedAt: row.updated_at,
  };
}

/**
 * Layer 1 SQLite persistence & GrowthBook-compatible adapter for R32-F25.
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF25Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: PRIMARY_TABLE,
    featureId: FEATURE_ID,
    eventType: EVENT_TYPE,
  });

  const getRuleStmt = db.prepare(
    `SELECT * FROM ${RULES_TABLE} WHERE tenant_id = ? AND flag_key = ?`,
  );
  const listRulesStmt = db.prepare(
    `SELECT * FROM ${RULES_TABLE} WHERE tenant_id = ? ORDER BY updated_at DESC, flag_key ASC`,
  );
  const insertRuleStmt = db.prepare(
    `INSERT INTO ${RULES_TABLE}
      (id, tenant_id, flag_key, enabled, rollout_pct, variants_json, targeting_json, salt, version, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
  );
  const updateRuleStmt = db.prepare(
    `UPDATE ${RULES_TABLE}
     SET enabled = ?, rollout_pct = ?, variants_json = ?, targeting_json = ?, salt = ?, version = ?, updated_at = ?
     WHERE tenant_id = ? AND flag_key = ?`,
  );

  return {
    repo,
    sha256Json,

    getRule(tenantId, flagKey) {
      return hydrateRule(getRuleStmt.get(tenantId, flagKey));
    },

    listRules(tenantId) {
      return listRulesStmt.all(tenantId).map(hydrateRule);
    },

    upsertRule({
      tenantId,
      flagKey,
      enabled = true,
      rolloutPct = 100,
      variants = [DEFAULT_VARIANT, 'treatment'],
      targeting = {},
      salt,
    }) {
      const existing = hydrateRule(getRuleStmt.get(tenantId, flagKey));
      const now = new Date().toISOString();
      const resolvedSalt =
        salt !== undefined && salt !== null && String(salt).length > 0
          ? String(salt)
          : existing?.salt || `${tenantId}:${flagKey}:v1`;
      const enabledInt = enabled ? 1 : 0;
      const variantsJson = JSON.stringify(variants);
      const targetingJson = JSON.stringify(targeting || {});

      if (!existing) {
        const id = crypto.randomUUID();
        insertRuleStmt.run(
          id,
          tenantId,
          flagKey,
          enabledInt,
          rolloutPct,
          variantsJson,
          targetingJson,
          resolvedSalt,
          now,
        );
      } else {
        updateRuleStmt.run(
          enabledInt,
          rolloutPct,
          variantsJson,
          targetingJson,
          resolvedSalt,
          existing.version + 1,
          now,
          tenantId,
          flagKey,
        );
      }

      return hydrateRule(getRuleStmt.get(tenantId, flagKey));
    },
  };
}
