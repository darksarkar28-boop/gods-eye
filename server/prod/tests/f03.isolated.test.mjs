import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF03Service } from '../../../core/3d/3d_volumetric_geofence_alert_rules_service.js';

test('R32-F03 (3d-volumetric-geofence-alert-rules): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF03Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F03 Isolated Verification Record',
      input: {
        title: 'Workspace entry',
        shape: 'cylinder',
        centerLat: 10,
        centerLon: 15,
        radiusMeters: 1200,
        minAltMeters: 10,
        maxAltMeters: 1200,
      },
      idempotencyKey: 'iso-03-1',
    });
    const id = created?.id || created?.record?.id;
    assert.ok(id, 'persisted record id returned');
    const page = await service.list({
      tenantId: 'tenant-iso-a',
      limit: 1,
      offset: 0,
    });
    assert.equal(page.total, 1);
    assert.ok(Array.isArray(page.items));
    assert.equal(page.items[0].id, id);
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
