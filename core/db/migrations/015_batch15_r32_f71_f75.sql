-- Batch 15 (R32-F71 .. R32-F75) Normalized SQLite Persistence Schema (Issue #20)
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F71: Custom KML/Shapefile/GeoParquet Drag-Drop
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_gis_imports_f71 (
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

CREATE INDEX IF NOT EXISTS idx_f71_gis_tenant_status
  ON gods_eye_gis_imports_f71 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f71_gis_parse_jobs (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  file_format TEXT NOT NULL DEFAULT 'geoparquet',
  size_mb REAL NOT NULL DEFAULT 0.0,
  source_crs TEXT NOT NULL DEFAULT 'EPSG:4326',
  target_crs TEXT NOT NULL DEFAULT 'EPSG:4326',
  reprojected INTEGER NOT NULL DEFAULT 0,
  client_side_only INTEGER NOT NULL DEFAULT 1,
  feature_count INTEGER NOT NULL DEFAULT 0,
  parse_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  parsed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f71_jobs_import
  ON gods_eye_f71_gis_parse_jobs (tenant_id, import_id, parsed_at DESC);

-- =============================================================================
-- R32-F72: Voice-Commanded Hands-Free Ops Globe
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_voice_ops_f72 (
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

CREATE INDEX IF NOT EXISTS idx_f72_voice_tenant_status
  ON gods_eye_voice_ops_f72 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f72_voice_commands (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  transcript TEXT NOT NULL DEFAULT '',
  intent TEXT NOT NULL DEFAULT 'fly_to',
  camera_target TEXT NOT NULL DEFAULT 'global',
  activation_mode TEXT NOT NULL DEFAULT 'push_to_talk',
  confidence REAL NOT NULL DEFAULT 0.0,
  camera_latency_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  executed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f72_cmds_session
  ON gods_eye_f72_voice_commands (tenant_id, session_id, executed_at DESC);

-- =============================================================================
-- R32-F73: Live Humanitarian & Evacuation Corridor Map
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_evacuation_corridors_f73 (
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

CREATE INDEX IF NOT EXISTS idx_f73_evac_tenant_status
  ON gods_eye_evacuation_corridors_f73 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f73_safe_routes (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  corridor_id TEXT NOT NULL,
  origin_zone TEXT NOT NULL DEFAULT 'zone-a',
  safe_exit TEXT NOT NULL DEFAULT 'border-safe-1',
  excluded_zones_count INTEGER NOT NULL DEFAULT 0,
  bridge_out_avoided INTEGER NOT NULL DEFAULT 0,
  zero_pii_verified INTEGER NOT NULL DEFAULT 1,
  reroute_latency_sec REAL NOT NULL DEFAULT 0.0,
  route_status TEXT NOT NULL DEFAULT 'clear',
  checksum TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f73_routes_corridor
  ON gods_eye_f73_safe_routes (tenant_id, corridor_id, computed_at DESC);

-- =============================================================================
-- R32-F74: Per-Feed & Per-AOI Usage Metering Bridge
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_usage_meters_f74 (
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

CREATE INDEX IF NOT EXISTS idx_f74_meter_tenant_status
  ON gods_eye_usage_meters_f74 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f74_meter_events (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  meter_id TEXT NOT NULL,
  feed_type TEXT NOT NULL DEFAULT 'sat_ais',
  aoi_tier TEXT NOT NULL DEFAULT 'standard',
  units REAL NOT NULL DEFAULT 0.0,
  unit_rate_usd REAL NOT NULL DEFAULT 0.0,
  billed_usd REAL NOT NULL DEFAULT 0.0,
  unbilled_units REAL NOT NULL DEFAULT 0.0,
  alert_level TEXT NOT NULL DEFAULT 'none',
  checksum TEXT NOT NULL,
  metered_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f74_events_meter
  ON gods_eye_f74_meter_events (tenant_id, meter_id, metered_at DESC);

-- =============================================================================
-- R32-F75: Native Tauri Desktop Tactical Workstation
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_tauri_workstations_f75 (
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

CREATE INDEX IF NOT EXISTS idx_f75_tauri_tenant_status
  ON gods_eye_tauri_workstations_f75 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f75_cache_snapshots (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  workstation_id TEXT NOT NULL,
  dataset_size_gb REAL NOT NULL DEFAULT 0.0,
  gpu_backend TEXT NOT NULL DEFAULT 'webgpu',
  encrypted_cache_meta TEXT NOT NULL DEFAULT '',
  cache_iv TEXT NOT NULL DEFAULT '',
  cache_auth_tag TEXT NOT NULL DEFAULT '',
  offline_replay_60fps INTEGER NOT NULL DEFAULT 1,
  checksum TEXT NOT NULL,
  snapshotted_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f75_snaps_workstation
  ON gods_eye_f75_cache_snapshots (tenant_id, workstation_id, snapshotted_at DESC);
