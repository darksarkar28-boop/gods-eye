import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import {
  createF04Service,
  extractGroundedEntities,
} from '../../../core/r11/r11_collaborative_crdt_situation_rooms_service.js';

test('R32-F04 (r11-collaborative-crdt-situation-rooms): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF04Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F04 Isolated Verification Record',
      input: {
        title: 'Workspace entry',
        briefingText: 'Record observation at the harbour',
        participants: ['alice'],
      },
      idempotencyKey: 'iso-04-1',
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

test('concurrent stale edits cannot replace notes and a wrong key fails explicitly', async (t) => {
  const store = openProdDatabase(':memory:');
  t.after(() => store.close());
  const service = createF04Service({
    db: store.db,
    encryptionKey: 'a'.repeat(32),
  });
  const tenantId = 'room-tenant',
    actorId = 'owner';
  const { record } = await service.create({
    tenantId,
    actorId,
    input: {
      title: 'Room test',
      briefingText: 'Agenda',
      participants: ['alice'],
      classifiedNote: 'private',
    },
  });
  const id = record.id,
    args = { tenantId, id, actorId, expectedVersion: 1 };
  await service.update({
    ...args,
    input: {
      crdtOps: [
        {
          op: 'add',
          replicaId: 'owner',
          timestampMs: 10,
          key: 'note',
          value: 'hello',
        },
      ],
    },
  });
  await assert.rejects(
    service.update({ ...args, input: { title: 'Old state' } }),
    { statusCode: 409 },
  );
  const saved = await service.getById({ tenantId, id });
  assert.equal(saved.payload.crdtState.activeAnnotations.note.value, 'hello');
  assert.equal(saved.decryptedClassifiedNote, 'private');
  await assert.rejects(
    createF04Service({ db: store.db, encryptionKey: 'b'.repeat(32) }).getById({
      tenantId,
      id,
    }),
    { code: 'NOTE_DECRYPTION_FAILED' },
  );
});

test('structured situation reports ground supported fields in the original briefing', () => {
  const body = JSON.stringify({
    reports: [
      {
        callsign: 'AZ92',
        location: 'München',
        timestamp: 'bad',
        ignored: 'city',
      },
    ],
  });
  const { entities } = extractGroundedEntities(body);
  assert.deepEqual(
    entities.map((e) => [e.type, body.slice(e.start, e.end)]),
    [
      ['asset_id', 'AZ92'],
      ['location', 'München'],
    ],
  );
  assert.equal(
    extractGroundedEntities('{"callsign":"AZ92","location":"AZ92"}').entities
      .length,
    0,
  );
  assert.equal(
    extractGroundedEntities(body, { mode: 'ses2_fallback' }).entities.length,
    0,
  );
});
