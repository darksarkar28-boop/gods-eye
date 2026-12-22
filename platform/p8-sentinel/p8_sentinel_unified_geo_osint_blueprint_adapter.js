import crypto from 'node:crypto';
import { createSqliteRepository, sha256Json } from '../../core/db/sqliteClient.js';

export const F78_TABLE = 'gods_eye_p8_sentinel_f78';
export const F78_SYNCS_TABLE = 'gods_eye_f78_blueprint_syncs';
export const F78_CONTRACT = 'internal.core.v1';
export const F78_EVENT_TYPE = 'com.aether.r32.p8_sentinel_unified_geo_osint_blueprint.v1';

export function createF78Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F78_TABLE,
    featureId: 'R32-F78',
    eventType: F78_EVENT_TYPE,
  });

  const insertStmt = db.prepare(`
    INSERT INTO ${F78_SYNCS_TABLE} (
      id, tenant_id, blueprint_id, modules_json, offline_fallback_mode,
      e2ee_ciphertext, e2ee_iv, e2ee_tag, parity_pct, checksum, synced_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listStmt = db.prepare(`
    SELECT id, tenant_id, blueprint_id, modules_json, offline_fallback_mode,
           e2ee_ciphertext, e2ee_iv, e2ee_tag, parity_pct, checksum, synced_at
    FROM ${F78_SYNCS_TABLE}
    WHERE tenant_id = ? AND blueprint_id = ?
    ORDER BY synced_at DESC
    LIMIT ?
  `);

  const deleteStmt = db.prepare(`
    DELETE FROM ${F78_SYNCS_TABLE} WHERE tenant_id = ? AND blueprint_id = ?
  `);

  const countStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${F78_SYNCS_TABLE} WHERE tenant_id = ?
  `);

  return {
    table: F78_TABLE,
    syncsTable: F78_SYNCS_TABLE,
    contract: F78_CONTRACT,
    eventType: F78_EVENT_TYPE,
    repo,
    create: (p) => repo.create(p),
    get: (p) => repo.getById(p),
    list: (p) => repo.list(p),
    update: (p) => repo.update(p),
    remove: ({ tenantId, actorId, id }) => {
      deleteStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertSync({ tenantId, blueprintId, modules, offlineFallbackMode, e2eeCiphertext, e2eeIv, e2eeTag, parityPct, syncedAt }) {
      const id = `f78_sync_${crypto.randomUUID().slice(0, 12)}`;
      const ts = syncedAt || new Date().toISOString();
      const modulesJson = JSON.stringify(modules || []);
      const checksum = sha256Json({ id, tenantId, blueprintId, modulesJson, offlineFallbackMode, e2eeCiphertext, e2eeIv, e2eeTag, parityPct, ts });
      insertStmt.run(id, tenantId, blueprintId, modulesJson, offlineFallbackMode, e2eeCiphertext, e2eeIv, e2eeTag, parityPct, checksum, ts);
      return { id, tenantId, blueprintId, modules: modules || [], offlineFallbackMode, e2eeCiphertext, e2eeIv, e2eeTag, parityPct, checksum, syncedAt: ts };
    },
    listSyncs(tenantId, blueprintId, limit = 50) {
      return listStmt.all(tenantId, blueprintId, Math.max(1, Math.min(200, Number(limit) || 50))).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        blueprintId: r.blueprint_id,
        modules: JSON.parse(r.modules_json || '[]'),
        offlineFallbackMode: r.offline_fallback_mode,
        e2eeCiphertext: r.e2ee_ciphertext,
        e2eeIv: r.e2ee_iv,
        e2eeTag: r.e2ee_tag,
        parityPct: r.parity_pct,
        checksum: r.checksum,
        syncedAt: r.synced_at,
      }));
    },
    countSyncs(tenantId) {
      return Number(countStmt.get(tenantId)?.cnt || 0);
    },
  };
}
