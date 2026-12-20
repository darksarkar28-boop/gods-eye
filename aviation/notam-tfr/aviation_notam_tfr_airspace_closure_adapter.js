import crypto from 'node:crypto';
import {
  createSqliteRepository,
  sha256Json,
} from '../../core/db/sqliteClient.js';

export const F55_TABLE = 'gods_eye_notam_airspace_f55';
export const F55_NOTAMS_TABLE = 'gods_eye_f55_parsed_notams';
export const F55_CONTRACT = 'internal.core.v1';
export const F55_EVENT_TYPE =
  'com.aether.r32.aviation_notam_tfr_airspace_closure.v1';

/**
 * SQLite persistence adapter for R32-F55 (Aviation NOTAM, TFR & Airspace-Closure).
 */
export function createF55Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F55_TABLE,
    featureId: 'R32-F55',
    eventType: F55_EVENT_TYPE,
  });

  const insertNotamStmt = db.prepare(`
    INSERT INTO ${F55_NOTAMS_TABLE} (
      id,
      tenant_id,
      airspace_id,
      notam_id,
      fir_code,
      lower_fl,
      upper_fl,
      radius_nm,
      parsed_ok,
      fallback_raw_tooltip,
      plain_summary,
      checksum,
      parsed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listNotamsStmt = db.prepare(`
    SELECT
      id,
      tenant_id,
      airspace_id,
      notam_id,
      fir_code,
      lower_fl,
      upper_fl,
      radius_nm,
      parsed_ok,
      fallback_raw_tooltip,
      plain_summary,
      checksum,
      parsed_at
    FROM ${F55_NOTAMS_TABLE}
    WHERE tenant_id = ? AND airspace_id = ?
    ORDER BY parsed_at DESC
    LIMIT ?
  `);

  const deleteNotamsStmt = db.prepare(`
    DELETE FROM ${F55_NOTAMS_TABLE}
    WHERE tenant_id = ? AND airspace_id = ?
  `);

  const countNotamsStmt = db.prepare(`
    SELECT COUNT(*) AS cnt
    FROM ${F55_NOTAMS_TABLE}
    WHERE tenant_id = ?
  `);

  return {
    table: F55_TABLE,
    notamsTable: F55_NOTAMS_TABLE,
    contract: F55_CONTRACT,
    eventType: F55_EVENT_TYPE,
    repo,
    create: (params) => repo.create(params),
    get: (params) => repo.getById(params),
    list: (params) => repo.list(params),
    update: (params) => repo.update(params),
    remove: ({ tenantId, actorId, id }) => {
      deleteNotamsStmt.run(tenantId, id);
      return repo.delete({ tenantId, actorId, id });
    },
    insertNotam({
      tenantId,
      airspaceId,
      notamId,
      firCode,
      lowerFl,
      upperFl,
      radiusNm,
      parsedOk,
      fallbackRawTooltip,
      plainSummary,
      parsedAt,
    }) {
      const id = `f55_ntm_${crypto.randomUUID().slice(0, 12)}`;
      const ts = parsedAt || new Date().toISOString();
      const checksum = sha256Json({
        id,
        tenantId,
        airspaceId,
        notamId,
        firCode: firCode || 'ZZZZ',
        lowerFl: lowerFl ?? 0,
        upperFl: upperFl ?? 999,
        radiusNm: radiusNm ?? 5.0,
        parsedOk: Boolean(parsedOk),
        fallbackRawTooltip: Boolean(fallbackRawTooltip),
        plainSummary,
        parsedAt: ts,
      });
      insertNotamStmt.run(
        id,
        tenantId,
        airspaceId,
        notamId,
        firCode || 'ZZZZ',
        lowerFl ?? 0,
        upperFl ?? 999,
        radiusNm ?? 5.0,
        parsedOk ? 1 : 0,
        fallbackRawTooltip ? 1 : 0,
        plainSummary,
        checksum,
        ts,
      );
      return {
        id,
        tenantId,
        airspaceId,
        notamId,
        firCode: firCode || 'ZZZZ',
        lowerFl: lowerFl ?? 0,
        upperFl: upperFl ?? 999,
        radiusNm: radiusNm ?? 5.0,
        parsedOk: Boolean(parsedOk),
        fallbackRawTooltip: Boolean(fallbackRawTooltip),
        plainSummary,
        checksum,
        parsedAt: ts,
      };
    },
    listNotams(tenantId, airspaceId, limit = 50) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      return listNotamsStmt.all(tenantId, airspaceId, safeLimit).map((r) => ({
        id: r.id,
        tenantId: r.tenant_id,
        airspaceId: r.airspace_id,
        notamId: r.notam_id,
        firCode: r.fir_code,
        lowerFl: r.lower_fl,
        upperFl: r.upper_fl,
        radiusNm: r.radius_nm,
        parsedOk: Boolean(r.parsed_ok),
        fallbackRawTooltip: Boolean(r.fallback_raw_tooltip),
        plainSummary: r.plain_summary,
        checksum: r.checksum,
        parsedAt: r.parsed_at,
      }));
    },
    countNotams(tenantId) {
      const row = countNotamsStmt.get(tenantId);
      return Number(row?.cnt || 0);
    },
    recordUsageLedger({
      tenantId,
      actorId,
      action,
      units = 1,
      latencyMs = 0,
      fallbackUsed = false,
    }) {
      repo.recordUsage({
        tenantId,
        actorId,
        action,
        units,
        latencyMs,
        fallbackUsed,
      });
    },
  };
}
