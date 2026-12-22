import crypto from 'node:crypto';
import { createSqliteRepository } from '../../core/db/sqliteClient.js';

export const F16_TABLE = 'gods_eye_api_key_grants_f16';
export const F16_ARTIFACTS_TABLE = 'gods_eye_f16_sdk_artifacts';
export const F16_CONTRACT = 'internal.core.v1';
export const F16_EVENT_TYPE =
  'com.aether.r32.frozen_v1_0_openapi_grpc_typed_client_sdks.v1';

export function createF16Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F16_TABLE,
    featureId: 'R32-F16',
    eventType: F16_EVENT_TYPE,
  });

  const insertArtifactStmt = db.prepare(`
    INSERT INTO ${F16_ARTIFACTS_TABLE} (
      id, tenant_id, spec_version, language, openapi_json, grpc_proto,
      generated_sdk_code, checksum, created_by, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listArtifactsStmt = db.prepare(`
    SELECT * FROM ${F16_ARTIFACTS_TABLE}
    WHERE tenant_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `);

  const getArtifactStmt = db.prepare(`
    SELECT * FROM ${F16_ARTIFACTS_TABLE}
    WHERE tenant_id = ? AND id = ?
  `);

  function hydrateArtifact(row) {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      specVersion: row.spec_version,
      language: row.language,
      openapi: JSON.parse(row.openapi_json),
      grpcProto: row.grpc_proto,
      generatedSdkCode: row.generated_sdk_code,
      checksum: row.checksum,
      createdBy: row.created_by,
      createdAt: row.created_at,
    };
  }

  function saveArtifact({
    tenantId,
    specVersion,
    language,
    openapi,
    grpcProto,
    generatedSdkCode,
    createdBy,
  }) {
    const id = `sdk_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const openapiJson = JSON.stringify(openapi);
    const checksum = crypto
      .createHash('sha256')
      .update(
        `${specVersion}|${language}|${openapiJson}|${grpcProto}|${generatedSdkCode}`,
      )
      .digest('hex');
    insertArtifactStmt.run(
      id,
      tenantId,
      specVersion,
      language,
      openapiJson,
      grpcProto,
      generatedSdkCode,
      checksum,
      createdBy || 'system',
      createdAt,
    );
    return hydrateArtifact(getArtifactStmt.get(tenantId, id));
  }

  function listArtifacts(tenantId, { limit = 25 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 25));
    return listArtifactsStmt.all(tenantId, safeLimit).map(hydrateArtifact);
  }

  function getArtifactById(tenantId, id) {
    return hydrateArtifact(getArtifactStmt.get(tenantId, id));
  }

  return {
    ...repo,
    saveArtifact,
    listArtifacts,
    getArtifactById,
  };
}
