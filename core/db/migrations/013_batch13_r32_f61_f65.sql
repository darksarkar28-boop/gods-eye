-- Batch 13 (R32-F61 .. R32-F65) Normalized SQLite Persistence Schema (Issue #20)
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F61: Supply-Chain Tier-N Factory-to-Port Graph
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_supply_chain_boms_f61 (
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

CREATE INDEX IF NOT EXISTS idx_f61_bom_tenant_status
  ON gods_eye_supply_chain_boms_f61 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f61_bom_impacts (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  bom_id TEXT NOT NULL,
  disrupted_node_id TEXT NOT NULL,
  tier_depth INTEGER NOT NULL DEFAULT 1,
  sku_count_impacted INTEGER NOT NULL DEFAULT 0,
  affected_ports_json TEXT NOT NULL DEFAULT '[]',
  inferred_suppliers_json TEXT NOT NULL DEFAULT '[]',
  dag_valid INTEGER NOT NULL DEFAULT 1,
  impact_score REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  computed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f61_impacts_bom
  ON gods_eye_f61_bom_impacts (tenant_id, bom_id, computed_at DESC);

-- =============================================================================
-- R32-F62: RF/Spectrum, BGP & Internet-Outage Layer
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_telecom_outages_f62 (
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

CREATE INDEX IF NOT EXISTS idx_f62_outage_tenant_status
  ON gods_eye_telecom_outages_f62 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f62_outage_events (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  layer_id TEXT NOT NULL,
  source_feed TEXT NOT NULL DEFAULT 'bgpstream',
  h3_cell TEXT NOT NULL DEFAULT '8928308280fffff',
  asn INTEGER NOT NULL DEFAULT 0,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  bgp_flap_filtered INTEGER NOT NULL DEFAULT 0,
  outage_severity REAL NOT NULL DEFAULT 0.0,
  public_only INTEGER NOT NULL DEFAULT 1,
  checksum TEXT NOT NULL,
  detected_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f62_events_layer
  ON gods_eye_f62_outage_events (tenant_id, layer_id, detected_at DESC);

-- =============================================================================
-- R32-F63: Air-Gapped Tactical Offline Globe Appliance
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_offline_appliances_f63 (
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

CREATE INDEX IF NOT EXISTS idx_f63_appliance_tenant_status
  ON gods_eye_offline_appliances_f63 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f63_pmtiles_bundles (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  appliance_id TEXT NOT NULL,
  region_code TEXT NOT NULL DEFAULT 'global-base',
  oci_image_digest TEXT NOT NULL DEFAULT '',
  pmtiles_size_mb REAL NOT NULL DEFAULT 0.0,
  terrain_included INTEGER NOT NULL DEFAULT 1,
  outbound_packets_allowed INTEGER NOT NULL DEFAULT 0,
  airgap_verified INTEGER NOT NULL DEFAULT 1,
  checksum TEXT NOT NULL,
  packed_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f63_bundles_appliance
  ON gods_eye_f63_pmtiles_bundles (tenant_id, appliance_id, packed_at DESC);

-- =============================================================================
-- R32-F64: MCP Geospatial-Intelligence Tool Server
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_mcp_geoint_servers_f64 (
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

CREATE INDEX IF NOT EXISTS idx_f64_mcp_tenant_status
  ON gods_eye_mcp_geoint_servers_f64 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f64_tool_invocations (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  server_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  aoi_scope TEXT NOT NULL DEFAULT 'global',
  aoi_authorized INTEGER NOT NULL DEFAULT 1,
  result_count INTEGER NOT NULL DEFAULT 0,
  latency_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  invoked_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f64_invocations_server
  ON gods_eye_f64_tool_invocations (tenant_id, server_id, invoked_at DESC);

-- =============================================================================
-- R32-F65: Crowd-Sourced Community ADS-B/AIS Feeders
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_community_feeders_f65 (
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

CREATE INDEX IF NOT EXISTS idx_f65_feeder_tenant_status
  ON gods_eye_community_feeders_f65 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f65_feeder_ingests (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  feeder_id TEXT NOT NULL,
  feed_protocol TEXT NOT NULL DEFAULT 'adsb',
  ip_hash TEXT NOT NULL DEFAULT '',
  messages_count INTEGER NOT NULL DEFAULT 0,
  cross_validated INTEGER NOT NULL DEFAULT 0,
  trust_score REAL NOT NULL DEFAULT 0.5,
  spoof_flagged INTEGER NOT NULL DEFAULT 0,
  pro_tier_credit INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL,
  ingested_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f65_ingests_feeder
  ON gods_eye_f65_feeder_ingests (tenant_id, feeder_id, ingested_at DESC);
