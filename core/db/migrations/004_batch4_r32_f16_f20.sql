-- Batch 4 (R32-F16 .. R32-F20) Normalized SQLite Schema Migration
-- Primary entity tables + normalized domain supporting tables

-- R32-F16: Frozen v1.0 OpenAPI/gRPC & Typed Client SDKs
CREATE TABLE IF NOT EXISTS gods_eye_api_key_grants_f16 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f16_tenant_updated
  ON gods_eye_api_key_grants_f16 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f16_sdk_artifacts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  spec_version TEXT NOT NULL DEFAULT '1.0.0',
  language TEXT NOT NULL,
  openapi_json TEXT NOT NULL,
  grpc_proto TEXT NOT NULL,
  generated_sdk_code TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f16_sdk_tenant_created
  ON gods_eye_f16_sdk_artifacts (tenant_id, language, created_at DESC);

-- R32-F17: Postgres/Object-Store Partitioning & Backup
CREATE TABLE IF NOT EXISTS gods_eye_storage_partition_catalog_f17 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f17_tenant_updated
  ON gods_eye_storage_partition_catalog_f17 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f17_partition_rows (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  partition_key TEXT NOT NULL,
  time_bucket TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f17_rows_tenant_part_bucket
  ON gods_eye_f17_partition_rows (tenant_id, partition_key, time_bucket, created_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f17_backup_snapshots (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  catalog_id TEXT NOT NULL,
  partition_count INTEGER NOT NULL DEFAULT 0,
  row_count INTEGER NOT NULL DEFAULT 0,
  checksum TEXT NOT NULL,
  storage_uri TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'verified',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f17_backups_tenant_created
  ON gods_eye_f17_backup_snapshots (tenant_id, created_at DESC);

-- R32-F18: R08 Zero-Knowledge E2EE Sensitive Vault Mode
CREATE TABLE IF NOT EXISTS gods_eye_security_audit_ledger_f18 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f18_tenant_updated
  ON gods_eye_security_audit_ledger_f18 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f18_vault_blobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  vault_key TEXT NOT NULL,
  alg TEXT NOT NULL DEFAULT 'AES-256-GCM',
  iv_b64 TEXT NOT NULL,
  tag_b64 TEXT NOT NULL,
  ciphertext_b64 TEXT NOT NULL,
  key_fingerprint TEXT NOT NULL,
  zanzibar_resource TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (tenant_id, vault_key)
);

CREATE INDEX IF NOT EXISTS idx_f18_vault_tenant_key
  ON gods_eye_f18_vault_blobs (tenant_id, vault_key);

CREATE TABLE IF NOT EXISTS gods_eye_f18_zanzibar_tuples (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  relation TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, resource, relation, subject)
);

CREATE INDEX IF NOT EXISTS idx_f18_zanzibar_lookup
  ON gods_eye_f18_zanzibar_tuples (tenant_id, resource, relation, subject);

-- R32-F19: Zero-Friction Importer & Interactive Templates
CREATE TABLE IF NOT EXISTS gods_eye_onboarding_progress_f19 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f19_tenant_updated
  ON gods_eye_onboarding_progress_f19 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f19_imported_datasets (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  source_format TEXT NOT NULL,
  template_id TEXT,
  record_count INTEGER NOT NULL DEFAULT 0,
  normalized_json TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f19_imports_tenant_created
  ON gods_eye_f19_imported_datasets (tenant_id, created_at DESC);

-- R32-F20: Stripe/Usage Metering & Self-Serve Billing
CREATE TABLE IF NOT EXISTS gods_eye_billing_entitlements_f20 (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  idempotency_key TEXT,
  payload_json TEXT NOT NULL,
  checksum TEXT NOT NULL DEFAULT '',
  audit_checksum TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL,
  updated_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f20_tenant_updated
  ON gods_eye_billing_entitlements_f20 (tenant_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS gods_eye_f20_usage_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  meter_name TEXT NOT NULL,
  quantity REAL NOT NULL DEFAULT 0,
  unit_price_usd REAL NOT NULL DEFAULT 0,
  total_usd REAL NOT NULL DEFAULT 0,
  window_bucket TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_f20_usage_tenant_bucket
  ON gods_eye_f20_usage_events (tenant_id, meter_name, window_bucket);

CREATE TABLE IF NOT EXISTS gods_eye_f20_invoices (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  period_start TEXT NOT NULL,
  period_end TEXT NOT NULL,
  subtotal_usd REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  stripe_event_sig TEXT,
  line_items_json TEXT NOT NULL,
  checksum TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_f20_invoices_tenant_created
  ON gods_eye_f20_invoices (tenant_id, created_at DESC);
