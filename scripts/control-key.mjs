import { randomBytes } from 'node:crypto';
import { openProdDatabase, seedApiKey } from '../core/db/sqliteClient.js';
import { storagePath } from '../server/prod/batch1Plugin.js';

const [action, tenantId, subject, role, ...extra] = process.argv.slice(2);
const valid = (v) =>
  typeof v === 'string' && /^[a-zA-Z0-9@_.-]{1,128}$/.test(v);
if (
  !valid(tenantId) ||
  !valid(subject) ||
  extra.length ||
  !(
    (action === 'issue' && ['viewer', 'operator'].includes(role)) ||
    (action === 'revoke' && !role)
  )
) {
  console.error(
    'Usage: node scripts/control-key.mjs issue TENANT ACTOR viewer|operator OR revoke TENANT KEY_ID',
  );
  process.exitCode = 2;
} else {
  process.umask(0o077);
  const store = openProdDatabase(storagePath());
  try {
    const { db } = store;
    if (action === 'issue') {
      const rawKey = randomBytes(32).toString('base64url');
      const { id } = seedApiKey(db, {
        tenantId,
        actorId: subject,
        rawKey,
        roles: [role],
        permissions:
          role === 'operator'
            ? ['prod:read', 'prod:write', 'prod:delete']
            : ['prod:read'],
      });
      console.log(JSON.stringify({ id, rawKey }));
    } else {
      const { changes } = db
        .prepare(
          'UPDATE api_keys SET revoked_at=? WHERE tenant_id=? AND id=? AND revoked_at IS NULL',
        )
        .run(new Date().toISOString(), tenantId, subject);
      if (!changes) throw new Error('No active key in that tenant');
      console.log('Revoked');
    }
  } finally {
    store.close();
  }
}
