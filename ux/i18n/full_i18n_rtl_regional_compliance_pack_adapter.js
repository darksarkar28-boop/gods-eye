import crypto from 'node:crypto';
import { createSqliteRepository } from '../../core/db/sqliteClient.js';

export const F33_TABLE = 'gods_eye_i18n_override_bundles_f33';
export const F33_PROFILES_TABLE = 'gods_eye_f33_compliance_profiles';
export const F33_CONTRACT = 'internal.core.v1';
export const F33_EVENT_TYPE =
  'com.aether.r32.full_i18n_rtl_regional_compliance_pack.v1';

/**
 * Map a gods_eye_f33_compliance_profiles SQLite row to a domain object.
 * @param {Record<string, unknown> | undefined} row
 */
function mapProfileRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    tenantId: row.tenant_id,
    locale: row.locale,
    direction: row.direction,
    regionCode: row.region_code,
    framework: row.framework,
    gzipBytes: Number(row.gzip_bytes),
    messages: JSON.parse(String(row.messages_json || '{}')),
    policy: JSON.parse(String(row.policy_json || '{}')),
    checksum: row.checksum,
    updatedAt: row.updated_at,
  };
}

/**
 * Create the Layer 1 SQLite adapter for R32-F33 (Full i18n, RTL & Regional Compliance Pack).
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF33Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F33_TABLE,
    featureId: 'R32-F33',
    eventType: F33_EVENT_TYPE,
  });

  const upsertProfileStmt = db.prepare(`
    INSERT INTO ${F33_PROFILES_TABLE} (
      id,
      tenant_id,
      locale,
      direction,
      region_code,
      framework,
      gzip_bytes,
      messages_json,
      policy_json,
      checksum,
      updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(tenant_id, locale, region_code) DO UPDATE SET
      direction = excluded.direction,
      framework = excluded.framework,
      gzip_bytes = excluded.gzip_bytes,
      messages_json = excluded.messages_json,
      policy_json = excluded.policy_json,
      checksum = excluded.checksum,
      updated_at = excluded.updated_at
  `);

  const getProfileStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      locale,
      direction,
      region_code,
      framework,
      gzip_bytes,
      messages_json,
      policy_json,
      checksum,
      updated_at
    FROM ${F33_PROFILES_TABLE}
    WHERE tenant_id = ? AND locale = ? AND region_code = ?
  `);

  const listProfilesStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      locale,
      direction,
      region_code,
      framework,
      gzip_bytes,
      messages_json,
      policy_json,
      checksum,
      updated_at
    FROM ${F33_PROFILES_TABLE}
    WHERE tenant_id = ?
    ORDER BY updated_at DESC
    LIMIT ?
  `);

  const countProfilesStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F33_PROFILES_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    repo,
    create: (params) => repo.create(params),
    getById: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    delete: (params) => repo.delete(params),
    checkIdempotency: (params) => repo.getIdempotent(params),
    saveIdempotency: (params) => repo.saveIdempotent(params),

    /**
     * Insert or update a regional compliance profile in SQLite.
     */
    upsertComplianceProfile({
      tenantId,
      locale,
      direction,
      regionCode,
      framework,
      gzipBytes,
      messages = {},
      policy = {},
      checksum,
    }) {
      const id = `prof_${crypto.randomUUID()}`;
      const updatedAt = new Date().toISOString();
      upsertProfileStmt.run(
        id,
        tenantId,
        locale,
        direction,
        regionCode,
        framework,
        gzipBytes,
        JSON.stringify(messages),
        JSON.stringify(policy),
        checksum,
        updatedAt,
      );
      return mapProfileRow(getProfileStmt.get(tenantId, locale, regionCode));
    },

    /**
     * Fetch a single compliance profile by composite primary key.
     */
    getComplianceProfile({ tenantId, locale, regionCode }) {
      return mapProfileRow(getProfileStmt.get(tenantId, locale, regionCode));
    },

    /**
     * List compliance profiles for a tenant ordered by most recently updated.
     */
    listComplianceProfiles({ tenantId, limit = 50 }) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
      return listProfilesStmt
        .all(tenantId, safeLimit)
        .map((row) => mapProfileRow(row));
    },

    /**
     * Count compliance profiles persisted for a tenant.
     */
    countComplianceProfiles(tenantId) {
      const row = countProfilesStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },
  };
}
