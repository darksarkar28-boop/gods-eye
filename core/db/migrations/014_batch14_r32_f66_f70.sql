-- Batch 14 (R32-F66 .. R32-F70) Normalized SQLite Persistence Schema (Issue #20)
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F66: Live Maritime Weather Routing & Wave Risk
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_maritime_weather_routes_f66 (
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

CREATE INDEX IF NOT EXISTS idx_f66_wx_tenant_status
  ON gods_eye_maritime_weather_routes_f66 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f66_wave_assessments (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  route_id TEXT NOT NULL,
  model_source TEXT NOT NULL DEFAULT 'noaa_gfs',
  slice_hours INTEGER NOT NULL DEFAULT 6,
  significant_wave_m REAL NOT NULL DEFAULT 0.0,
  wind_speed_kts REAL NOT NULL DEFAULT 0.0,
  fuel_burn_delta_pct REAL NOT NULL DEFAULT 0.0,
  risk_level TEXT NOT NULL DEFAULT 'low',
  gpu_particles_60fps INTEGER NOT NULL DEFAULT 1,
  checksum TEXT NOT NULL,
  assessed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f66_assess_route
  ON gods_eye_f66_wave_assessments (tenant_id, route_id, assessed_at DESC);

-- =============================================================================
-- R32-F67: Border, Air-Cargo & Truck-Queue Telemetry
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_border_queues_f67 (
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

CREATE INDEX IF NOT EXISTS idx_f67_border_tenant_status
  ON gods_eye_border_queues_f67 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f67_queue_snapshots (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  corridor_id TEXT NOT NULL,
  crossing_code TEXT NOT NULL DEFAULT 'US-LAREDO',
  source_fusion TEXT NOT NULL DEFAULT 'dot_api',
  truck_count INTEGER NOT NULL DEFAULT 0,
  wait_minutes REAL NOT NULL DEFAULT 0.0,
  aggregate_only INTEGER NOT NULL DEFAULT 1,
  congestion_level TEXT NOT NULL DEFAULT 'normal',
  checksum TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f67_snaps_corridor
  ON gods_eye_f67_queue_snapshots (tenant_id, corridor_id, observed_at DESC);

-- =============================================================================
-- R32-F68: Drone/UAS Remote-ID & Low-Altitude Layer
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_uas_airspace_f68 (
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

CREATE INDEX IF NOT EXISTS idx_f68_uas_tenant_status
  ON gods_eye_uas_airspace_f68 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f68_remote_id_tracks (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  airspace_id TEXT NOT NULL,
  uas_id TEXT NOT NULL DEFAULT 'UAS-UNKNOWN',
  standard TEXT NOT NULL DEFAULT 'faa_remote_id',
  altitude_agl_m REAL NOT NULL DEFAULT 0.0,
  sensor_count INTEGER NOT NULL DEFAULT 1,
  authorized_flight INTEGER NOT NULL DEFAULT 0,
  alert_state TEXT NOT NULL DEFAULT 'monitoring',
  plot_latency_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  tracked_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f68_tracks_airspace
  ON gods_eye_f68_remote_id_tracks (tenant_id, airspace_id, tracked_at DESC);

-- =============================================================================
-- R32-F69: Immutable Chain-of-Custody Evidence Export
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_evidence_vaults_f69 (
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

CREATE INDEX IF NOT EXISTS idx_f69_vault_tenant_status
  ON gods_eye_evidence_vaults_f69 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f69_custody_packs (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  bundle_hash TEXT NOT NULL DEFAULT '',
  tile_hash TEXT NOT NULL DEFAULT '',
  geojson_hash TEXT NOT NULL DEFAULT '',
  tsa_token_ref TEXT NOT NULL DEFAULT '',
  tsa_verified INTEGER NOT NULL DEFAULT 1,
  chain_sequence INTEGER NOT NULL DEFAULT 1,
  previous_hash TEXT NOT NULL DEFAULT '',
  checksum TEXT NOT NULL,
  exported_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f69_packs_vault
  ON gods_eye_f69_custody_packs (tenant_id, vault_id, exported_at DESC);

-- =============================================================================
-- R32-F70: Automated Threat-Actor Pattern-of-Life
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_pattern_of_life_f70 (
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

CREATE INDEX IF NOT EXISTS idx_f70_pol_tenant_status
  ON gods_eye_pattern_of_life_f70 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f70_trajectory_clusters (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  actor_handle TEXT NOT NULL DEFAULT 'unknown-actor',
  ping_count INTEGER NOT NULL DEFAULT 0,
  kalman_smoothed INTEGER NOT NULL DEFAULT 0,
  cluster_count INTEGER NOT NULL DEFAULT 0,
  anomaly_score REAL NOT NULL DEFAULT 0.0,
  f1_estimate REAL NOT NULL DEFAULT 0.0,
  restricted_access INTEGER NOT NULL DEFAULT 1,
  checksum TEXT NOT NULL,
  analyzed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f70_clusters_profile
  ON gods_eye_f70_trajectory_clusters (tenant_id, profile_id, analyzed_at DESC);
