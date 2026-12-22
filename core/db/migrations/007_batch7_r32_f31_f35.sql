-- Batch 7 (R32-F31 .. R32-F35) Normalized SQLite Persistence Schema
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F31: Air-Gapped Sovereign Docker/Helm Bundle
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_deployment_release_meta_f31 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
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

CREATE INDEX IF NOT EXISTS idx_f31_release_tenant_status
  ON gods_eye_deployment_release_meta_f31 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f31_gitops_reconciliations (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  release_id TEXT NOT NULL,
  chart_version TEXT NOT NULL,
  registry_mirror TEXT NOT NULL,
  sbom_sha256 TEXT NOT NULL,
  manifest_json TEXT NOT NULL DEFAULT '{}',
  drift_detected INTEGER NOT NULL DEFAULT 0,
  cold_boot_seconds REAL NOT NULL DEFAULT 0.0,
  reconciled_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f31_reconcile_release
  ON gods_eye_f31_gitops_reconciliations (tenant_id, release_id, reconciled_at DESC);

-- =============================================================================
-- R32-F32: Sandboxed Plugin & Marketplace Hook Runtime
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_installed_extensions_f32 (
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

CREATE INDEX IF NOT EXISTS idx_f32_ext_tenant_status
  ON gods_eye_installed_extensions_f32 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f32_hook_executions (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  extension_id TEXT NOT NULL,
  hook_name TEXT NOT NULL,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  result_json TEXT NOT NULL DEFAULT '{}',
  cold_start_ms REAL NOT NULL DEFAULT 0.0,
  status TEXT NOT NULL DEFAULT 'ok',
  checksum TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f32_exec_ext
  ON gods_eye_f32_hook_executions (tenant_id, extension_id, executed_at DESC);

-- =============================================================================
-- R32-F33: Full i18n, RTL & Regional Compliance Pack
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_i18n_override_bundles_f33 (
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

CREATE INDEX IF NOT EXISTS idx_f33_i18n_tenant_status
  ON gods_eye_i18n_override_bundles_f33 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f33_compliance_profiles (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  locale TEXT NOT NULL,
  direction TEXT NOT NULL DEFAULT 'ltr',
  region_code TEXT NOT NULL,
  framework TEXT NOT NULL,
  gzip_bytes INTEGER NOT NULL DEFAULT 0,
  messages_json TEXT NOT NULL DEFAULT '{}',
  policy_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, locale, region_code)
);

CREATE INDEX IF NOT EXISTS idx_f33_compliance_tenant
  ON gods_eye_f33_compliance_profiles (tenant_id, region_code, updated_at DESC);

-- =============================================================================
-- R32-F34: Offline-First Responsive PWA & Push Alerts
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_mobile_sync_cursors_f34 (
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

CREATE INDEX IF NOT EXISTS idx_f34_sync_tenant_status
  ON gods_eye_mobile_sync_cursors_f34 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f34_offline_mutations (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  cursor_seq INTEGER NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, device_id, cursor_seq)
);

CREATE INDEX IF NOT EXISTS idx_f34_mutations_device
  ON gods_eye_f34_offline_mutations (tenant_id, device_id, cursor_seq DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f34_push_subscriptions (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  p256dh_key TEXT NOT NULL,
  auth_secret_sha256 TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, device_id)
);

CREATE INDEX IF NOT EXISTS idx_f34_push_tenant
  ON gods_eye_f34_push_subscriptions (tenant_id, active);

-- =============================================================================
-- R32-F35: Self-Optimizing Autonomous Domain Agent v2
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_autonomous_agent_runs_f35 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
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

CREATE INDEX IF NOT EXISTS idx_f35_agent_tenant_status
  ON gods_eye_autonomous_agent_runs_f35 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f35_agent_steps (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_index INTEGER NOT NULL,
  node_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  reward_score REAL NOT NULL DEFAULT 0.0,
  output_json TEXT NOT NULL DEFAULT '{}',
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, run_id, step_index)
);

CREATE INDEX IF NOT EXISTS idx_f35_steps_run
  ON gods_eye_f35_agent_steps (tenant_id, run_id, step_index ASC);
