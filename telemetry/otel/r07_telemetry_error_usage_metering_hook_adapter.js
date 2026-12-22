import crypto from 'node:crypto';
import { createSqliteRepository } from '../../core/db/sqliteClient.js';

export const F11_TABLE = 'gods_eye_telemetry_slo_windows_f11';
export const F11_SPANS_TABLE = 'gods_eye_f11_otel_spans';
export const F11_LEDGER_TABLE = 'gods_eye_f11_usage_ledger';
export const F11_EVENT_TYPE =
  'com.aether.r32.r07_telemetry_error_usage_metering_hook.v1';
export const F11_CONTRACT = 'contracts.telemetry.otel.v1';

export function createF11Adapter(db) {
  const repo = createSqliteRepository({
    db,
    tableName: F11_TABLE,
    featureId: 'R32-F11',
    eventType: F11_EVENT_TYPE,
  });

  const insertSpanStmt = db.prepare(`
    INSERT INTO ${F11_SPANS_TABLE} (
      id, tenant_id, trace_id, span_id, service_name, operation,
      duration_ms, status_code, is_error, cost_usd, sampling_decision,
      sampling_reason, attributes_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listSpansStmt = db.prepare(`
    SELECT * FROM ${F11_SPANS_TABLE}
    WHERE tenant_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `);

  const listErrorSpansStmt = db.prepare(`
    SELECT * FROM ${F11_SPANS_TABLE}
    WHERE tenant_id = ? AND is_error = 1
    ORDER BY created_at DESC
    LIMIT ?
  `);

  const countSpansStmt = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN is_error = 1 THEN 1 ELSE 0 END) AS error_count,
      SUM(CASE WHEN sampling_decision = 'sampled' THEN 1 ELSE 0 END) AS sampled_count,
      AVG(duration_ms) AS avg_duration_ms,
      SUM(cost_usd) AS total_cost_usd
    FROM ${F11_SPANS_TABLE}
    WHERE tenant_id = ?
  `);

  const latestLedgerChecksumStmt = db.prepare(`
    SELECT checksum FROM ${F11_LEDGER_TABLE}
    WHERE tenant_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `);

  const insertLedgerStmt = db.prepare(`
    INSERT INTO ${F11_LEDGER_TABLE} (
      id, tenant_id, meter_name, units, cost_usd, actor_id,
      prev_checksum, checksum, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const listLedgerStmt = db.prepare(`
    SELECT * FROM ${F11_LEDGER_TABLE}
    WHERE tenant_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT ?
  `);

  const deleteSpansForTenantStmt = db.prepare(`
    DELETE FROM ${F11_SPANS_TABLE} WHERE tenant_id = ? AND id = ?
  `);

  function persistSpan(tenantId, span) {
    const id = span.id || `spn_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = span.createdAt || new Date().toISOString();
    insertSpanStmt.run(
      id,
      tenantId,
      span.traceId,
      span.spanId,
      span.serviceName,
      span.operation,
      Number(span.durationMs || 0),
      Number(span.statusCode || 200),
      span.isError ? 1 : 0,
      Number(span.costUsd || 0),
      span.samplingDecision,
      span.samplingReason,
      JSON.stringify(span.attributes || {}),
      createdAt,
    );
    return { ...span, id, tenantId, createdAt };
  }

  function listSpans(tenantId, { limit = 50, errorsOnly = false } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = errorsOnly
      ? listErrorSpansStmt.all(tenantId, safeLimit)
      : listSpansStmt.all(tenantId, safeLimit);
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      traceId: row.trace_id,
      spanId: row.span_id,
      serviceName: row.service_name,
      operation: row.operation,
      durationMs: row.duration_ms,
      statusCode: row.status_code,
      isError: row.is_error === 1,
      costUsd: row.cost_usd,
      samplingDecision: row.sampling_decision,
      samplingReason: row.sampling_reason,
      attributes: JSON.parse(row.attributes_json || '{}'),
      createdAt: row.created_at,
    }));
  }

  function summarizeSpans(tenantId) {
    const row = countSpansStmt.get(tenantId);
    return {
      totalSpans: Number(row?.total || 0),
      errorSpans: Number(row?.error_count || 0),
      sampledSpans: Number(row?.sampled_count || 0),
      avgDurationMs: Number((row?.avg_duration_ms || 0).toFixed(3)),
      totalCostUsd: Number((row?.total_cost_usd || 0).toFixed(6)),
    };
  }

  function appendUsageLedger(tenantId, entry) {
    const id = `ldg_${crypto.randomBytes(8).toString('hex')}`;
    const createdAt = new Date().toISOString();
    const prevRow = latestLedgerChecksumStmt.get(tenantId);
    const prevChecksum = prevRow?.checksum || 'GENESIS';
    const metadataJson = JSON.stringify(entry.metadata || {});
    const checksum = crypto
      .createHash('sha256')
      .update(
        `${prevChecksum}|${id}|${tenantId}|${entry.meterName}|${entry.units}|${entry.costUsd}|${entry.actorId}|${metadataJson}|${createdAt}`,
      )
      .digest('hex');

    insertLedgerStmt.run(
      id,
      tenantId,
      entry.meterName,
      Number(entry.units || 0),
      Number(entry.costUsd || 0),
      entry.actorId || 'system',
      prevChecksum,
      checksum,
      metadataJson,
      createdAt,
    );

    return {
      id,
      tenantId,
      meterName: entry.meterName,
      units: Number(entry.units || 0),
      costUsd: Number(entry.costUsd || 0),
      actorId: entry.actorId || 'system',
      prevChecksum,
      checksum,
      metadata: entry.metadata || {},
      createdAt,
    };
  }

  function listUsageLedger(tenantId, { limit = 50 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 50));
    return listLedgerStmt.all(tenantId, safeLimit).map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      meterName: row.meter_name,
      units: row.units,
      costUsd: row.cost_usd,
      actorId: row.actor_id,
      prevChecksum: row.prev_checksum,
      checksum: row.checksum,
      metadata: JSON.parse(row.metadata_json || '{}'),
      createdAt: row.created_at,
    }));
  }

  return {
    ...repo,
    persistSpan,
    listSpans,
    summarizeSpans,
    appendUsageLedger,
    listUsageLedger,
    deleteSpan: (tenantId, id) =>
      deleteSpansForTenantStmt.run(tenantId, id).changes > 0,
  };
}
