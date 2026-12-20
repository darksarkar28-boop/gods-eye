-- Batch 16 (R32-F76 .. R32-F80) Normalized SQLite Persistence Schema (Issue #20)
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F76: Predictive Chokepoint & Conflict Risk Index
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_chokepoint_risk_f76 (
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

CREATE INDEX IF NOT EXISTS idx_f76_risk_tenant_status
  ON gods_eye_chokepoint_risk_f76 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f76_risk_forecasts (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  chokepoint_id TEXT NOT NULL,
  corridor_code TEXT NOT NULL DEFAULT 'MALACCA',
  risk_score REAL NOT NULL DEFAULT 0.0,
  walk_forward_auc REAL NOT NULL DEFAULT 0.78,
  horizon_days INTEGER NOT NULL DEFAULT 14,
  factors_json TEXT NOT NULL DEFAULT '{}',
  signature TEXT NOT NULL,
  checksum TEXT NOT NULL,
  scored_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f76_forecasts_chokepoint
  ON gods_eye_f76_risk_forecasts (tenant_id, chokepoint_id, scored_at DESC);

-- =============================================================================
-- R32-F77: Live Embeddable Public Crisis/Fleet Widget
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_crisis_widgets_f77 (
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

CREATE INDEX IF NOT EXISTS idx_f77_widgets_tenant_status
  ON gods_eye_crisis_widgets_f77 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f77_embed_tokens (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  widget_id TEXT NOT NULL,
  r22_scope TEXT NOT NULL DEFAULT 'public:readonly',
  pmtiles_cdn_url TEXT NOT NULL DEFAULT 'https://cdn.gods-eye.local/pmtiles/world.pmtiles',
  notes_stripped INTEGER NOT NULL DEFAULT 1,
  embed_token_sig TEXT NOT NULL,
  checksum TEXT NOT NULL,
  minted_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f77_tokens_widget
  ON gods_eye_f77_embed_tokens (tenant_id, widget_id, minted_at DESC);

-- =============================================================================
-- R32-F78: P8 Sentinel Unified Geo-OSINT Blueprint
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_p8_sentinel_f78 (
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

CREATE INDEX IF NOT EXISTS idx_f78_sentinel_tenant_status
  ON gods_eye_p8_sentinel_f78 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f78_blueprint_syncs (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  blueprint_id TEXT NOT NULL,
  modules_json TEXT NOT NULL DEFAULT '[]',
  offline_fallback_mode TEXT NOT NULL DEFAULT 'duckdb_pmtiles',
  e2ee_ciphertext TEXT NOT NULL,
  e2ee_iv TEXT NOT NULL,
  e2ee_tag TEXT NOT NULL,
  parity_pct REAL NOT NULL DEFAULT 100.0,
  checksum TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f78_syncs_blueprint
  ON gods_eye_f78_blueprint_syncs (tenant_id, blueprint_id, synced_at DESC);

-- =============================================================================
-- R32-F79: Open-Weight AI Model Research
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_open_weight_models_f79 (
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

CREATE INDEX IF NOT EXISTS idx_f79_models_tenant_status
  ON gods_eye_open_weight_models_f79 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f79_license_audits (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  model_record_id TEXT NOT NULL,
  model_name TEXT NOT NULL,
  weight_license TEXT NOT NULL,
  tier_profile TEXT NOT NULL DEFAULT 'balanced_l40s',
  quarantined INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0.65,
  attestation_sig TEXT NOT NULL,
  checksum TEXT NOT NULL,
  audited_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f79_audits_record
  ON gods_eye_f79_license_audits (tenant_id, model_record_id, audited_at DESC);

-- =============================================================================
-- R32-F80: Autonomous Natural-Language AI Execution
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_autonomous_nl_f80 (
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

CREATE INDEX IF NOT EXISTS idx_f80_nl_tenant_status
  ON gods_eye_autonomous_nl_f80 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f80_execution_plans (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  nl_prompt TEXT NOT NULL,
  mcp_tools_json TEXT NOT NULL DEFAULT '[]',
  dag_order_json TEXT NOT NULL DEFAULT '[]',
  guardrail_status TEXT NOT NULL DEFAULT 'approved',
  execution_sig TEXT NOT NULL,
  checksum TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f80_plans_session
  ON gods_eye_f80_execution_plans (tenant_id, session_id, executed_at DESC);
