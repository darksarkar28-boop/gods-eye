-- Batch 3 (R32-F11 .. R32-F15) Normalized SQLite Schema Migration
-- Primary entity tables + normalized domain supporting tables

-- R32-F11: R07 Telemetry, Error & Usage Metering Hook
CREATE TABLE IF NOT EXISTS gods_eye_telemetry_slo_windows_f11 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f11_tenant_updated
  ON gods_eye_telemetry_slo_windows_f11 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f11_otel_spans (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  trace_id TEXT NOT NULL,
  span_id TEXT NOT NULL,
  service_name TEXT NOT NULL,
  operation TEXT NOT NULL,
  duration_ms REAL NOT NULL DEFAULT 0,
  status_code INTEGER NOT NULL DEFAULT 200,
  is_error INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  sampling_decision TEXT NOT NULL,
  sampling_reason TEXT NOT NULL,
  attributes_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f11_spans_tenant_created
  ON gods_eye_f11_otel_spans (tenant_id, is_error, created_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f11_usage_ledger (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  meter_name TEXT NOT NULL,
  units REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  actor_id TEXT NOT NULL,
  prev_checksum TEXT NOT NULL DEFAULT '',
  checksum TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f11_ledger_tenant_created
  ON gods_eye_f11_usage_ledger (tenant_id, created_at DESC);

-- R32-F12: Typed MCP Server & Tool-Schema Contract
CREATE TABLE IF NOT EXISTS gods_eye_mcp_tool_invocations_f12 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f12_tenant_updated
  ON gods_eye_mcp_tool_invocations_f12 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f12_mcp_tools (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_version TEXT NOT NULL DEFAULT '1.0.0',
  schema_json TEXT NOT NULL,
  required_capability TEXT NOT NULL,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, tool_name)
);

CREATE INDEX IF NOT EXISTS idx_f12_tools_tenant_name
  ON gods_eye_f12_mcp_tools (tenant_id, tool_name);

CREATE TABLE IF NOT EXISTS gods_eye_f12_approvals (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  invocation_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending_approval',
  requested_by TEXT NOT NULL,
  decided_by TEXT,
  decision_reason TEXT,
  params_json TEXT NOT NULL DEFAULT '{}',
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f12_approvals_tenant_status
  ON gods_eye_f12_approvals (tenant_id, status, updated_at DESC);

-- R32-F13: R03 CloudEvents & Durable Workflow Bridge
CREATE TABLE IF NOT EXISTS gods_eye_cloudevents_outbox_f13 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f13_tenant_updated
  ON gods_eye_cloudevents_outbox_f13 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f13_workflow_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  bridge_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  workflow_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  dag_json TEXT NOT NULL,
  envelope_json TEXT NOT NULL,
  signature_hex TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error TEXT,
  result_json TEXT,
  enqueue_latency_ms REAL NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_f13_runs_tenant_status
  ON gods_eye_f13_workflow_runs (tenant_id, status, created_at ASC);

-- R32-F14: R24 Hybrid Lexical-Vector Search Adapter
CREATE TABLE IF NOT EXISTS gods_eye_search_sync_checkpoints_f14 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f14_tenant_updated
  ON gods_eye_search_sync_checkpoints_f14 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f14_search_documents (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  doc_key TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  vector_json TEXT NOT NULL,
  r22_bitmask INTEGER NOT NULL DEFAULT 7,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, doc_key)
);

CREATE INDEX IF NOT EXISTS idx_f14_docs_tenant_mask
  ON gods_eye_f14_search_documents (tenant_id, r22_bitmask, updated_at DESC);

-- R32-F15: Automated Contract, Load & Regression CI Suite
CREATE TABLE IF NOT EXISTS gods_eye_ci_quality_snapshots_f15 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f15_tenant_updated
  ON gods_eye_ci_quality_snapshots_f15 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f15_ci_runs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  run_type TEXT NOT NULL,
  passed INTEGER NOT NULL DEFAULT 0,
  idor_findings_count INTEGER NOT NULL DEFAULT 0,
  drift_findings_count INTEGER NOT NULL DEFAULT 0,
  p95_latency_ms REAL NOT NULL DEFAULT 0,
  estimated_ci_minutes REAL NOT NULL DEFAULT 0,
  report_json TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f15_runs_tenant_snapshot
  ON gods_eye_f15_ci_runs (tenant_id, snapshot_id, created_at DESC);
