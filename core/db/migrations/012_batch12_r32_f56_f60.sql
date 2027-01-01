-- Batch 12 (R32-F56 .. R32-F60) Normalized SQLite Persistence Schema (Issue #20)
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F56: Commodity & Cargo-Flow Bill-of-Lading
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_cargo_manifests_f56 (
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

CREATE INDEX IF NOT EXISTS idx_f56_cargo_tenant_status
  ON gods_eye_cargo_manifests_f56 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f56_tonnage_estimates (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  manifest_id TEXT NOT NULL,
  vessel_mmsi TEXT NOT NULL,
  commodity_type TEXT NOT NULL DEFAULT 'crude_oil',
  draft_before_m REAL NOT NULL DEFAULT 0.0,
  draft_after_m REAL NOT NULL DEFAULT 0.0,
  sea_state_beaufort INTEGER NOT NULL DEFAULT 0,
  corrected_draft_delta_m REAL NOT NULL DEFAULT 0.0,
  estimated_tonnage_mt REAL NOT NULL DEFAULT 0.0,
  bill_of_lading_ref TEXT NOT NULL DEFAULT '',
  checksum TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f56_tonnage_manifest
  ON gods_eye_f56_tonnage_estimates (tenant_id, manifest_id, computed_at DESC);

-- =============================================================================
-- R32-F57: Natural-Language Geospatial Query Bar
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_nl_geo_queries_f57 (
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

CREATE INDEX IF NOT EXISTS idx_f57_nlgeo_tenant_status
  ON gods_eye_nl_geo_queries_f57 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f57_compiled_queries (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  query_profile_id TEXT NOT NULL,
  nl_prompt TEXT NOT NULL,
  compiled_sql TEXT NOT NULL,
  ast_valid INTEGER NOT NULL DEFAULT 1,
  read_only_enforced INTEGER NOT NULL DEFAULT 1,
  row_limit INTEGER NOT NULL DEFAULT 250,
  spatial_region TEXT NOT NULL DEFAULT 'global',
  estimated_latency_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  compiled_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f57_compiled_profile
  ON gods_eye_f57_compiled_queries (tenant_id, query_profile_id, compiled_at DESC);

-- =============================================================================
-- R32-F58: Automated Executive SitRep PDF/Briefing
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_exec_sitreps_f58 (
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

CREATE INDEX IF NOT EXISTS idx_f58_sitrep_tenant_status
  ON gods_eye_exec_sitreps_f58 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f58_sitrep_editions (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  sitrep_id TEXT NOT NULL,
  aoi_name TEXT NOT NULL,
  classification_mark TEXT NOT NULL DEFAULT 'UNCLASSIFIED',
  cited_event_ids_json TEXT NOT NULL DEFAULT '[]',
  uncited_claims_blocked INTEGER NOT NULL DEFAULT 0,
  cesium_snapshot_ref TEXT NOT NULL DEFAULT '',
  pdf_byte_size INTEGER NOT NULL DEFAULT 0,
  generation_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  generated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f58_editions_sitrep
  ON gods_eye_f58_sitrep_editions (tenant_id, sitrep_id, generated_at DESC);

-- =============================================================================
-- R32-F59: WebGL2 GPU Instancing for 500k Entities
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_gpu_instance_pools_f59 (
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

CREATE INDEX IF NOT EXISTS idx_f59_gpu_tenant_status
  ON gods_eye_gpu_instance_pools_f59 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f59_frame_telemetry (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  pool_id TEXT NOT NULL,
  gpu_tier TEXT NOT NULL DEFAULT 'desktop_rtx',
  entity_count INTEGER NOT NULL DEFAULT 0,
  active_lod_cap INTEGER NOT NULL DEFAULT 500000,
  cluster_lod_active INTEGER NOT NULL DEFAULT 0,
  instanced_draw_calls INTEGER NOT NULL DEFAULT 1,
  frame_time_ms REAL NOT NULL DEFAULT 16.0,
  achieved_fps REAL NOT NULL DEFAULT 60.0,
  checksum TEXT NOT NULL,
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f59_frames_pool
  ON gods_eye_f59_frame_telemetry (tenant_id, pool_id, recorded_at DESC);

-- =============================================================================
-- R32-F60: Zero-Knowledge E2EE Private Asset Layers
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_e2ee_asset_layers_f60 (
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

CREATE INDEX IF NOT EXISTS idx_f60_e2ee_tenant_status
  ON gods_eye_e2ee_asset_layers_f60 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f60_encrypted_blobs (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  layer_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  cipher_alg TEXT NOT NULL DEFAULT 'aes-256-gcm',
  iv_hex TEXT NOT NULL,
  auth_tag_hex TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  plaintext_coords_detected INTEGER NOT NULL DEFAULT 0,
  enclave_geofence_mode INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL,
  stored_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f60_blobs_layer
  ON gods_eye_f60_encrypted_blobs (tenant_id, layer_id, stored_at DESC);
