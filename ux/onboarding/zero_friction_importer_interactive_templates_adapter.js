import crypto from 'node:crypto';
import { createSqliteRepository } from '../../core/db/sqliteClient.js';

export const F19_TABLE = 'gods_eye_onboarding_progress_f19';
export const F19_IMPORTS_TABLE = 'gods_eye_f19_imported_datasets';
export const F19_CONTRACT = 'internal.core.v1';
export const F19_EVENT_TYPE =
  'com.aether.r32.zero_friction_importer_interactive_templates.v1';

export function createF19Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F19_TABLE,
    featureId: 'R32-F19',
    eventType: F19_EVENT_TYPE,
  });

  const insertImportStmt = db.prepare(`
    INSERT INTO ${F19_IMPORTS_TABLE} (
      id, tenant_id, source_format, template_id, record_count,
      normalized_json, checksum, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listImportsStmt = db.prepare(`
    SELECT * FROM ${F19_IMPORTS_TABLE}
    WHERE tenant_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `);

  const getImportStmt = db.prepare(`
    SELECT * FROM ${F19_IMPORTS_TABLE}
    WHERE tenant_id = ? AND id = ?
  `);

  function hydrateImport(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      sourceFormat: row.source_format,
      templateId: row.template_id ?? null,
      recordCount: Number(row.record_count),
      records: JSON.parse(row.normalized_json),
      checksum: row.checksum,
      createdBy: row.created_by,
      createdAt: row.created_at,
    };
  }

  function saveImport({
    tenantId,
    sourceFormat,
    templateId = null,
    records,
    createdBy,
  }) {
    const id = `imp_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const normalizedJson = JSON.stringify(records);
    const checksum = crypto
      .createHash('sha256')
      .update(`${sourceFormat}|${templateId || ''}|${normalizedJson}`)
      .digest('hex');

    insertImportStmt.run(
      id,
      tenantId,
      sourceFormat,
      templateId || null,
      records.length,
      normalizedJson,
      checksum,
      createdBy || 'system',
      createdAt,
    );

    return hydrateImport(getImportStmt.get(tenantId, id));
  }

  function listImports(tenantId, { limit = 25 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    return listImportsStmt.all(tenantId, safeLimit).map(hydrateImport);
  }

  function getImportById(tenantId, id) {
    return hydrateImport(getImportStmt.get(tenantId, id));
  }

  return {
    ...repo,
    saveImport,
    listImports,
    getImportById,
  };
}
