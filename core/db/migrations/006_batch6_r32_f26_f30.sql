-- Batch 6 (R32-F26 .. R32-F30) Normalized SQLite Persistence Schema
-- Primary entity tables + normalized domain supporting tables with composite tenant_id indexes.

-- =============================================================================
-- R32-F26: R25 Branded Email Edge & Inbound Reply Pipe
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_comms_delivery_log_f26 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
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

CREATE INDEX IF NOT EXISTS idx_f26_delivery_tenant_status
  ON gods_eye_comms_delivery_log_f26 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f26_dkim_domains (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  selector TEXT NOT NULL DEFAULT 'godseye2026',
  mta_sts_mode TEXT NOT NULL DEFAULT 'enforce',
  mta_sts_max_age INTEGER NOT NULL DEFAULT 86400,
  signing_key_fingerprint TEXT NOT NULL,
  dkim_policy_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, domain)
);

CREATE INDEX IF NOT EXISTS idx_f26_dkim_tenant
  ON gods_eye_f26_dkim_domains (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f26_inbound_replies (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  in_reply_to TEXT,
  sender_email TEXT NOT NULL,
  recipient_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT NOT NULL,
  dkim_verified INTEGER NOT NULL DEFAULT 0,
  mta_sts_enforced INTEGER NOT NULL DEFAULT 1,
  checksum TEXT NOT NULL,
  received_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f26_replies_thread
  ON gods_eye_f26_inbound_replies (tenant_id, thread_id, received_at DESC);

-- =============================================================================
-- R32-F27: SSO (SAML/OIDC), SCIM & Immutable Audit Log
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_enterprise_scim_sync_f27 (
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

CREATE INDEX IF NOT EXISTS idx_f27_scim_tenant_status
  ON gods_eye_enterprise_scim_sync_f27 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f27_sso_providers (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  protocol TEXT NOT NULL,
  issuer TEXT NOT NULL,
  audience TEXT NOT NULL,
  client_id TEXT NOT NULL,
  cert_sha256 TEXT NOT NULL,
  config_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f27_sso_tenant
  ON gods_eye_f27_sso_providers (tenant_id, protocol, enabled);

CREATE TABLE IF NOT EXISTS gods_eye_f27_scim_rebac_tuples (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  group_name TEXT NOT NULL,
  member_id TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, group_id, member_id, object_type, object_id, relation)
);

CREATE INDEX IF NOT EXISTS idx_f27_tuples_tenant_member
  ON gods_eye_f27_scim_rebac_tuples (tenant_id, member_id, object_type);

CREATE TABLE IF NOT EXISTS gods_eye_f27_immutable_audit_log (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT NOT NULL,
  entry_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_f27_audit_tenant_created
  ON gods_eye_f27_immutable_audit_log (tenant_id, created_at DESC);

-- =============================================================================
-- R32-F28: R42 LightRAG Multi-Hop Context Enrichment
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_graph_sync_entities_f28 (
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

CREATE INDEX IF NOT EXISTS idx_f28_graph_tenant_status
  ON gods_eye_graph_sync_entities_f28 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f28_graph_nodes (
  tenant_id TEXT NOT NULL,
  graph_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  label TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  properties_json TEXT NOT NULL DEFAULT '{}',
  tokens_json TEXT NOT NULL DEFAULT '[]',
  checksum TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, graph_id, node_id)
);

CREATE INDEX IF NOT EXISTS idx_f28_nodes_tenant_type
  ON gods_eye_f28_graph_nodes (tenant_id, graph_id, entity_type);

CREATE TABLE IF NOT EXISTS gods_eye_f28_graph_edges (
  tenant_id TEXT NOT NULL,
  graph_id TEXT NOT NULL,
  edge_id TEXT NOT NULL,
  source_node_id TEXT NOT NULL,
  target_node_id TEXT NOT NULL,
  relation TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 1.0,
  properties_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, graph_id, edge_id)
);

CREATE INDEX IF NOT EXISTS idx_f28_edges_source
  ON gods_eye_f28_graph_edges (tenant_id, graph_id, source_node_id);

CREATE INDEX IF NOT EXISTS idx_f28_edges_target
  ON gods_eye_f28_graph_edges (tenant_id, graph_id, target_node_id);

-- =============================================================================
-- R32-F29: R02 Multilingual TTS & R10 Voice Command Mode
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_audio_media_sessions_f29 (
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

CREATE INDEX IF NOT EXISTS idx_f29_audio_tenant_status
  ON gods_eye_audio_media_sessions_f29 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f29_tts_chunks (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  locale TEXT NOT NULL DEFAULT 'en-US',
  voice_id TEXT NOT NULL DEFAULT 'neural-default',
  codec TEXT NOT NULL DEFAULT 'pcm16',
  sample_rate_hz INTEGER NOT NULL DEFAULT 16000,
  pcm_base64 TEXT NOT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_f29_chunks_session
  ON gods_eye_f29_tts_chunks (tenant_id, session_id, seq ASC);

CREATE TABLE IF NOT EXISTS gods_eye_f29_voice_commands (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  transcript TEXT NOT NULL,
  locale TEXT NOT NULL DEFAULT 'en-US',
  intent TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.0,
  vad_speech_ms INTEGER NOT NULL DEFAULT 0,
  executed_action_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f29_commands_session
  ON gods_eye_f29_voice_commands (tenant_id, session_id, created_at DESC);

-- =============================================================================
-- R32-F30: R34 Neural OCR & R43 Attachment Ingestion
-- =============================================================================
CREATE TABLE IF NOT EXISTS gods_eye_ocr_extraction_jobs_f30 (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed',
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

CREATE INDEX IF NOT EXISTS idx_f30_ocr_tenant_status
  ON gods_eye_ocr_extraction_jobs_f30 (tenant_id, status, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f30_ocr_pages (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  engine_used TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.0,
  words_json TEXT NOT NULL DEFAULT '[]',
  markdown_tables_json TEXT NOT NULL DEFAULT '[]',
  processing_ms REAL NOT NULL DEFAULT 0.0,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, job_id, page_number)
);

CREATE INDEX IF NOT EXISTS idx_f30_pages_job
  ON gods_eye_f30_ocr_pages (tenant_id, job_id, page_number ASC);

CREATE TABLE IF NOT EXISTS gods_eye_f30_attachments (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  sha256_hex TEXT NOT NULL,
  extracted_text TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ingested',
  created_at TEXT NOT NULL,
  PRIMARY KEY (tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_f30_attachments_sha
  ON gods_eye_f30_attachments (tenant_id, sha256_hex);
