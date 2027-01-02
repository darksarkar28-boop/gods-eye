import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF01Service } from '../../../core/webgpu/webgpu_3d_tiles_100k_track_globe_service.js';

test('R32-F01 (webgpu-3d-tiles-100k-track-globe): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF01Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F01 Isolated Verification Record',
      input: { title: 'Workspace entry', trackCapacity: 100000 },
      idempotencyKey: 'iso-01-1',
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

test('cyclic scheduling is rejected before recording any tenant data', async (t) => {
  const store = openProdDatabase(':memory:');
  t.after(() => store.close());
  const service = createF01Service({ db: store.db });
  await assert.rejects(
    service.create({
      tenantId: 'test',
      actorId: 'operator',
      input: {
        title: 'Cycle',
        pipelineNodes: [
          { id: 'a', dependsOn: ['b'], cost: 1 },
          { id: 'b', dependsOn: ['a'], cost: 1 },
        ],
      },
    }),
    { code: 'CYCLE_DETECTED' },
  );
  assert.equal(service.list({ tenantId: 'test' }).total, 0);
});
