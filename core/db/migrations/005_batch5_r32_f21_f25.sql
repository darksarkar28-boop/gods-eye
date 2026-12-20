-- Batch 5 (R32-F21 .. R32-F25) Normalized SQLite Persistence Schema
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F21: Edge Caching, Streaming & Latency Optimization
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_perf_benchmark_runs_f21 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f21_runs_tenant_status
  ON gods_eye_perf_benchmark_runs_f21 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f21_edge_cache_entries (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  cache_key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  checksum TEXT NOT NULL,
  ttl_ms INTEGER NOT NULL DEFAULT 30000,
  expires_at_ms INTEGER NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, cache_key)
);

CREATE INDEX IF NOT EXISTS idx_f21_cache_lru
  ON gods_eye_f21_edge_cache_entries (tenant_id, last_accessed_ms ASC);

-- =============================================================================
-- R32-F22: R11 CRDT Multiplayer Co-Editing & Presence
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_collab_crdt_snapshots_f22 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f22_snapshots_tenant_status
  ON gods_eye_collab_crdt_snapshots_f22 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f22_crdt_deltas (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  clock INTEGER NOT NULL,
  delta_json TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f22_deltas_doc_clock
  ON gods_eye_f22_crdt_deltas (tenant_id, doc_id, clock ASC);

CREATE TABLE IF NOT EXISTS gods_eye_f22_presence_states (
  tenant_id TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  cursor_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'online',
  last_seen_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, doc_id, client_id)
);

CREATE INDEX IF NOT EXISTS idx_f22_presence_doc
  ON gods_eye_f22_presence_states (tenant_id, doc_id, last_seen_ms DESC);

-- =============================================================================
-- R32-F23: R37 Embedded Analytics & Executive Dashboards
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_report_schedules_f23 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f23_schedules_tenant_status
  ON gods_eye_report_schedules_f23 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f23_embed_tokens (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  dashboard_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  jti TEXT NOT NULL,
  scopes_json TEXT NOT NULL DEFAULT '[]',
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f23_tokens_jti
  ON gods_eye_f23_embed_tokens (tenant_id, jti);

-- =============================================================================
-- R32-F24: R01 Deterministic PDF & Branded Report Export
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_document_export_jobs_f24 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f24_jobs_tenant_status
  ON gods_eye_document_export_jobs_f24 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f24_rendered_artifacts (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  template_id TEXT NOT NULL,
  html_ast_json TEXT NOT NULL,
  pdf_base64 TEXT NOT NULL,
  pdf_byte_length INTEGER NOT NULL,
  checksum TEXT NOT NULL,
  render_latency_ms REAL NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f24_artifacts_job
  ON gods_eye_f24_rendered_artifacts (tenant_id, job_id, created_at DESC);

-- =============================================================================
-- R32-F25: R16 Feature Flags & Controlled Rollout SDK
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_experiment_assignments_f25 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f25_assignments_tenant_status
  ON gods_eye_experiment_assignments_f25 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f25_flag_rules (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  flag_key TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  rollout_pct INTEGER NOT NULL DEFAULT 100,
  variants_json TEXT NOT NULL DEFAULT '["control","treatment"]',
  targeting_json TEXT NOT NULL DEFAULT '{}',
  salt TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, flag_key)
);

CREATE INDEX IF NOT EXISTS idx_f25_rules_tenant
  ON gods_eye_f25_flag_rules (tenant_id, updated_at DESC);
