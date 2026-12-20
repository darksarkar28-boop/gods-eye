import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF75Service } from '../../../desktop/tauri-workstation/native_tauri_desktop_tactical_workstation_service.js';

test('R32-F75 (native-tauri-desktop-tactical-workstation): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF75Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F75 Isolated Verification Record',
      input: { title: 'R32-F75 Isolated Verification Record' },
      idempotencyKey: 'iso-75-1',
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
