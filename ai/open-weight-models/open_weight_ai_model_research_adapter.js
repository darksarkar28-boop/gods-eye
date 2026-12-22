import crypto from 'node:crypto';
import { createSqliteRepository, sha256Json } from '../../core/db/sqliteClient.js';

export const F79_TABLE = 'gods_eye_open_weight_models_f79';
export const F79_AUDITS_TABLE = 'gods_eye_f79_license_audits';
export const F79_CONTRACT = 'internal.core.v1';
export const F79_EVENT_TYPE = 'com.aether.r32.open_weight_ai_model_research.v1';

export function createF79Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F79_TABLE,
    featureId: 'R32-F79',
    eventType: F79_EVENT_TYPE,
  });

  const insertStmt = db.prepare(`
    INSERT INTO ${F79_AUDITS_TABLE} (
      id, tenant_id, model_record_id, model_name, weight_license,
      tier_profile, quarantined, estimated_cost_usd, attestation_sig, checksum, audited_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listStmt = db.prepare(`
    SELECT id, tenant_id, model_record_id, model_name, weight_license,
           tier_profile, quarantined, estimated_cost_usd, attestation_sig, checksum, audited_at
    FROM ${F79_AUDITS_TABLE}
    WHERE tenant_id = ? AND model_record_id = ?
    ORDER BY audited_at DESC
    LIMIT ?
  `);

  const deleteStmt = db.prepare(`
    DELETE FROM ${F79_AUDITS_TABLE} WHERE tenant_id = ? AND model_record_id = ?
  `);

  const countStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${F79_AUDITS_TABLE} WHERE tenant_id = ?
  `);

  return {
    table: F79_TABLE,
    auditsTable: F79_AUDITS_TABLE,
    contract: F79_CONTRACT,
    eventType: F79_EVENT_TYPE,
    repo,
    create: (p) => repo.create(p),
    get: (p) => repo.getById(p),
    list: (p) => repo.list(p),
    update: (p) => repo.update(p),
    remove: ({ tenantId, actorId, id }) => {
      deleteStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertAudit({ tenantId, modelRecordId, modelName, weightLicense, tierProfile, quarantined, estimatedCostUsd, attestationSig, auditedAt }) {
      const id = `f79_aud_${crypto.randomUUID().slice(0, 12)}`;
      const ts = auditedAt || new Date().toISOString();
      const checksum = sha256Json({ id, tenantId, modelRecordId, modelName, weightLicense, tierProfile, quarantined, estimatedCostUsd, attestationSig, ts });
      insertStmt.run(id, tenantId, modelRecordId, modelName, weightLicense, tierProfile, quarantined ? 1 : 0, estimatedCostUsd, attestationSig, checksum, ts);
      return { id, tenantId, modelRecordId, modelName, weightLicense, tierProfile, quarantined: Boolean(quarantined), estimatedCostUsd, attestationSig, checksum, auditedAt: ts };
    },
    listAudits(tenantId, modelRecordId, limit = 50) {
      return listStmt.all(tenantId, modelRecordId, Math.max(1, Math.min(200, Number(limit) || 50))).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        modelRecordId: r.model_record_id,
        modelName: r.model_name,
        weightLicense: r.weight_license,
        tierProfile: r.tier_profile,
        quarantined: Boolean(r.quarantined),
        estimatedCostUsd: r.estimated_cost_usd,
        attestationSig: r.attestation_sig,
        checksum: r.checksum,
        auditedAt: r.audited_at,
      }));
    },
    countAudits(tenantId) {
      return Number(countStmt.get(tenantId)?.cnt || 0);
    },
  };
}
