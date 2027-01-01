-- Pre-upgrade samples have no verified feeder identity. Preserve them for
-- history but never let them establish independent agreement.
ALTER TABLE gods_eye_f42_h3_interference_samples ADD COLUMN feeder_hash TEXT;
CREATE INDEX idx_f42_fresh ON gods_eye_f42_h3_interference_samples
  (tenant_id, sampled_at DESC, h3_index, feeder_hash);
