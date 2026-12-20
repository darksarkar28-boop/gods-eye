import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF40Service } from '../../../infra/platform-integration/final_platform_integration_service.js';

test('R32-F40 (final-platform-integration): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF40Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create(
      'tenant-iso-a',
      'actor-iso-a',
      { title: 'R32-F40 Isolated Verification Record' },
      { idempotencyKey: 'iso-40-1' },
    );
    const id = created?.id || created?.record?.id;
    assert.ok(id, 'persisted record id returned');
    const crossTenant = await service.get('tenant-iso-b', id);
    assert.equal(crossTenant, null, 'tenant isolation enforced');
  } finally {
    close();
  }
});
