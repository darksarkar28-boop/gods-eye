-- Batch 8 (R32-F36 .. R32-F40) Normalized SQLite Persistence Schema
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F36: Active-Active Multi-Region Geo-Replication
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_regional_shard_directory_f36 (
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

CREATE INDEX IF NOT EXISTS idx_f36_shard_tenant_status
  ON gods_eye_regional_shard_directory_f36 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f36_replication_events (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  shard_id TEXT NOT NULL,
  source_region TEXT NOT NULL,
  target_region TEXT NOT NULL,
  home_region TEXT NOT NULL,
  lag_ms REAL NOT NULL DEFAULT 0.0,
  ttfb_ms REAL NOT NULL DEFAULT 0.0,
  vector_clock_json TEXT NOT NULL DEFAULT '{}',
  dns_record TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'replicated',
  checksum TEXT NOT NULL,
  replicated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f36_repl_shard
  ON gods_eye_f36_replication_events (tenant_id, shard_id, replicated_at DESC);

-- =============================================================================
-- R32-F37: Cross-Org Federated Sharing & Data Marketplace
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_ecosystem_federation_links_f37 (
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

CREATE INDEX IF NOT EXISTS idx_f37_fed_tenant_status
  ON gods_eye_ecosystem_federation_links_f37 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f37_capability_handshakes (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  peer_org_id TEXT NOT NULL,
  requested_capabilities_json TEXT NOT NULL DEFAULT '[]',
  negotiated_capabilities_json TEXT NOT NULL DEFAULT '[]',
  handshake_signature TEXT NOT NULL,
  latency_ms REAL NOT NULL DEFAULT 0.0,
  status TEXT NOT NULL DEFAULT 'negotiated',
  checksum TEXT NOT NULL,
  negotiated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f37_handshake_link
  ON gods_eye_f37_capability_handshakes (tenant_id, link_id, negotiated_at DESC);

-- =============================================================================
-- R32-F38: Standalone Web Application
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_web_workspace_sessions_f38 (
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

CREATE INDEX IF NOT EXISTS idx_f38_session_tenant_status
  ON gods_eye_web_workspace_sessions_f38 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f38_onboarding_steps (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  step_key TEXT NOT NULL,
  route_path TEXT NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  prefs_json TEXT NOT NULL DEFAULT '{}',
  wcag_status TEXT NOT NULL DEFAULT 'aa-pass',
  checksum TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f38_onboarding_session
  ON gods_eye_f38_onboarding_steps (tenant_id, session_id, updated_at DESC);

-- =============================================================================
-- R32-F39: Standalone Desktop Application
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_desktop_sync_state_f39 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'synced',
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

CREATE INDEX IF NOT EXISTS idx_f39_desktop_tenant_status
  ON gods_eye_desktop_sync_state_f39 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f39_conflict_diffs (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  entity_key TEXT NOT NULL,
  local_seq INTEGER NOT NULL DEFAULT 0,
  remote_seq INTEGER NOT NULL DEFAULT 0,
  resolution TEXT NOT NULL DEFAULT 'pending',
  diff_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f39_conflict_device
  ON gods_eye_f39_conflict_diffs (tenant_id, device_id, recorded_at DESC);

-- =============================================================================
-- R32-F40: Final Platform Integration (P8: Aether Edge & Geo Suite)
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_platform_integration_links_f40 (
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

CREATE INDEX IF NOT EXISTS idx_f40_int_tenant_status
  ON gods_eye_platform_integration_links_f40 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f40_pipeline_runs (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  link_id TEXT NOT NULL,
  source_repo TEXT NOT NULL,
  stage_order_json TEXT NOT NULL DEFAULT '[]',
  standalone_mode INTEGER NOT NULL DEFAULT 1,
  cloudevent_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
  latency_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f40_pipeline_link
  ON gods_eye_f40_pipeline_runs (tenant_id, link_id, executed_at DESC);
