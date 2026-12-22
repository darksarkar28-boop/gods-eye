import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '../auth/authGuard.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

const ALLOWED_TABLES = new Set([
  'gods_eye_core_f01_state_f01',
  'gods_eye_core_f02_state_f02',
  'gods_eye_core_f03_state_f03',
  'gods_eye_core_f04_state_f04',
  'gods_eye_core_f05_state_f05',
  'gods_eye_core_f06_state_f06',
  'gods_eye_core_f07_state_f07',
  'gods_eye_core_f08_state_f08',
  'gods_eye_reliability_incidents_f09',
  'gods_eye_ai_routing_traces_f10',
  'gods_eye_telemetry_slo_windows_f11',
  'gods_eye_mcp_tool_invocations_f12',
  'gods_eye_cloudevents_outbox_f13',
  'gods_eye_search_sync_checkpoints_f14',
  'gods_eye_ci_quality_snapshots_f15',
  'gods_eye_api_key_grants_f16',
  'gods_eye_storage_partition_catalog_f17',
  'gods_eye_security_audit_ledger_f18',
  'gods_eye_onboarding_progress_f19',
  'gods_eye_billing_entitlements_f20',
  'gods_eye_perf_benchmark_runs_f21',
  'gods_eye_collab_crdt_snapshots_f22',
  'gods_eye_report_schedules_f23',
  'gods_eye_document_export_jobs_f24',
  'gods_eye_experiment_assignments_f25',
  'gods_eye_comms_delivery_log_f26',
  'gods_eye_enterprise_scim_sync_f27',
  'gods_eye_graph_sync_entities_f28',
  'gods_eye_audio_media_sessions_f29',
  'gods_eye_ocr_extraction_jobs_f30',
  'gods_eye_deployment_release_meta_f31',
  'gods_eye_installed_extensions_f32',
  'gods_eye_i18n_override_bundles_f33',
  'gods_eye_mobile_sync_cursors_f34',
  'gods_eye_autonomous_agent_runs_f35',
  'gods_eye_regional_shard_directory_f36',
  'gods_eye_ecosystem_federation_links_f37',
  'gods_eye_web_workspace_sessions_f38',
  'gods_eye_desktop_sync_state_f39',
  'gods_eye_platform_integration_links_f40',
  'gods_eye_ais_dark_fleet_alerts_f41',
  'gods_eye_gnss_spoofing_cells_f42',
  'gods_eye_multi_domain_timelines_f43',
  'gods_eye_satellite_overpasses_f44',
  'gods_eye_sar_change_detections_f45',
  'gods_eye_port_congestion_eta_f46',
  'gods_eye_military_adsb_tracks_f47',
  'gods_eye_h3_geofences_f48',
  'gods_eye_ubo_graphs_f49',
  'gods_eye_osint_verifications_f50',
  'gods_eye_public_cctv_feeds_f51',
  'gods_eye_hazard_asset_impacts_f52',
  'gods_eye_subsea_corridors_f53',
  'gods_eye_crdt_war_rooms_f54',
  'gods_eye_notam_airspace_f55',
  'gods_eye_cargo_manifests_f56',
  'gods_eye_nl_geo_queries_f57',
  'gods_eye_exec_sitreps_f58',
  'gods_eye_gpu_instance_pools_f59',
  'gods_eye_e2ee_asset_layers_f60',
  'gods_eye_supply_chain_boms_f61',
  'gods_eye_telecom_outages_f62',
  'gods_eye_offline_appliances_f63',
  'gods_eye_mcp_geoint_servers_f64',
  'gods_eye_community_feeders_f65',
  'gods_eye_maritime_weather_routes_f66',
  'gods_eye_border_queues_f67',
  'gods_eye_uas_airspace_f68',
  'gods_eye_evidence_vaults_f69',
  'gods_eye_pattern_of_life_f70',
  'gods_eye_gis_imports_f71',
  'gods_eye_voice_ops_f72',
  'gods_eye_evacuation_corridors_f73',
  'gods_eye_usage_meters_f74',
  'gods_eye_tauri_workstations_f75',
  'gods_eye_chokepoint_risk_f76',
  'gods_eye_crisis_widgets_f77',
  'gods_eye_p8_sentinel_f78',
  'gods_eye_open_weight_models_f79',
  'gods_eye_autonomous_nl_f80',
]);

/**
 * Deterministically canonicalize any JSON-serializable value for stable hashing.
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
    .join(',')}}`;
}

/**
 * Compute real SHA-256 hex digest over canonical JSON.
 * @param {unknown} value
 * @returns {string}
 */
export function sha256Json(value) {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(value), 'utf8')
    .digest('hex');
}

/**
 * Encrypt UTF-8 plaintext using AES-256-GCM with a key derived via SHA-256.
 * @param {string} plaintext
 * @param {string} keyMaterial
 * @returns {{ alg: 'AES-256-GCM', iv: string, tag: string, ciphertext: string }}
 */
export function encryptAes256Gcm(plaintext, keyMaterial) {
  if (typeof keyMaterial !== 'string' || keyMaterial.length < 16) {
    throw new Error('AES-256-GCM encryption requires >= 16-char key material');
  }
  const key = crypto.createHash('sha256').update(keyMaterial, 'utf8').digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([
    cipher.update(String(plaintext), 'utf8'),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'AES-256-GCM',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: enc.toString('base64'),
  };
}

/**
 * Decrypt an AES-256-GCM envelope produced by encryptAes256Gcm.
 * @param {{ alg: string, iv: string, tag: string, ciphertext: string }} envelope
 * @param {string} keyMaterial
 * @returns {string}
 */
export function decryptAes256Gcm(envelope, keyMaterial) {
  const validPart = (value, size) =>
    typeof value === 'string' &&
    Buffer.from(value, 'base64').toString('base64') === value &&
    (size === undefined || Buffer.from(value, 'base64').length === size);
  if (
    !envelope ||
    envelope.alg !== 'AES-256-GCM' ||
    typeof keyMaterial !== 'string' ||
    keyMaterial.length < 16 ||
    !validPart(envelope.iv, 12) ||
    !validPart(envelope.tag, 16) ||
    !validPart(envelope.ciphertext)
  ) {
    throw new Error('Invalid AES-256-GCM envelope');
  }
  const key = crypto.createHash('sha256').update(keyMaterial, 'utf8').digest();
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(envelope.iv, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  const dec = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ]);
  return dec.toString('utf8');
}

/**
 * Build a CloudEvents 1.0 structured envelope.
 * @param {{ type: string, source: string, subject: string, tenantId: string, data: unknown }} params
 */
export function buildCloudEvent({ type, source, subject, tenantId, data }) {
  return {
    specversion: '1.0',
    id: crypto.randomUUID(),
    type,
    source,
    subject,
    time: new Date().toISOString(),
    datacontenttype: 'application/json',
    tenantid: tenantId,
    data,
  };
}

/**
 * Open a real SQLite database (via Node 24 built-in node:sqlite DatabaseSync)
 * and run all pending SQL migrations idempotently.
 * @param {string} [dbPath]
 */
export function openProdDatabase(dbPath = ':memory:') {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      'PRAGMA foreign_keys = ON; PRAGMA busy_timeout=3000; PRAGMA recursive_triggers=ON;',
    );
    if (dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL;');
    }
    runMigrations(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return {
    db,
    dbPath,
    close() {
      db.close();
    },
  };
}

/**
 * Execute all SQL migration files under core/db/migrations/ in lexical order.
 * @param {DatabaseSync} db
 */
export function runMigrations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  const checkStmt = db.prepare(
    'SELECT version FROM schema_migrations WHERE version = ?',
  );
  const insertStmt = db.prepare(
    'INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)',
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const file of files) {
      if (checkStmt.get(file)) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      db.exec(sql);
      insertStmt.run(file, new Date().toISOString());
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

/**
 * Seed an API key into the live SQLite api_keys table (stores SHA-256 hash only).
 * @param {DatabaseSync} db
 * @param {{ id?: string, tenantId: string, actorId: string, rawKey: string, roles: string[], permissions?: string[] }} params
 */
export function seedApiKey(
  db,
  { id, tenantId, actorId, rawKey, roles = ['operator'], permissions = [] },
) {
  const keyId = id || `key_${crypto.randomUUID()}`;
  const keyHash = sha256Hex(rawKey);
  db.prepare(
    `INSERT INTO api_keys
      (id, tenant_id, actor_id, key_hash, roles_json, permissions_json, created_at, revoked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
  ).run(
    keyId,
    tenantId,
    actorId,
    keyHash,
    JSON.stringify(roles),
    JSON.stringify(permissions),
    new Date().toISOString(),
  );
  return { id: keyId, keyHash };
}

/**
 * Create a live SQLite API key lookup callback for core/auth/authGuard.js.
 * @param {DatabaseSync} db
 */
export function createApiKeyLookup(db) {
  const stmt = db.prepare(
    `SELECT id, tenant_id, actor_id, roles_json, permissions_json
     FROM api_keys
     WHERE key_hash = ? AND revoked_at IS NULL`,
  );
  return async (keyHash) => {
    const row = stmt.get(keyHash);
    if (!row) return null;
    return {
      keyId: row.id,
      tenantId: row.tenant_id,
      actorId: row.actor_id,
      roles_json: row.roles_json,
      permissions_json: row.permissions_json,
    };
  };
}

/**
 * Create a per-tenant token-bucket rate limiter (returns HTTP 429 metadata on exhaustion).
 * @param {{ maxRequests?: number, windowMs?: number }} [options]
 */
export function createTenantRateLimiter({
  maxRequests = 60,
  windowMs = 60_000,
} = {}) {
  const buckets = new Map();
  return {
    consume(tenantId, nowMs = Date.now()) {
      const key = String(tenantId || 'anonymous');
      let entry = buckets.get(key);
      if (!entry || nowMs >= entry.resetAt) {
        entry = { count: 0, resetAt: nowMs + windowMs };
        buckets.set(key, entry);
      }
      entry.count += 1;
      if (entry.count > maxRequests) {
        const retryAfterSec = Math.max(
          1,
          Math.ceil((entry.resetAt - nowMs) / 1000),
        );
        return { allowed: false, remaining: 0, retryAfterSec };
      }
      return {
        allowed: true,
        remaining: Math.max(0, maxRequests - entry.count),
        retryAfterSec: 0,
      };
    },
    reset() {
      buckets.clear();
    },
  };
}

/**
 * Sliding-window circuit breaker with [SES-2] deterministic fallback (<500ms).
 * @param {{ failureThreshold?: number, cooldownMs?: number }} [options]
 */
export function createCircuitBreaker({
  failureThreshold = 3,
  cooldownMs = 5_000,
} = {}) {
  let failures = 0;
  let openUntil = 0;
  return {
    getState(nowMs = Date.now()) {
      if (openUntil > nowMs) return 'OPEN';
      if (openUntil > 0 && openUntil <= nowMs) return 'HALF_OPEN';
      return 'CLOSED';
    },
    async execute(primaryFn, fallbackFn, nowMs = Date.now()) {
      if (openUntil > nowMs) {
        const data = await fallbackFn({ reason: 'circuit_open' });
        return { data, fallbackUsed: true, circuitState: 'OPEN' };
      }
      try {
        const data = await primaryFn();
        failures = 0;
        openUntil = 0;
        return { data, fallbackUsed: false, circuitState: 'CLOSED' };
      } catch (err) {
        failures += 1;
        if (failures >= failureThreshold) {
          openUntil = nowMs + cooldownMs;
        }
        const data = await fallbackFn({
          reason: err?.message || 'primary_error',
        });
        return {
          data,
          fallbackUsed: true,
          circuitState: openUntil > nowMs ? 'OPEN' : 'DEGRADED',
        };
      }
    },
    reset() {
      failures = 0;
      openUntil = 0;
    },
  };
}

/**
 * Create a real SQLite repository for a specific Batch 1 feature state table.
 * Enforces strict tenant_id scoping, optimistic locking (version),
 * idempotency keys, tamper-evident hash-chained audit events, and usage ledger writes.
 * @param {{ db: DatabaseSync, tableName: string, featureId: string, eventType: string }} config
 */
export function createSqliteRepository({
  db,
  tableName,
  featureId,
  eventType,
}) {
  if (!ALLOWED_TABLES.has(tableName)) {
    throw new Error(`Disallowed SQLite state table: ${tableName}`);
  }

  const hydrate = (row) => {
    if (!row) return null;
    return {
      id: row.id,
      tenantId: row.tenant_id,
      title: row.title,
      status: row.status,
      version: row.version,
      payload: JSON.parse(row.payload_json),
      checksum: row.checksum,
      createdBy: row.created_by,
      updatedBy: row.updated_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  };

  const appendAudit = ({ tenantId, entityId, actorId, action, data }) => {
    const prev = db
      .prepare(
        `SELECT event_hash FROM gods_eye_audit_events
         WHERE tenant_id = ? AND feature_id = ?
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(tenantId, featureId);
    const prevHash = prev ? prev.event_hash : '0'.repeat(64);
    const envelope = buildCloudEvent({
      type: eventType,
      source: `/gods-eye/${featureId.toLowerCase()}`,
      subject: `${entityId}:${action}`,
      tenantId,
      data,
    });
    const eventHash = sha256Json({ prevHash, envelope });
    db.prepare(
      `INSERT INTO gods_eye_audit_events
        (id, tenant_id, feature_id, entity_id, event_type, actor_id, envelope_json, prev_hash, event_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      envelope.id,
      tenantId,
      featureId,
      entityId,
      eventType,
      actorId,
      JSON.stringify(envelope),
      prevHash,
      eventHash,
      envelope.time,
    );
    return { envelope, prevHash, eventHash };
  };

  const repository = {
    getIdempotent({ tenantId, idempotencyKey }) {
      if (!idempotencyKey) return null;
      const row = db
        .prepare(
          `SELECT response_json FROM idempotency_keys
           WHERE tenant_id = ? AND feature_id = ? AND idempotency_key = ?`,
        )
        .get(tenantId, featureId, idempotencyKey);
      return row ? JSON.parse(row.response_json) : null;
    },

    saveIdempotent({ tenantId, idempotencyKey, response }) {
      if (!idempotencyKey) return;
      db.prepare(
        `INSERT OR IGNORE INTO idempotency_keys
          (tenant_id, feature_id, idempotency_key, response_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(
        tenantId,
        featureId,
        idempotencyKey,
        JSON.stringify(response),
        new Date().toISOString(),
      );
    },

    recordUsage({
      tenantId,
      actorId,
      action,
      units = 1,
      latencyMs = 0,
      fallbackUsed = false,
    }) {
      db.prepare(
        `INSERT INTO usage_ledger
          (id, tenant_id, feature_id, actor_id, action, units, latency_ms, fallback_used, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        crypto.randomUUID(),
        tenantId,
        featureId,
        actorId,
        action,
        units,
        Number(latencyMs.toFixed(3)),
        fallbackUsed ? 1 : 0,
        new Date().toISOString(),
      );
    },

    getUsageSummary({ tenantId }) {
      const row = db
        .prepare(
          `SELECT COUNT(*) AS requests,
                  COALESCE(SUM(units), 0) AS total_units,
                  COALESCE(AVG(latency_ms), 0) AS avg_latency_ms,
                  COALESCE(SUM(fallback_used), 0) AS fallback_count
           FROM usage_ledger
           WHERE tenant_id = ? AND feature_id = ?`,
        )
        .get(tenantId, featureId);
      return {
        requests: Number(row?.requests || 0),
        totalUnits: Number(row?.total_units || 0),
        avgLatencyMs: Number(Number(row?.avg_latency_ms || 0).toFixed(3)),
        fallbackCount: Number(row?.fallback_count || 0),
      };
    },

    create({
      tenantId,
      id = crypto.randomUUID(),
      title,
      status = 'active',
      payload,
      actorId,
      checksum,
    }) {
      const now = new Date().toISOString();
      const computedChecksum =
        checksum || sha256Json({ id, tenantId, title, status, payload });
      db.prepare(
        `INSERT INTO ${tableName}
          (id, tenant_id, title, status, version, payload_json, checksum, created_by, updated_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      ).run(
        id,
        tenantId,
        title,
        status,
        JSON.stringify(payload),
        computedChecksum,
        actorId,
        actorId,
        now,
        now,
      );
      const audit = appendAudit({
        tenantId,
        entityId: id,
        actorId,
        action: 'created',
        data: { id, title, status, version: 1, checksum: computedChecksum },
      });
      const record = hydrate(
        db
          .prepare(`SELECT * FROM ${tableName} WHERE id = ? AND tenant_id = ?`)
          .get(id, tenantId),
      );
      return { record, audit };
    },

    getById({ tenantId, id }) {
      const row = db
        .prepare(`SELECT * FROM ${tableName} WHERE id = ? AND tenant_id = ?`)
        .get(id, tenantId);
      return hydrate(row);
    },

    list({ tenantId, status = null, limit = 50, offset = 0 }) {
      const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
      const safeOffset = Math.max(Number(offset) || 0, 0);
      const where = status
        ? 'WHERE tenant_id = ? AND status = ?'
        : 'WHERE tenant_id = ?';
      const args = status ? [tenantId, status] : [tenantId];
      const rows = db
        .prepare(
          `SELECT * FROM ${tableName} ${where}
           ORDER BY updated_at DESC, rowid DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...args, safeLimit, safeOffset);
      const totalRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${tableName} ${where}`)
        .get(...args);
      return {
        items: rows.map(hydrate),
        total: Number(totalRow?.cnt || 0),
        limit: safeLimit,
        offset: safeOffset,
      };
    },

    update({
      tenantId,
      id,
      expectedVersion,
      title,
      status,
      payload,
      actorId,
      checksum,
    }) {
      const existing = this.getById({ tenantId, id });
      if (!existing) {
        const err = new Error(`Entity not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      if (
        expectedVersion !== undefined &&
        Number(expectedVersion) !== existing.version
      ) {
        const err = new Error(
          `Optimistic lock conflict: expected version ${expectedVersion}, current is ${existing.version}`,
        );
        err.statusCode = 409;
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      const nextTitle = title !== undefined ? title : existing.title;
      const nextStatus = status !== undefined ? status : existing.status;
      const nextPayload = payload !== undefined ? payload : existing.payload;
      const nextVersion = existing.version + 1;
      const now = new Date().toISOString();
      const computedChecksum =
        checksum ||
        sha256Json({
          id,
          tenantId,
          title: nextTitle,
          status: nextStatus,
          version: nextVersion,
          payload: nextPayload,
        });
      const res = db
        .prepare(
          `UPDATE ${tableName}
           SET title = ?, status = ?, version = ?, payload_json = ?, checksum = ?, updated_by = ?, updated_at = ?
           WHERE id = ? AND tenant_id = ? AND version = ?`,
        )
        .run(
          nextTitle,
          nextStatus,
          nextVersion,
          JSON.stringify(nextPayload),
          computedChecksum,
          actorId,
          now,
          id,
          tenantId,
          existing.version,
        );
      if (res.changes === 0) {
        const err = new Error('Concurrent modification detected');
        err.statusCode = 409;
        err.code = 'VERSION_CONFLICT';
        throw err;
      }
      const audit = appendAudit({
        tenantId,
        entityId: id,
        actorId,
        action: 'updated',
        data: {
          id,
          title: nextTitle,
          status: nextStatus,
          version: nextVersion,
          checksum: computedChecksum,
        },
      });
      const record = this.getById({ tenantId, id });
      return { record, audit };
    },

    delete({ tenantId, id, actorId, expectedVersion }) {
      const existing = this.getById({ tenantId, id });
      if (!existing) {
        const err = new Error(`Entity not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      if (expectedVersion !== undefined && expectedVersion !== existing.version)
        throw Object.assign(new Error('Stale version'), {
          statusCode: 409,
          code: 'VERSION_CONFLICT',
        });
      const result = db
        .prepare(
          `DELETE FROM ${tableName} WHERE id = ? AND tenant_id = ? AND version = ?`,
        )
        .run(id, tenantId, existing.version);
      if (!result.changes)
        throw Object.assign(new Error('Stale version'), {
          statusCode: 409,
          code: 'VERSION_CONFLICT',
        });
      appendAudit({
        tenantId,
        entityId: id,
        actorId,
        action: 'deleted',
        data: { id, version: existing.version },
      });
      return { deleted: true, id, deletedBy: actorId };
    },

    listAuditEvents({ tenantId, entityId = null }) {
      const rows = entityId
        ? db
            .prepare(
              `SELECT * FROM gods_eye_audit_events
               WHERE tenant_id = ? AND feature_id = ? AND entity_id = ?
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(tenantId, featureId, entityId)
        : db
            .prepare(
              `SELECT * FROM gods_eye_audit_events
               WHERE tenant_id = ? AND feature_id = ?
               ORDER BY created_at ASC, rowid ASC`,
            )
            .all(tenantId, featureId);
      return rows.map((r) => ({
        id: r.id,
        entityId: r.entity_id,
        eventType: r.event_type,
        actorId: r.actor_id,
        envelope: JSON.parse(r.envelope_json),
        prevHash: r.prev_hash,
        eventHash: r.event_hash,
        createdAt: r.created_at,
      }));
    },
  };

  // Couple the domain write and its audit record, even inside caller transactions.
  for (const op of ['create', 'update', 'delete']) {
    const action = repository[op];
    repository[op] = (args) => {
      db.exec('SAVEPOINT domain_write');
      try {
        const result = action.call(repository, args);
        db.exec('RELEASE domain_write');
        return result;
      } catch (error) {
        db.exec('ROLLBACK TO domain_write; RELEASE domain_write');
        throw error;
      }
    };
  }
  return repository;
}
