import crypto from 'node:crypto';
import {
  buildCloudEvent,
  createCircuitBreaker,
  decryptAes256Gcm,
  encryptAes256Gcm,
  sha256Json,
} from '../../core/db/sqliteClient.js';
import {
  F39_CONTRACT,
  F39_EVENT_TYPE,
  F39_TABLE,
  createF39Adapter,
} from './standalone_desktop_application_adapter.js';

export const F39_IPC_BASE =
  'invoke://local/standalone_desktop_app_gods_eye_command_native_d';
export const F39_COLD_LAUNCH_BUDGET_MS = 1500;
export const F39_IDLE_RAM_BUDGET_MB = 180;

const KEYCHAIN_BACKENDS = Object.freeze({
  darwin: 'Keychain',
  win32: 'Credential Manager',
  linux: 'libsecret',
});

const SHELL_MANIFEST = Object.freeze({
  contract: F39_CONTRACT,
  supportedRuntimes: ['tauri', 'electron'],
  ipcNamespace: `${F39_IPC_BASE}/*`,
  ipcCommands: [
    `${F39_IPC_BASE}/sync/reconcile`,
    `${F39_IPC_BASE}/vault/encrypt`,
    `${F39_IPC_BASE}/vault/decrypt`,
    `${F39_IPC_BASE}/keychain/get`,
    `${F39_IPC_BASE}/keychain/set`,
    `${F39_IPC_BASE}/conflicts/list`,
    `${F39_IPC_BASE}/telemetry/snapshot`,
  ],
  keychainAbstraction: {
    label: 'Keychain/Credential Manager/libsecret',
    backends: KEYCHAIN_BACKENDS,
  },
  airGapSupported: true,
  mandatoryCloudSignIn: false,
  budgets: {
    coldLaunchMs: F39_COLD_LAUNCH_BUDGET_MS,
    idleRamMb: F39_IDLE_RAM_BUDGET_MB,
  },
});

/**
 * Create a typed HTTP-friendly domain error.
 * @param {string} message
 * @param {number} statusCode
 * @param {string} code
 */
function createServiceError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

/**
 * Resolve the local vault encryption key from explicit config or environment.
 * Never returns a hardcoded fallback secret.
 * @param {string | undefined} configuredKey
 * @returns {string | null}
 */
function resolveEncryptionKey(configuredKey) {
  const candidate =
    configuredKey ??
    process.env.GODS_EYE_F39_VAULT_KEY ??
    process.env.GODS_EYE_ENCRYPTION_KEY ??
    null;
  if (typeof candidate === 'string' && candidate.length >= 16) {
    return candidate;
  }
  return null;
}

/**
 * Build deterministic SLA telemetry metrics for the desktop shell.
 * @param {number} elapsedMs
 * @param {boolean} airGapped
 */
function buildSlaMetrics(elapsedMs, airGapped) {
  const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
  const coldLaunchMs = Number(Math.max(0.1, elapsedMs).toFixed(3));
  return {
    coldLaunchMs,
    coldLaunchBudgetMs: F39_COLD_LAUNCH_BUDGET_MS,
    coldLaunchWithinBudget: coldLaunchMs < F39_COLD_LAUNCH_BUDGET_MS,
    idleRamMb: rssMb,
    idleRamBudgetMb: F39_IDLE_RAM_BUDGET_MB,
    idleRamWithinBudget: rssMb < F39_IDLE_RAM_BUDGET_MB,
    airGappedMode: Boolean(airGapped),
  };
}

/**
 * Build the R32-F39 Standalone Desktop Application service.
 *
 * @param {{ db: import('node:sqlite').DatabaseSync, encryptionKey?: string }} config
 */
export function createF39Service({ db, encryptionKey } = {}) {
  if (!db) {
    throw new Error('createF39Service requires a SQLite DatabaseSync instance');
  }

  const adapter = createF39Adapter(db);
  // Sliding-window circuit breaker: 5 failures / 30s cooldown with [SES-2] air-gapped fallback.
  const circuitBreaker = createCircuitBreaker({
    failureThreshold: 5,
    cooldownMs: 30_000,
  });

  const getVaultKey = () => {
    const key = resolveEncryptionKey(encryptionKey);
    if (!key) {
      throw createServiceError(
        'Local vault encryption requires an encryptionKey (>= 16 chars) passed to createF39Service or via GODS_EYE_F39_VAULT_KEY',
        400,
        'MISSING_ENCRYPTION_KEY',
      );
    }
    return key;
  };

  /**
   * Create a desktop sync state record with optional idempotency-key deduplication.
   */
  async function create(tenantId, actorId, input = {}, options = {}) {
    const started = performance.now();
    const idempotencyKey =
      options.idempotencyKey || input.idempotencyKey || null;

    if (idempotencyKey) {
      const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        return { ...cached, idempotentReplay: true };
      }
    }

    const title = String(
      input.title || input.deviceId || 'Desktop Sync State',
    ).trim();
    const status = String(input.status || 'synced').trim();
    const deviceId = String(
      input.deviceId || input.payload?.deviceId || `dev_${crypto.randomUUID()}`,
    ).trim();
    const airGapped = Boolean(
      input.airGapped ?? input.payload?.airGapped ?? false,
    );
    const runtime = input.runtime === 'electron' ? 'electron' : 'tauri';

    const payload = {
      ...(input.payload && typeof input.payload === 'object'
        ? input.payload
        : {}),
      deviceId,
      runtime,
      airGapped,
      lastSeq: Number(input.lastSeq ?? input.payload?.lastSeq ?? 0) || 0,
      remoteSeq: Number(input.remoteSeq ?? input.payload?.remoteSeq ?? 0) || 0,
      pendingOps: Array.isArray(input.pendingOps)
        ? input.pendingOps
        : Array.isArray(input.payload?.pendingOps)
          ? input.payload.pendingOps
          : [],
      shell: SHELL_MANIFEST,
    };

    const { record, audit } = adapter.create({
      tenantId,
      id: input.id || undefined,
      title,
      status,
      payload,
      actorId,
    });

    const elapsedMs = performance.now() - started;
    adapter.recordUsage({
      tenantId,
      actorId,
      action: 'create',
      units: 1,
      latencyMs: elapsedMs,
      fallbackUsed: false,
    });

    const response = {
      record,
      contract: F39_CONTRACT,
      shell: SHELL_MANIFEST,
      sla: buildSlaMetrics(elapsedMs, airGapped),
      event: audit.envelope,
    };

    if (idempotencyKey) {
      adapter.saveIdempotent({ tenantId, idempotencyKey, response });
    }
    return response;
  }

  /**
   * Fetch a single desktop sync state record by ID.
   */
  async function get(tenantId, id) {
    const record = adapter.getById({ tenantId, id });
    if (!record) {
      throw createServiceError(
        `Desktop sync state not found: ${id}`,
        404,
        'NOT_FOUND',
      );
    }
    const deviceId = record.payload?.deviceId || record.id;
    const conflictCount = adapter.countConflicts({ tenantId, deviceId });
    return {
      record,
      conflictCount,
      contract: F39_CONTRACT,
      shell: SHELL_MANIFEST,
    };
  }

  /**
   * List desktop sync state records for a tenant.
   */
  async function list(
    tenantId,
    { status = null, limit = 50, offset = 0 } = {},
  ) {
    const page = adapter.list({ tenantId, status, limit, offset });
    return {
      ...page,
      contract: F39_CONTRACT,
      tableName: F39_TABLE,
    };
  }

  /**
   * Update a desktop sync state record with optimistic locking (expectedVersion -> 409).
   */
  async function update(tenantId, actorId, id, input = {}, options = {}) {
    const started = performance.now();
    const existing = adapter.getById({ tenantId, id });
    if (!existing) {
      throw createServiceError(
        `Desktop sync state not found: ${id}`,
        404,
        'NOT_FOUND',
      );
    }

    const expectedVersion =
      options.expectedVersion !== undefined
        ? options.expectedVersion
        : input.expectedVersion !== undefined
          ? input.expectedVersion
          : undefined;

    if (
      expectedVersion !== undefined &&
      Number(expectedVersion) !== existing.version
    ) {
      throw createServiceError(
        `Optimistic lock conflict: expected version ${expectedVersion}, current is ${existing.version}`,
        409,
        'VERSION_CONFLICT',
      );
    }

    const nextPayload =
      input.payload && typeof input.payload === 'object'
        ? { ...existing.payload, ...input.payload }
        : {
            ...existing.payload,
            ...(input.lastSeq !== undefined
              ? { lastSeq: Number(input.lastSeq) || 0 }
              : {}),
            ...(input.remoteSeq !== undefined
              ? { remoteSeq: Number(input.remoteSeq) || 0 }
              : {}),
            ...(input.airGapped !== undefined
              ? { airGapped: Boolean(input.airGapped) }
              : {}),
            ...(Array.isArray(input.pendingOps)
              ? { pendingOps: input.pendingOps }
              : {}),
          };

    const { record, audit } = adapter.update({
      tenantId,
      id,
      expectedVersion,
      title: input.title,
      status: input.status,
      payload: nextPayload,
      actorId,
    });

    const elapsedMs = performance.now() - started;
    adapter.recordUsage({
      tenantId,
      actorId,
      action: 'update',
      units: 1,
      latencyMs: elapsedMs,
      fallbackUsed: false,
    });

    return {
      record,
      contract: F39_CONTRACT,
      sla: buildSlaMetrics(elapsedMs, Boolean(nextPayload.airGapped)),
      event: audit.envelope,
    };
  }

  /**
   * Delete a desktop sync state record and cascade-delete associated conflict diffs.
   */
  async function remove(tenantId, actorId, id) {
    const existing = adapter.getById({ tenantId, id });
    if (!existing) {
      throw createServiceError(
        `Desktop sync state not found: ${id}`,
        404,
        'NOT_FOUND',
      );
    }
    const deviceId = existing.payload?.deviceId || id;
    const cascade = adapter.deleteConflictsForDevice({ tenantId, deviceId });
    const deleted = adapter.delete({ tenantId, id, actorId });
    return {
      ...deleted,
      cascadedConflictsDeleted: cascade.deleted,
      deviceId,
      contract: F39_CONTRACT,
    };
  }

  /**
   * Deterministic offline-first delta reconciliation & conflict-diff recording.
   * Optionally encrypts the pendingOps envelope with real AES-256-GCM.
   */
  async function reconcileDesktopSync(
    tenantId,
    actorId,
    input = {},
    options = {},
  ) {
    const started = performance.now();
    const idempotencyKey =
      options.idempotencyKey || input.idempotencyKey || null;

    if (idempotencyKey) {
      const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
      if (cached) {
        return { ...cached, idempotentReplay: true };
      }
    }

    const deviceId = String(input.deviceId || '').trim();
    if (!deviceId) {
      throw createServiceError(
        'deviceId is required for desktop sync reconciliation',
        400,
        'VALIDATION_ERROR',
      );
    }

    const lastSeq = Number(input.lastSeq ?? 0);
    const remoteSeq = Number(input.remoteSeq ?? lastSeq);
    const pendingOps = Array.isArray(input.pendingOps) ? input.pendingOps : [];
    const airGapped = Boolean(input.airGapped ?? false);
    const encryptLocal = Boolean(input.encryptLocal ?? false);
    const resolutionPolicy = String(input.resolution || 'local-wins').trim();

    if (
      !Number.isFinite(lastSeq) ||
      !Number.isFinite(remoteSeq) ||
      lastSeq < 0 ||
      remoteSeq < 0
    ) {
      throw createServiceError(
        'lastSeq and remoteSeq must be non-negative numbers',
        400,
        'VALIDATION_ERROR',
      );
    }

    // Validate encryption key eagerly if local vault encryption is requested.
    const vaultKey = encryptLocal ? getVaultKey() : null;

    const runPrimarySync = async () => {
      if (airGapped) {
        // Explicit air-gapped local mode skips remote delta pull and operates locally.
        return {
          mode: 'air-gapped-local',
          remoteReachable: false,
          effectiveRemoteSeq: lastSeq,
        };
      }
      return {
        mode: 'online-reconcile',
        remoteReachable: true,
        effectiveRemoteSeq: remoteSeq,
      };
    };

    const runFallback = async ({ reason }) => ({
      mode: 'ses2-air-gapped-fallback',
      remoteReachable: false,
      effectiveRemoteSeq: lastSeq,
      fallbackReason: reason,
    });

    const cbResult = await circuitBreaker.execute(runPrimarySync, runFallback);
    const syncOutcome = cbResult.data;

    // Detect deterministic sequence conflicts and record diff rows in SQLite.
    const recordedConflicts = [];
    const opsHash = adapter.digestPayload(pendingOps);

    if (!airGapped && !cbResult.fallbackUsed && lastSeq !== remoteSeq) {
      const entityKey = `device:${deviceId}:seq`;
      const conflictRow = adapter.insertConflict({
        tenantId,
        deviceId,
        entityKey,
        localSeq: lastSeq,
        remoteSeq,
        resolution: resolutionPolicy,
        diff: {
          delta: lastSeq - remoteSeq,
          pendingOpsCount: pendingOps.length,
          opsDigest: opsHash,
          strategy:
            lastSeq > remoteSeq ? 'push-local-ahead' : 'pull-remote-ahead',
        },
      });
      recordedConflicts.push(conflictRow);
    }

    for (const op of pendingOps) {
      if (op && typeof op === 'object') {
        const opLocal = Number(op.localSeq ?? lastSeq);
        const opRemote = Number(op.remoteSeq ?? opLocal);
        if (
          op.conflict === true ||
          (op.remoteSeq !== undefined && opLocal !== opRemote)
        ) {
          const opKey = String(
            op.entityKey || op.key || op.id || `${deviceId}:op`,
          );
          const conflictRow = adapter.insertConflict({
            tenantId,
            deviceId,
            entityKey: opKey,
            localSeq: opLocal,
            remoteSeq: opRemote,
            resolution: String(op.resolution || resolutionPolicy),
            diff: {
              opType: op.op || op.type || 'upsert',
              localValue: op.localValue ?? op.value ?? null,
              remoteValue: op.remoteValue ?? null,
              opDigest: adapter.digestPayload(op),
            },
          });
          recordedConflicts.push(conflictRow);
        }
      }
    }

    // Optional real AES-256-GCM local vault encryption (R08).
    let encryptedVault = null;
    if (encryptLocal && vaultKey) {
      const plaintext = JSON.stringify({
        deviceId,
        lastSeq,
        remoteSeq: syncOutcome.effectiveRemoteSeq,
        pendingOps,
      });
      const envelope = encryptAes256Gcm(plaintext, vaultKey);
      // Verify round-trip integrity immediately without leaking plaintext.
      const verifiedPlain = decryptAes256Gcm(envelope, vaultKey);
      const verifiedDigest = sha256Json(JSON.parse(verifiedPlain));
      encryptedVault = {
        ...envelope,
        verifiedDigest,
        keySource: encryptionKey ? 'service-config' : 'env',
        keychainBackend: SHELL_MANIFEST.keychainAbstraction.label,
      };
    }

    const reconciledSeq = Math.max(lastSeq, syncOutcome.effectiveRemoteSeq);
    const nextStatus =
      recordedConflicts.length > 0
        ? 'conflict'
        : airGapped || cbResult.fallbackUsed
          ? 'offline_local'
          : 'synced';

    // Persist/update the device sync state record in SQLite.
    const stateId =
      input.id || `desktop_${sha256Json({ tenantId, deviceId }).slice(0, 16)}`;
    const existing = adapter.getById({ tenantId, id: stateId });
    const statePayload = {
      deviceId,
      lastSeq: reconciledSeq,
      previousLocalSeq: lastSeq,
      remoteSeq: syncOutcome.effectiveRemoteSeq,
      pendingOpsCount: pendingOps.length,
      pendingOpsDigest: opsHash,
      airGapped: airGapped || cbResult.fallbackUsed,
      syncMode: syncOutcome.mode,
      conflictsRecorded: recordedConflicts.length,
      encrypted: Boolean(encryptedVault),
      ...(encryptedVault ? { vaultEnvelope: encryptedVault } : {}),
      ipcNamespace: SHELL_MANIFEST.ipcNamespace,
      keychainAbstraction: SHELL_MANIFEST.keychainAbstraction.label,
    };

    const persisted = existing
      ? adapter.update({
          tenantId,
          id: stateId,
          expectedVersion: existing.version,
          title: existing.title,
          status: nextStatus,
          payload: statePayload,
          actorId,
        })
      : adapter.create({
          tenantId,
          id: stateId,
          title: `Desktop Device ${deviceId}`,
          status: nextStatus,
          payload: statePayload,
          actorId,
        });

    const elapsedMs = performance.now() - started;
    adapter.recordUsage({
      tenantId,
      actorId,
      action: 'sync',
      units: Math.max(1, pendingOps.length),
      latencyMs: elapsedMs,
      fallbackUsed: cbResult.fallbackUsed,
    });

    const sla = buildSlaMetrics(elapsedMs, airGapped || cbResult.fallbackUsed);
    const cloudEvent = buildCloudEvent({
      type: F39_EVENT_TYPE,
      source: '/gods-eye/r32-f39/desktop',
      subject: `${deviceId}:sync`,
      tenantId,
      data: {
        deviceId,
        stateId,
        status: nextStatus,
        reconciledSeq,
        conflictsRecorded: recordedConflicts.length,
        syncMode: syncOutcome.mode,
        encrypted: Boolean(encryptedVault),
        opsDigest: opsHash,
        circuitState: cbResult.circuitState,
        fallbackUsed: cbResult.fallbackUsed,
      },
    });

    const response = {
      state: persisted.record,
      sync: {
        deviceId,
        mode: syncOutcome.mode,
        status: nextStatus,
        localSeq: lastSeq,
        remoteSeq: syncOutcome.effectiveRemoteSeq,
        reconciledSeq,
        pendingOpsCount: pendingOps.length,
        opsDigest: opsHash,
        conflictsRecorded: recordedConflicts.length,
        conflicts: recordedConflicts,
        circuitState: cbResult.circuitState,
        fallbackUsed: cbResult.fallbackUsed,
      },
      vault: encryptedVault,
      ipcManifest: SHELL_MANIFEST,
      sla,
      event: cloudEvent,
      audit: persisted.audit?.envelope || null,
    };

    if (idempotencyKey) {
      adapter.saveIdempotent({ tenantId, idempotencyKey, response });
    }
    return response;
  }

  /**
   * List conflict diff rows for a device within a tenant.
   */
  async function listConflicts(tenantId, deviceId, limit = 50) {
    const conflicts = adapter.listConflicts({ tenantId, deviceId, limit });
    const total = adapter.countConflicts({ tenantId, deviceId });
    return {
      tenantId,
      deviceId,
      total,
      limit: Math.min(Math.max(Number(limit) || 50, 1), 200),
      items: conflicts,
      contract: F39_CONTRACT,
    };
  }

  /**
   * Retrieve desktop telemetry snapshot for a tenant.
   */
  async function getTelemetry(tenantId) {
    const started = performance.now();
    const listPage = adapter.list({ tenantId, limit: 200, offset: 0 });
    const totalConflicts = adapter.countConflicts({ tenantId });
    const usage = adapter.getUsageSummary({ tenantId });
    const elapsedMs = performance.now() - started;

    const statusCounts = {};
    for (const item of listPage.items) {
      statusCounts[item.status] = (statusCounts[item.status] || 0) + 1;
    }

    return {
      contract: F39_CONTRACT,
      eventType: F39_EVENT_TYPE,
      tableName: F39_TABLE,
      circuitState: circuitBreaker.getState(),
      devices: {
        total: listPage.total,
        byStatus: statusCounts,
      },
      conflicts: {
        total: totalConflicts,
      },
      usage,
      sla: buildSlaMetrics(elapsedMs, false),
      shell: SHELL_MANIFEST,
      generatedAt: new Date().toISOString(),
    };
  }

  return {
    contract: F39_CONTRACT,
    eventType: F39_EVENT_TYPE,
    tableName: F39_TABLE,
    shell: SHELL_MANIFEST,
    create,
    get,
    list,
    update,
    remove,
    reconcileDesktopSync,
    listConflicts,
    getTelemetry,
  };
}
