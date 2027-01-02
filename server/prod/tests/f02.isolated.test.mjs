import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF02Service } from '../../../core/4d/4d_temporal_incident_playback_scrubber_service.js';

test('R32-F02 (4d-temporal-incident-playback-scrubber): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF02Service({ db });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F02 Isolated Verification Record',
      input: {
        title: 'Workspace entry',
        startEpochMs: 1700000000000,
        endEpochMs: 1700000060000,
        frames: [
          {
            timestampMs: 1700000000500,
            entityId: 'track',
            lat: 12,
            lon: 15,
            alt: 100,
          },
        ],
      },
      idempotencyKey: 'iso-02-1',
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

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
test('restart preserves sorted frames, bounded credit, cursor and checksum validation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'seek-'));
  const path = join(dir, 'db');
  let store = openProdDatabase(path);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const tenantId = 'a',
    actorId = 'u';
  const input = {
    title: 'Incident history',
    startEpochMs: 10,
    endEpochMs: 50,
    maxBufferFrames: 2,
    frames: [40, 10, 30, 20].map((timestampMs) => ({
      timestampMs,
      lat: 1,
      lon: 1,
      alt: 5,
      entityId: 'a',
    })),
  };
  const { record } = await createF02Service({ db: store.db }).create({
    tenantId,
    actorId,
    input,
  });
  const id = record.id;
  store.close();
  store = openProdDatabase(path);
  const service = createF02Service({ db: store.db });
  const query = { tenantId, id, from: 15, version: 1 };
  const first = service.readChunk(query);
  assert.deepEqual(
    first.items.map((f) => f.timestampMs),
    [20],
  );
  assert.equal(
    service.readChunk({ ...query, offset: first.next }).items[0].timestampMs,
    30,
  );
  await service.update({
    tenantId,
    actorId,
    id,
    expectedVersion: 1,
    input: { cursorEpochMs: 31 },
  });
  assert.throws(() => service.readChunk(query), { statusCode: 409 });
  assert.equal(
    (await service.getById({ tenantId, id })).payload.cursorEpochMs,
    31,
  );
  store.db
    .prepare(
      "UPDATE gods_eye_core_f02_state_f02 SET payload_json=json_set(payload_json,'$.frames[0].lat',51) WHERE id=?",
    )
    .run(id);
  assert.throws(() => service.readChunk({ ...query, version: 2 }), {
    code: 'FRAME_INTEGRITY',
  });
});
