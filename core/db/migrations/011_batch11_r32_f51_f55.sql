-- Batch 11 (R32-F51 .. R32-F55) Normalized SQLite Persistence Schema (Issue #20)
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F51: Live Public-CCTV & Traffic-Cam Vision
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_public_cctv_feeds_f51 (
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

CREATE INDEX IF NOT EXISTS idx_f51_cctv_tenant_status
  ON gods_eye_public_cctv_feeds_f51 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f51_vision_anomalies (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  feed_id TEXT NOT NULL,
  camera_id TEXT NOT NULL,
  stream_healthy INTEGER NOT NULL DEFAULT 1,
  auto_hidden INTEGER NOT NULL DEFAULT 0,
  anomaly_class TEXT NOT NULL DEFAULT 'none',
  confidence REAL NOT NULL DEFAULT 0.0,
  fps_measured REAL NOT NULL DEFAULT 2.0,
  pii_redacted INTEGER NOT NULL DEFAULT 1,
  checksum TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f51_anom_feed
  ON gods_eye_f51_vision_anomalies (tenant_id, feed_id, detected_at DESC);

-- =============================================================================
-- R32-F52: Wildfires, Seismic & Cyclone Asset-Impact
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_hazard_asset_impacts_f52 (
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

CREATE INDEX IF NOT EXISTS idx_f52_hazard_tenant_status
  ON gods_eye_hazard_asset_impacts_f52 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f52_impact_assessments (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  hazard_id TEXT NOT NULL,
  source_feed TEXT NOT NULL,
  hazard_type TEXT NOT NULL,
  asset_id TEXT NOT NULL,
  distance_km REAL NOT NULL DEFAULT 0.0,
  buffer_km REAL NOT NULL DEFAULT 25.0,
  impact_severity TEXT NOT NULL DEFAULT 'low',
  e2ee_protected INTEGER NOT NULL DEFAULT 0,
  recompute_interval_min INTEGER NOT NULL DEFAULT 15,
  checksum TEXT NOT NULL,
  assessed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f52_assess_hazard
  ON gods_eye_f52_impact_assessments (tenant_id, hazard_id, assessed_at DESC);

-- =============================================================================
-- R32-F53: Submarine Cable & Pipeline Proximity Guard
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_subsea_corridors_f53 (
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

CREATE INDEX IF NOT EXISTS idx_f53_corridor_tenant_status
  ON gods_eye_subsea_corridors_f53 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f53_proximity_alerts (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  corridor_id TEXT NOT NULL,
  mmsi TEXT NOT NULL,
  vessel_tonnage REAL NOT NULL DEFAULT 0.0,
  draft_meters REAL NOT NULL DEFAULT 0.0,
  speed_knots REAL NOT NULL DEFAULT 0.0,
  course_delta_deg REAL NOT NULL DEFAULT 0.0,
  corridor_distance_m REAL NOT NULL DEFAULT 0.0,
  fishing_filtered INTEGER NOT NULL DEFAULT 0,
  anchor_drag_suspected INTEGER NOT NULL DEFAULT 0,
  alert_severity TEXT NOT NULL DEFAULT 'low',
  checksum TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f53_prox_corridor
  ON gods_eye_f53_proximity_alerts (tenant_id, corridor_id, detected_at DESC);

-- =============================================================================
-- R32-F54: Collaborative CRDT War-Room & Drawings
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_crdt_war_rooms_f54 (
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

CREATE INDEX IF NOT EXISTS idx_f54_warroom_tenant_status
  ON gods_eye_crdt_war_rooms_f54 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f54_drawing_ops (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  lamport_clock INTEGER NOT NULL DEFAULT 1,
  op_type TEXT NOT NULL,
  geometry_type TEXT NOT NULL DEFAULT 'pin',
  chunk_count INTEGER NOT NULL DEFAULT 1,
  sync_latency_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f54_ops_room
  ON gods_eye_f54_drawing_ops (tenant_id, room_id, lamport_clock DESC);

-- =============================================================================
-- R32-F55: Aviation NOTAM, TFR & Airspace-Closure
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_notam_airspace_f55 (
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

CREATE INDEX IF NOT EXISTS idx_f55_notam_tenant_status
  ON gods_eye_notam_airspace_f55 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f55_parsed_notams (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  airspace_id TEXT NOT NULL,
  notam_id TEXT NOT NULL,
  fir_code TEXT NOT NULL DEFAULT 'ZZZZ',
  lower_fl INTEGER NOT NULL DEFAULT 0,
  upper_fl INTEGER NOT NULL DEFAULT 999,
  radius_nm REAL NOT NULL DEFAULT 5.0,
  parsed_ok INTEGER NOT NULL DEFAULT 1,
  fallback_raw_tooltip INTEGER NOT NULL DEFAULT 0,
  plain_summary TEXT NOT NULL DEFAULT '',
  checksum TEXT NOT NULL,
  parsed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f55_parsed_airspace
  ON gods_eye_f55_parsed_notams (tenant_id, airspace_id, parsed_at DESC);
