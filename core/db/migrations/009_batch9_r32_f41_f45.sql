-- Batch 9 (R32-F41 .. R32-F45) Normalized SQLite Persistence Schema (Issue #20)
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F41: AIS Dark-Fleet & STS-Transfer Detector
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_ais_dark_fleet_alerts_f41 (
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

CREATE INDEX IF NOT EXISTS idx_f41_ais_tenant_status
  ON gods_eye_ais_dark_fleet_alerts_f41 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f41_gap_detections (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  alert_id TEXT NOT NULL,
  mmsi TEXT NOT NULL,
  peer_mmsi TEXT,
  gap_minutes REAL NOT NULL DEFAULT 0.0,
  distance_km REAL NOT NULL DEFAULT 0.0,
  implied_knots REAL NOT NULL DEFAULT 0.0,
  sts_suspected INTEGER NOT NULL DEFAULT 0,
  risk_score REAL NOT NULL DEFAULT 0.0,
  sanctions_match INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f41_gap_alert
  ON gods_eye_f41_gap_detections (tenant_id, alert_id, detected_at DESC);

-- =============================================================================
-- R32-F42: GPS/GNSS Spoofing & Jamming Heatmap
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_gnss_spoofing_cells_f42 (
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

CREATE INDEX IF NOT EXISTS idx_f42_gnss_tenant_status
  ON gods_eye_gnss_spoofing_cells_f42 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f42_h3_interference_samples (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  cell_id TEXT NOT NULL,
  h3_index TEXT NOT NULL,
  nic_score INTEGER NOT NULL DEFAULT 8,
  nacp_score INTEGER NOT NULL DEFAULT 9,
  ais_jump_km REAL NOT NULL DEFAULT 0.0,
  severity TEXT NOT NULL DEFAULT 'low',
  sample_count INTEGER NOT NULL DEFAULT 1,
  checksum TEXT NOT NULL,
  sampled_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f42_h3_cell
  ON gods_eye_f42_h3_interference_samples (tenant_id, cell_id, sampled_at DESC);

-- =============================================================================
-- R32-F43: 4D Multi-Domain Time-Scrubber Engine
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_multi_domain_timelines_f43 (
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

CREATE INDEX IF NOT EXISTS idx_f43_tl_tenant_status
  ON gods_eye_multi_domain_timelines_f43 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f43_spatiotemporal_keyframes (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  timeline_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  z_order_key TEXT NOT NULL,
  ts_ms INTEGER NOT NULL,
  lat REAL NOT NULL,
  lon REAL NOT NULL,
  alt_m REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  indexed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f43_kf_timeline
  ON gods_eye_f43_spatiotemporal_keyframes (tenant_id, timeline_id, ts_ms ASC);

-- =============================================================================
-- R32-F44: SGP4 Satellite Overpass & Conjunction
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_satellite_overpasses_f44 (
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

CREATE INDEX IF NOT EXISTS idx_f44_sat_tenant_status
  ON gods_eye_satellite_overpasses_f44 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f44_conjunction_events (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  overpass_id TEXT NOT NULL,
  norad_id TEXT NOT NULL,
  secondary_norad_id TEXT,
  tca_iso TEXT NOT NULL,
  miss_distance_km REAL NOT NULL DEFAULT 0.0,
  max_elevation_deg REAL NOT NULL DEFAULT 0.0,
  conjunction_risk TEXT NOT NULL DEFAULT 'low',
  checksum TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f44_conj_overpass
  ON gods_eye_f44_conjunction_events (tenant_id, overpass_id, computed_at DESC);

-- =============================================================================
-- R32-F45: Sentinel-1/2 & SAR Change-Detection
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_sar_change_detections_f45 (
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

CREATE INDEX IF NOT EXISTS idx_f45_sar_tenant_status
  ON gods_eye_sar_change_detections_f45 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f45_backscatter_diffs (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  detection_id TEXT NOT NULL,
  stac_item_id TEXT NOT NULL,
  sensor TEXT NOT NULL DEFAULT 'sentinel-1-sar',
  before_db REAL NOT NULL DEFAULT 0.0,
  after_db REAL NOT NULL DEFAULT 0.0,
  diff_db REAL NOT NULL DEFAULT 0.0,
  anomaly_pct REAL NOT NULL DEFAULT 0.0,
  change_detected INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL,
  analyzed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f45_diff_detection
  ON gods_eye_f45_backscatter_diffs (tenant_id, detection_id, analyzed_at DESC);
