-- Operational records are deliberately separate from feature-owned domain state.
CREATE TABLE control_records (
  tenant_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  id TEXT NOT NULL,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 3 AND 160),
  status TEXT NOT NULL CHECK(status IN ('active','paused')),
  version INTEGER NOT NULL CHECK(version > 0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id, feature_id, id)
) STRICT;
CREATE INDEX control_order ON control_records(tenant_id, feature_id, updated_at DESC, id);
CREATE TABLE control_receipts (
  tenant_id TEXT NOT NULL,
  feature_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  response TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY(tenant_id, feature_id, actor_id, request_id)
) STRICT;
CREATE INDEX control_expiry ON control_receipts(expires_at);
CREATE TABLE tenant_limits (
  tenant_id TEXT PRIMARY KEY,
  ends INTEGER NOT NULL,
  requests INTEGER NOT NULL
) STRICT;
CREATE TRIGGER immutable_usage_update BEFORE UPDATE ON usage_ledger BEGIN SELECT RAISE(ABORT, 'immutable usage'); END;
CREATE TRIGGER immutable_usage_delete BEFORE DELETE ON usage_ledger BEGIN SELECT RAISE(ABORT, 'immutable usage'); END;
CREATE TRIGGER immutable_audit_update BEFORE UPDATE ON gods_eye_audit_events BEGIN SELECT RAISE(ABORT, 'immutable audit'); END;
CREATE TRIGGER immutable_audit_delete BEFORE DELETE ON gods_eye_audit_events BEGIN SELECT RAISE(ABORT, 'immutable audit'); END;
