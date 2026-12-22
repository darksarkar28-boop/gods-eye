import crypto from 'node:crypto';
import { createSqliteRepository, sha256Json } from '../../core/db/sqliteClient.js';

export const F76_TABLE = 'gods_eye_chokepoint_risk_f76';
export const F76_FORECASTS_TABLE = 'gods_eye_f76_risk_forecasts';
export const F76_CONTRACT = 'internal.core.v1';
export const F76_EVENT_TYPE = 'com.aether.r32.predictive_chokepoint_conflict_risk_index.v1';

export function createF76Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F76_TABLE,
    featureId: 'R32-F76',
    eventType: F76_EVENT_TYPE,
  });

  const insertStmt = db.prepare(`
    INSERT INTO ${F76_FORECASTS_TABLE} (
      id, tenant_id, chokepoint_id, corridor_code, risk_score,
      walk_forward_auc, horizon_days, factors_json, signature, checksum, scored_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listStmt = db.prepare(`
    SELECT id, tenant_id, chokepoint_id, corridor_code, risk_score,
           walk_forward_auc, horizon_days, factors_json, signature, checksum, scored_at
    FROM ${F76_FORECASTS_TABLE}
    WHERE tenant_id = ? AND chokepoint_id = ?
    ORDER BY scored_at DESC
    LIMIT ?
  `);

  const deleteStmt = db.prepare(`
    DELETE FROM ${F76_FORECASTS_TABLE} WHERE tenant_id = ? AND chokepoint_id = ?
  `);

  const countStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${F76_FORECASTS_TABLE} WHERE tenant_id = ?
  `);

  return {
    table: F76_TABLE,
    forecastsTable: F76_FORECASTS_TABLE,
    contract: F76_CONTRACT,
    eventType: F76_EVENT_TYPE,
    repo,
    create: (p) => repo.create(p),
    get: (p) => repo.getById(p),
    list: (p) => repo.list(p),
    update: (p) => repo.update(p),
    remove: ({ tenantId, actorId, id }) => {
      deleteStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertForecast({ tenantId, chokepointId, corridorCode, riskScore, walkForwardAuc, horizonDays, factors, signature, scoredAt }) {
      const id = `f76_fc_${crypto.randomUUID().slice(0, 12)}`;
      const ts = scoredAt || new Date().toISOString();
      const factorsJson = JSON.stringify(factors || {});
      const checksum = sha256Json({ id, tenantId, chokepointId, corridorCode, riskScore, walkForwardAuc, horizonDays, factorsJson, signature, ts });
      insertStmt.run(id, tenantId, chokepointId, corridorCode, riskScore, walkForwardAuc, horizonDays, factorsJson, signature, checksum, ts);
      return { id, tenantId, chokepointId, corridorCode, riskScore, walkForwardAuc, horizonDays, factors: factors || {}, signature, checksum, scoredAt: ts };
    },
    listForecasts(tenantId, chokepointId, limit = 50) {
      return listStmt.all(tenantId, chokepointId, Math.max(1, Math.min(200, Number(limit) || 50))).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        chokepointId: r.chokepoint_id,
        corridorCode: r.corridor_code,
        riskScore: r.risk_score,
        walkForwardAuc: r.walk_forward_auc,
        horizonDays: r.horizon_days,
        factors: JSON.parse(r.factors_json || '{}'),
        signature: r.signature,
        checksum: r.checksum,
        scoredAt: r.scored_at,
      }));
    },
    countForecasts(tenantId) {
      return Number(countStmt.get(tenantId)?.cnt || 0);
    },
  };
}
