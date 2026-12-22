import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F50_TABLE = 'gods_eye_osint_verifications_f50';
export const F50_CONTRACT = 'internal.core.v1';
export const F50_EVENT_TYPE =
  'com.aether.r32.multi_feed_osint_triangulation_verify.v1';

const CORROBORATIONS_TABLE = 'gods_eye_f50_source_corroborations';

/**
 * Layer 1 SQLite persistence adapter for R32-F50
 * (Multi-Feed OSINT Triangulation & Verify).
 */
export function createF50Adapter(db) {
  if (!db) throw new Error('createF50Adapter requires a SQLite db instance');

  const repo = createSqliteRepository({
    db,
    tableName: F50_TABLE,
    featureId: 'R32-F50',
    eventType: F50_EVENT_TYPE,
  });

  const insertCorroborationStmt = db.prepare(`
    INSERT INTO ${CORROBORATIONS_TABLE} (
      id, tenant_id, verification_id, source_id, source_type,
      credibility_score, geo_corroborated, quorum_met, false_alert_risk,
      checksum, verified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listCorroborationsStmt = db.prepare(`
    SELECT id, tenant_id, verification_id, source_id, source_type,
           credibility_score, geo_corroborated, quorum_met, false_alert_risk,
           checksum, verified_at
    FROM ${CORROBORATIONS_TABLE}
    WHERE tenant_id = ? AND verification_id = ?
    ORDER BY verified_at DESC
    LIMIT ?
  `);

  const deleteCorroborationsStmt = db.prepare(`
    DELETE FROM ${CORROBORATIONS_TABLE}
    WHERE tenant_id = ? AND verification_id = ?
  `);

  const countCorroborationsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt FROM ${CORROBORATIONS_TABLE} WHERE tenant_id = ?
  `);

  function mapCorroborationRow(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      verificationId: row.verification_id,
      sourceId: row.source_id,
      sourceType: row.source_type,
      credibilityScore: Number(row.credibility_score),
      geoCorroborated: Boolean(row.geo_corroborated),
      quorumMet: Boolean(row.quorum_met),
      falseAlertRisk: Number(row.false_alert_risk),
      checksum: row.checksum,
      verifiedAt: row.verified_at,
    };
  }

  return {
    repo,

    insertCorroboration(tenantId, event) {
      const id = `cor_${crypto.randomBytes(8).toString('hex')}`;
      const verifiedAt = new Date().toISOString();
      const credibilityScore = Number(event.credibilityScore ?? 0);
      const geoCorroborated = Boolean(event.geoCorroborated);
      const quorumMet = Boolean(event.quorumMet);
      const falseAlertRisk = Number(event.falseAlertRisk ?? 1);
      const checksum = sha256Json({
        id,
        tenantId,
        verificationId: event.verificationId,
        sourceId: event.sourceId,
        sourceType: event.sourceType,
        credibilityScore,
        geoCorroborated,
        quorumMet,
        falseAlertRisk,
        verifiedAt,
      });

      insertCorroborationStmt.run(
        id,
        tenantId,
        event.verificationId,
        event.sourceId,
        event.sourceType,
        credibilityScore,
        geoCorroborated ? 1 : 0,
        quorumMet ? 1 : 0,
        falseAlertRisk,
        checksum,
        verifiedAt,
      );

      return {
        id,
        tenantId,
        verificationId: event.verificationId,
        sourceId: event.sourceId,
        sourceType: event.sourceType,
        credibilityScore,
        geoCorroborated,
        quorumMet,
        falseAlertRisk,
        checksum,
        verifiedAt,
      };
    },

    listCorroborations(tenantId, verificationId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listCorroborationsStmt
        .all(tenantId, verificationId, safeLimit)
        .map(mapCorroborationRow);
    },

    deleteCorroborationsForVerification(tenantId, verificationId) {
      deleteCorroborationsStmt.run(tenantId, verificationId);
    },

    countCorroborations(tenantId) {
      return Number(countCorroborationsStmt.get(tenantId)?.cnt ?? 0);
    },

    recordUsageLedger(entry) {
      return repo.recordUsage(entry);
    },
  };
}
