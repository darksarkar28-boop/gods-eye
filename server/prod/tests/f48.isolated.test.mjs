import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF48Service } from '../../../geo/h3-geofence/sub_second_h3_polygon_geofence_service.js';

test('R32-F48 (sub-second-h3-polygon-geofence-engine): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF48Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F48 Isolated Verification Record',
      input: { title: 'R32-F48 Isolated Verification Record' },
      idempotencyKey: 'iso-48-1',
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
