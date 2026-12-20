import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF15Service } from '../../../tests/ci-suite/automated_contract_load_regression_ci_suite_service.js';

test('R32-F15 (automated-contract-load-regression-ci-suite): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF15Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create(
      'tenant-iso-a',
      'actor-iso-a',
      { title: 'R32-F15 Isolated Verification Record' },
      { idempotencyKey: 'iso-15-1' },
    );
    const id = created?.id || created?.record?.id;
    assert.ok(id, 'persisted record id returned');
    const crossTenant = await service.get('tenant-iso-b', id);
    assert.equal(crossTenant, null, 'tenant isolation enforced');
  } finally {
    close();
  }
});
