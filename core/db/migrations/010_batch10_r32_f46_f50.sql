-- Batch 10 (R32-F46 .. R32-F50) Normalized SQLite Persistence Schema (Issue #20)
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F46: Port Congestion & Chokepoint ETA Model
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_port_congestion_eta_f46 (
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

CREATE INDEX IF NOT EXISTS idx_f46_port_eta_tenant_status
  ON gods_eye_port_congestion_eta_f46 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f46_anchorage_dwell_samples (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  port_code TEXT NOT NULL,
  chokepoint TEXT NOT NULL,
  vessel_queue_count INTEGER NOT NULL DEFAULT 0,
  anchorage_dwell_hours REAL NOT NULL DEFAULT 0.0,
  seasonal_prior_hours REAL NOT NULL DEFAULT 0.0,
  predicted_delay_hours REAL NOT NULL DEFAULT 0.0,
  mae_hours REAL NOT NULL DEFAULT 0.0,
  congestion_level TEXT NOT NULL DEFAULT 'normal',
  checksum TEXT NOT NULL,
  forecasted_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f46_dwell_model
  ON gods_eye_f46_anchorage_dwell_samples (tenant_id, model_id, forecasted_at DESC);

-- =============================================================================
-- R32-F47: Unfiltered Military/Emergency ADS-B Mode
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_military_adsb_tracks_f47 (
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

CREATE INDEX IF NOT EXISTS idx_f47_adsb_tenant_status
  ON gods_eye_military_adsb_tracks_f47 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f47_squawk_alerts (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  icao24 TEXT NOT NULL,
  callsign TEXT NOT NULL DEFAULT '',
  squawk TEXT NOT NULL,
  is_military INTEGER NOT NULL DEFAULT 0,
  is_ladd_pia INTEGER NOT NULL DEFAULT 0,
  feeder_region TEXT NOT NULL DEFAULT 'global',
  redundancy_feeders INTEGER NOT NULL DEFAULT 1,
  alert_severity TEXT NOT NULL DEFAULT 'info',
  checksum TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f47_squawk_track
  ON gods_eye_f47_squawk_alerts (tenant_id, track_id, observed_at DESC);

-- =============================================================================
-- R32-F48: Sub-Second H3 Polygon Geofence Engine
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_h3_geofences_f48 (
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

CREATE INDEX IF NOT EXISTS idx_f48_geofence_tenant_status
  ON gods_eye_h3_geofences_f48 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f48_geofence_breaches (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  geofence_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  h3_cell TEXT NOT NULL,
  ping_count INTEGER NOT NULL DEFAULT 1,
  hysteresis_meters REAL NOT NULL DEFAULT 0.0,
  breach_confirmed INTEGER NOT NULL DEFAULT 0,
  eval_latency_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  evaluated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f48_breach_geofence
  ON gods_eye_f48_geofence_breaches (tenant_id, geofence_id, evaluated_at DESC);

-- =============================================================================
-- R32-F49: R42 Vessel/Tail Beneficial-Ownership Graph
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_ubo_graphs_f49 (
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

CREATE INDEX IF NOT EXISTS idx_f49_ubo_tenant_status
  ON gods_eye_ubo_graphs_f49 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f49_ownership_edges (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  graph_id TEXT NOT NULL,
  source_entity TEXT NOT NULL,
  target_entity TEXT NOT NULL,
  hop_depth INTEGER NOT NULL DEFAULT 1,
  ownership_pct REAL NOT NULL DEFAULT 0.0,
  sanctions_hit INTEGER NOT NULL DEFAULT 0,
  registry_source TEXT NOT NULL DEFAULT 'OpenSanctions',
  checksum TEXT NOT NULL,
  resolved_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f49_edges_graph
  ON gods_eye_f49_ownership_edges (tenant_id, graph_id, hop_depth ASC);

-- =============================================================================
-- R32-F50: Multi-Feed OSINT Triangulation & Verify
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_osint_verifications_f50 (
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

CREATE INDEX IF NOT EXISTS idx_f50_osint_tenant_status
  ON gods_eye_osint_verifications_f50 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f50_source_corroborations (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  verification_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  credibility_score REAL NOT NULL DEFAULT 0.0,
  geo_corroborated INTEGER NOT NULL DEFAULT 0,
  quorum_met INTEGER NOT NULL DEFAULT 0,
  false_alert_risk REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f50_corrob_verif
  ON gods_eye_f50_source_corroborations (tenant_id, verification_id, verified_at DESC);
