import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F38_TABLE = 'gods_eye_web_workspace_sessions_f38';
export const F38_ONBOARDING_TABLE = 'gods_eye_f38_onboarding_steps';
export const F38_CONTRACT = 'contracts.ui.webshell.npm.v1';
export const F38_EVENT_TYPE = 'com.aether.r32.standalone_web_application.v1';

const FEATURE_ID = 'R32-F38';

function deriveStepId(tenantId, sessionId, stepKey) {
  const hash = crypto
    .createHash('sha256')
    .update(`${tenantId}:${sessionId}:${stepKey}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
  return `onb_${hash}`;
}

function hydrateStepRow(row) {
  if (!row) return null;
  let prefs = {};
  try {
    prefs = row.prefs_json ? JSON.parse(row.prefs_json) : {};
  } catch {
    prefs = {};
  }
  return {
    id: row.id,
    tenantId: row.tenant_id,
    sessionId: row.session_id,
    stepKey: row.step_key,
    routePath: row.route_path,
    completed: Boolean(row.completed),
    prefs,
    wcagStatus: row.wcag_status,
    checksum: row.checksum,
    updatedAt: row.updated_at,
  };
}

/**
 * Create the SQLite-backed persistence adapter for R32-F38 (Standalone Web Application).
 * Wraps the shared repository for `gods_eye_web_workspace_sessions_f38` and adds
 * prepared statements for `gods_eye_f38_onboarding_steps`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 */
export function createF38Adapter(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw new Error(
      'createF38Adapter requires a live SQLite DatabaseSync instance',
    );
  }

  const repo = createSqliteRepository({
    db,
    tableName: F38_TABLE,
    featureId: FEATURE_ID,
    eventType: F38_EVENT_TYPE,
  });

  const upsertStepStmt = db.prepare(
    `INSERT INTO ${F38_ONBOARDING_TABLE}
      (id, tenant_id, session_id, step_key, route_path, completed, prefs_json, wcag_status, checksum, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, id) DO UPDATE SET
       session_id = excluded.session_id,
       step_key = excluded.step_key,
       route_path = excluded.route_path,
       completed = excluded.completed,
       prefs_json = excluded.prefs_json,
       wcag_status = excluded.wcag_status,
       checksum = excluded.checksum,
       updated_at = excluded.updated_at`,
  );

  const getStepStmt = db.prepare(
    `SELECT id, tenant_id, session_id, step_key, route_path, completed, prefs_json, wcag_status, checksum, updated_at
     FROM ${F38_ONBOARDING_TABLE}
     WHERE tenant_id = ? AND id = ?`,
  );

  const listStepsBySessionStmt = db.prepare(
    `SELECT id, tenant_id, session_id, step_key, route_path, completed, prefs_json, wcag_status, checksum, updated_at
     FROM ${F38_ONBOARDING_TABLE}
     WHERE tenant_id = ? AND session_id = ?
     ORDER BY updated_at DESC, rowid DESC
     LIMIT ?`,
  );

  const listStepsByTenantStmt = db.prepare(
    `SELECT id, tenant_id, session_id, step_key, route_path, completed, prefs_json, wcag_status, checksum, updated_at
     FROM ${F38_ONBOARDING_TABLE}
     WHERE tenant_id = ?
     ORDER BY updated_at DESC, rowid DESC
     LIMIT ?`,
  );

  const deleteStepsForSessionStmt = db.prepare(
    `DELETE FROM ${F38_ONBOARDING_TABLE}
     WHERE tenant_id = ? AND session_id = ?`,
  );

  const countStepsByTenantStmt = db.prepare(
    `SELECT COUNT(*) AS cnt
     FROM ${F38_ONBOARDING_TABLE}
     WHERE tenant_id = ?`,
  );

  const countCompletedStepsByTenantStmt = db.prepare(
    `SELECT COUNT(*) AS cnt
     FROM ${F38_ONBOARDING_TABLE}
     WHERE tenant_id = ? AND completed = 1`,
  );

  const countStepsBySessionStmt = db.prepare(
    `SELECT COUNT(*) AS cnt
     FROM ${F38_ONBOARDING_TABLE}
     WHERE tenant_id = ? AND session_id = ?`,
  );

  const countCompletedStepsBySessionStmt = db.prepare(
    `SELECT COUNT(*) AS cnt
     FROM ${F38_ONBOARDING_TABLE}
     WHERE tenant_id = ? AND session_id = ? AND completed = 1`,
  );

  function digestPayload(value) {
    return sha256Json(value);
  }

  function upsertStep({
    tenantId,
    sessionId,
    stepKey,
    routePath,
    completed = false,
    prefs = {},
    wcagStatus = 'aa-pass',
    id,
    updatedAt,
  }) {
    const stepId = id || deriveStepId(tenantId, sessionId, stepKey);
    const completedFlag = completed ? 1 : 0;
    const normalizedPrefs =
      prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
    const now = updatedAt || new Date().toISOString();
    const checksum = digestPayload({
      id: stepId,
      tenantId,
      sessionId,
      stepKey,
      routePath,
      completed: Boolean(completedFlag),
      prefs: normalizedPrefs,
      wcagStatus,
    });

    upsertStepStmt.run(
      stepId,
      tenantId,
      sessionId,
      stepKey,
      routePath,
      completedFlag,
      JSON.stringify(normalizedPrefs),
      wcagStatus,
      checksum,
      now,
    );

    return hydrateStepRow(getStepStmt.get(tenantId, stepId));
  }

  function listSteps({ tenantId, sessionId = null, limit = 50 }) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const rows = sessionId
      ? listStepsBySessionStmt.all(tenantId, sessionId, safeLimit)
      : listStepsByTenantStmt.all(tenantId, safeLimit);
    return rows.map(hydrateStepRow);
  }

  function deleteStepsForSession({ tenantId, sessionId }) {
    const res = deleteStepsForSessionStmt.run(tenantId, sessionId);
    return { deletedCount: Number(res?.changes || 0) };
  }

  function countSteps({ tenantId, sessionId = null, completedOnly = false }) {
    let row;
    if (sessionId) {
      row = completedOnly
        ? countCompletedStepsBySessionStmt.get(tenantId, sessionId)
        : countStepsBySessionStmt.get(tenantId, sessionId);
    } else {
      row = completedOnly
        ? countCompletedStepsByTenantStmt.get(tenantId)
        : countStepsByTenantStmt.get(tenantId);
    }
    return Number(row?.cnt || 0);
  }

  return {
    tableName: F38_TABLE,
    onboardingTableName: F38_ONBOARDING_TABLE,
    contract: F38_CONTRACT,
    eventType: F38_EVENT_TYPE,
    featureId: FEATURE_ID,
    create: repo.create.bind(repo),
    getById: repo.getById.bind(repo),
    list: repo.list.bind(repo),
    update: repo.update.bind(repo),
    delete: repo.delete.bind(repo),
    getIdempotent: repo.getIdempotent.bind(repo),
    saveIdempotent: repo.saveIdempotent.bind(repo),
    recordUsage: repo.recordUsage.bind(repo),
    getUsageSummary: repo.getUsageSummary.bind(repo),
    listAuditEvents: repo.listAuditEvents.bind(repo),
    upsertStep,
    listSteps,
    deleteStepsForSession,
    countSteps,
    digestPayload,
  };
}
