-- Batch 2 (R32-F06 .. R32-F10) Normalized SQLite Schema Migration
-- Includes primary entity tables + normalized domain supporting tables

CREATE TABLE IF NOT EXISTS gods_eye_core_f06_state_f06 (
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

CREATE INDEX IF NOT EXISTS idx_f06_tenant_updated
  ON gods_eye_core_f06_state_f06 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_rf_signals_f06 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  layer_type TEXT NOT NULL,
  h3_cell TEXT NOT NULL,
  rank INTEGER NOT NULL DEFAULT 1,
  severity REAL NOT NULL DEFAULT 0.5,
  bitmask INTEGER NOT NULL DEFAULT 7,
  power_dbm REAL,
  elevation_deg REAL,
  wind_kt REAL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f06_signals_pushdown
  ON gods_eye_rf_signals_f06 (tenant_id, layer_type, h3_cell, rank);

CREATE TABLE IF NOT EXISTS gods_eye_core_f07_state_f07 (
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

CREATE INDEX IF NOT EXISTS idx_f07_tenant_updated
  ON gods_eye_core_f07_state_f07 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f07_webhook_deliveries (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  export_id TEXT NOT NULL,
  target_url TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  event_id TEXT NOT NULL,
  signature_hex TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  next_retry_at TEXT,
  last_error TEXT,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_f07_deliveries_tenant_export
  ON gods_eye_f07_webhook_deliveries (tenant_id, export_id, status);

CREATE TABLE IF NOT EXISTS gods_eye_core_f08_state_f08 (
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

CREATE INDEX IF NOT EXISTS idx_f08_tenant_updated
  ON gods_eye_core_f08_state_f08 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f08_cot_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  pack_id TEXT NOT NULL,
  uid TEXT NOT NULL,
  cot_type TEXT NOT NULL,
  how TEXT NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  hae REAL NOT NULL DEFAULT 0,
  cot_xml TEXT NOT NULL,
  sha256_digest TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f08_cot_tenant_pack
  ON gods_eye_f08_cot_events (tenant_id, pack_id, created_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_reliability_incidents_f09 (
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

CREATE INDEX IF NOT EXISTS idx_f09_tenant_updated
  ON gods_eye_reliability_incidents_f09 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_rebac_tuples_f09 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, resource_type, resource_id, relation, subject_type, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_f09_tuples_lookup
  ON gods_eye_rebac_tuples_f09 (tenant_id, resource_type, resource_id, relation);

CREATE TABLE IF NOT EXISTS gods_eye_transactional_outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_outbox_tenant_status
  ON gods_eye_transactional_outbox (tenant_id, status, created_at ASC);

CREATE TABLE IF NOT EXISTS gods_eye_ai_routing_traces_f10 (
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

CREATE INDEX IF NOT EXISTS idx_f10_tenant_updated
  ON gods_eye_ai_routing_traces_f10 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_dlp_audit_events_f10 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  trace_id TEXT,
  actor_id TEXT NOT NULL,
  dlp_mode TEXT NOT NULL,
  action_taken TEXT NOT NULL,
  findings_count INTEGER NOT NULL DEFAULT 0,
  findings_json TEXT NOT NULL,
  prompt_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f10_dlp_audit_tenant
  ON gods_eye_dlp_audit_events_f10 (tenant_id, created_at DESC);
