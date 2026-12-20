import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF37Service } from '../../../enterprise/federation/cross_org_federated_sharing_data_marketplace_service.js';

test('R32-F37 (cross-org-federated-sharing-data-marketplace): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF37Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F37 Isolated Verification Record',
      input: { title: 'R32-F37 Isolated Verification Record' },
      idempotencyKey: 'iso-37-1',
    });
    const id = created?.id || created?.record?.id;
    assert.ok(id, 'persisted record id returned');
    const getFn = service.get || service.getById;
    let crossTenant = null;
    try {
      crossTenant = await getFn({ tenantId: 'tenant-iso-b', id });
    } catch (err) {
      assert.equal(err?.statusCode, 404, 'tenant isolation 404 enforced');
    }
    assert.equal(crossTenant, null, 'tenant isolation enforced');
  } finally {
    close();
  }
});
