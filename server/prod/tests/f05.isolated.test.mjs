import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { openProdDatabase } from '../../../core/db/sqliteClient.js';
import { createF05Service } from '../../../core/osint/osint_entity_sanctions_graph_r42_service.js';

test('R32-F05 (osint-entity-sanctions-graph-r42): isolated SQLite persistence & service smoke test', async () => {
  const { db, close } = openProdDatabase(':memory:');
  try {
    const service = createF05Service({
      db,
      keyPair: generateKeyPairSync('ed25519'),
    });
    assert.ok(service, 'service instance created');
    const created = await service.create({
      tenantId: 'tenant-iso-a',
      actorId: 'actor-iso-a',
      title: 'R32-F05 Isolated Verification Record',
      input: {
        entities: [
          {
            id: 'org1',
            name: 'Harbor',
            type: 'organization',
            riskWeight: 10,
            sanctioned: false,
          },
        ],
        edges: [],
        rules: [],
        metadata: {},
        title: 'R32-F05 Isolated Verification Record',
      },
      idempotencyKey: 'iso-05-1',
    });
    const id = created?.id || created?.record?.id;
    assert.ok(id, 'persisted record id returned');
    const page = await service.list({ tenantId: 'tenant-iso-a', limit: 1 });
    assert.equal(page.total, 1);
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

test('restart, rotation, ambiguous names and list refresh', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'entities-')),
    path = join(dir, 'db');
  let store = openProdDatabase(path);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const keyPair = generateKeyPairSync('ed25519'),
    tenantId = 'tenant',
    actorId = 'actor';
  const input = {
    entities: [
      { id: 'org1', name: 'Harbor', type: 'organization' },
      { id: 'org2', name: 'Harbor', type: 'organization' },
    ],
    edges: [{ from: 'org1', to: 'org2', relation: 'owns' }],
    metadata: {
      sanctions: {
        version: 1,
        entries: [
          { id: 'org1', name: 'Harbor', url: 'https://example.org/entry' },
        ],
      },
    },
  };
  const { record } = await createF05Service({ db: store.db, keyPair }).create({
    tenantId,
    actorId,
    input: { ...input, title: 'Evidence' },
  });
  const { id, version } = record;
  assert.deepEqual(
    record.payload.entities.map((e) => e.sanctioned),
    [true, false],
  );
  assert.deepEqual(
    record.payload.metadata.matches.map((m) => m.exact),
    [true, false],
  );
  store.close();
  store = openProdDatabase(path);
  const service = createF05Service({ db: store.db, keyPair });
  const data = await service.getById({ tenantId, id });
  const { payloadDigest, signatureBase64 } = (data.record ?? data).payload
    .signature;
  assert.equal(
    service.verifyDigestSignature({ payloadDigest, signatureBase64 }).valid,
    true,
  );
  const rotated = createF05Service({
    db: store.db,
    keyPair: generateKeyPairSync('ed25519'),
  });
  assert.equal(
    rotated.verifyDigestSignature({ payloadDigest, signatureBase64 }).valid,
    false,
  );
  const refresh = (v) =>
    service.update({
      tenantId,
      actorId,
      id,
      expectedVersion: version,
      input: { metadata: { sanctions: { version: v, entries: [] } } },
    });
  await assert.rejects(refresh(1), { code: 'LIST_VERSION_CONFLICT' });
  const updated = await refresh(2);
  assert.equal(updated.record.payload.entities[0].sanctioned, false);
});
