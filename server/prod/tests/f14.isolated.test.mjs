import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF14Service } from '../../../search/meili/r24_hybrid_lexical_vector_search_adapter_service.js';

test('R32-F14 (r24-hybrid-lexical-vector-search-adapter): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF14Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create(
      'tenant-iso-a',
      'actor-iso-a',
      { title: 'R32-F14 Isolated Verification Record' },
      { idempotencyKey: 'iso-14-1' },
    );
    const id = created?.id || created?.record?.id;
    assert.ok(id, 'persisted record id returned');
    const crossTenant = await service.get('tenant-iso-b', id);
    assert.equal(crossTenant, null, 'tenant isolation enforced');
  } finally {
    close();
  }
});
