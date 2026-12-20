import { performance } from 'node:perf_hooks';
import {
  F18_CONTRACT,
  F18_EVENT_TYPE,
  F18_TABLE,
} from './r08_zero_knowledge_e2ee_sensitive_vault_mode_adapter.js';

/**
 * Create the F18 domain service wrapping the adapter with idempotency,
 * usage telemetry, and CloudEvents 1.0 envelopes.
 * @param {{ adapter: ReturnType<import('./r08_zero_knowledge_e2ee_sensitive_vault_mode_adapter.js').createF18Adapter> }} config
 */
export function createF18Service({ adapter }) {
  if (!adapter) {
    throw new Error('createF18Service requires an adapter instance');
  }

  return {
    table: F18_TABLE,
    contract: F18_CONTRACT,
    eventType: F18_EVENT_TYPE,

    createEntry({
      tenantId,
      id,
      title,
      status = 'active',
      payload = {},
      actorId = 'system',
      idempotencyKey = null,
    }) {
      const startedAt = performance.now();
      if (idempotencyKey) {
        const cached = adapter.getIdempotent({ tenantId, idempotencyKey });
        if (cached) {
          return { ...cached, idempotentReplay: true };
        }
      }

      const { record, audit } = adapter.create({
        tenantId,
        id,
        title,
        status,
        payload,
        actorId,
      });

      const response = {
        record,
        event: audit.envelope,
        eventHash: audit.eventHash,
        contract: F18_CONTRACT,
        idempotentReplay: false,
      };

      if (idempotencyKey) {
        adapter.saveIdempotent({ tenantId, idempotencyKey, response });
      }

      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'ledger.create',
        latencyMs: performance.now() - startedAt,
      });

      return response;
    },

    getEntry({ tenantId, id }) {
      const record = adapter.getById({ tenantId, id });
      if (!record) {
        const err = new Error(`Entity not found: ${id}`);
        err.statusCode = 404;
        err.code = 'NOT_FOUND';
        throw err;
      }
      return record;
    },

    listEntries({ tenantId, status = null, limit = 50, offset = 0 }) {
      return adapter.list({ tenantId, status, limit, offset });
    },

    updateEntry({
      tenantId,
      id,
      expectedVersion,
      title,
      status,
      payload,
      actorId = 'system',
    }) {
      const startedAt = performance.now();
      const { record, audit } = adapter.update({
        tenantId,
        id,
        expectedVersion,
        title,
        status,
        payload,
        actorId,
      });
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'ledger.update',
        latencyMs: performance.now() - startedAt,
      });
      return {
        record,
        event: audit.envelope,
        eventHash: audit.eventHash,
        contract: F18_CONTRACT,
      };
    },

    deleteEntry({ tenantId, id, actorId = 'system' }) {
      const startedAt = performance.now();
      const result = adapter.delete({ tenantId, id, actorId });
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'ledger.delete',
        latencyMs: performance.now() - startedAt,
      });
      return result;
    },

    sealSecret({
      tenantId,
      actorId = 'system',
      vaultKey,
      plaintext,
      clientPassphrase,
      zanzibarResource = '',
    }) {
      const startedAt = performance.now();
      const blob = adapter.sealSecret({
        tenantId,
        actorId,
        vaultKey,
        plaintext,
        clientPassphrase,
        zanzibarResource,
      });
      const event = adapter.emitCloudEvent({
        tenantId,
        subject: `vault:${vaultKey}:sealed`,
        data: {
          vaultKey: blob.vaultKey,
          alg: blob.alg,
          keyFingerprint: blob.keyFingerprint,
          zanzibarResource: blob.zanzibarResource,
          version: blob.version,
        },
      });
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'vault.seal',
        latencyMs: performance.now() - startedAt,
      });
      return {
        ...blob,
        event,
        contract: F18_CONTRACT,
      };
    },

    async unsealSecret({
      tenantId,
      actorId = 'system',
      vaultKey,
      clientPassphrase,
    }) {
      const startedAt = performance.now();
      const result = await adapter.unsealSecret({
        tenantId,
        actorId,
        vaultKey,
        clientPassphrase,
      });
      const event = adapter.emitCloudEvent({
        tenantId,
        subject: `vault:${vaultKey}:unsealed`,
        data: {
          vaultKey: result.vaultKey,
          keyFingerprint: result.keyFingerprint,
          version: result.version,
          actorId,
        },
      });
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'vault.unseal',
        latencyMs: performance.now() - startedAt,
      });
      return {
        ...result,
        event,
        contract: F18_CONTRACT,
      };
    },

    listVaultSecrets(tenantId) {
      return adapter.listVaultBlobs(tenantId);
    },

    writeZanzibarTuple({
      tenantId,
      resource,
      relation,
      subject,
      actorId = 'system',
    }) {
      const startedAt = performance.now();
      const tuple = adapter.writeZanzibarTuple({
        tenantId,
        resource,
        relation,
        subject,
      });
      const event = adapter.emitCloudEvent({
        tenantId,
        subject: `zanzibar:${resource}:${relation}`,
        data: tuple,
      });
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'zanzibar.write',
        latencyMs: performance.now() - startedAt,
      });
      return {
        tuple,
        event,
        contract: F18_CONTRACT,
      };
    },

    listZanzibarTuples(tenantId) {
      return adapter.listZanzibarTuples(tenantId);
    },

    async checkZanzibarPermission({
      tenantId,
      resource,
      relation,
      subject,
      targetTenantId = null,
      simulateFailure = false,
      actorId = 'system',
    }) {
      const startedAt = performance.now();
      const decision = await adapter.checkZanzibarPermission({
        tenantId,
        resource,
        relation,
        subject,
        targetTenantId,
        simulateFailure,
      });
      const event = adapter.emitCloudEvent({
        tenantId,
        subject: `zanzibar:${resource}:check`,
        data: {
          resource,
          relation,
          subject,
          allowed: decision.allowed,
          cacheHit: decision.cacheHit,
          fallbackUsed: decision.fallbackUsed,
          decisionLatencyMs: decision.decisionLatencyMs,
        },
      });
      adapter.recordUsage({
        tenantId,
        actorId,
        action: 'zanzibar.check',
        latencyMs: performance.now() - startedAt,
        fallbackUsed: decision.fallbackUsed,
      });
      return {
        ...decision,
        event,
      };
    },

    getAuditEvents({ tenantId, entityId = null }) {
      return adapter.listAuditEvents({ tenantId, entityId });
    },

    getStatus() {
      return {
        featureId: 'R32-F18',
        table: F18_TABLE,
        contract: F18_CONTRACT,
        eventType: F18_EVENT_TYPE,
        circuitState: adapter.circuitBreaker.getState(),
        recentFailures: adapter.circuitBreaker.getFailureCount(),
      };
    },
  };
}
