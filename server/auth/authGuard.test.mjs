import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAuthGuard,
  requireSigningSecret,
  sha256Hex,
  signPrincipalToken,
} from '../../core/auth/authGuard.js';

const SECRET = 'gods-eye-test-signing-secret-minimum-32-bytes-0123456789';

test('requireSigningSecret fails closed when missing or too short', () => {
  assert.throws(() => requireSigningSecret(''));
  assert.throws(() => requireSigningSecret('short-secret'));
  assert.equal(requireSigningSecret(SECRET), SECRET);
});

test('authGuard rejects missing credentials and raw spoofable identity headers with 401 and no-store', async () => {
  const guard = createAuthGuard({ signingSecret: SECRET });
  const r1 = await guard.authenticate({ headers: {} });
  assert.equal(r1.ok, false);
  assert.equal(r1.status, 401);
  assert.equal(r1.headers['Cache-Control'], 'no-store');

  const r2 = await guard.authenticate({
    headers: {
      'x-tenant-id': 'tenant-a',
      'x-actor-id': 'actor-1',
      'x-actor-roles': 'admin',
    },
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 401);
  assert.equal(r2.error, 'unauthenticated_spoofed_identity_headers_rejected');
});

test('authGuard authenticates valid HMAC-SHA256 Bearer token and rejects expired or tampered tokens', async () => {
  const nowMs = 1_750_000_000_000;
  const guard = createAuthGuard({ signingSecret: SECRET, now: () => nowMs });
  const token = signPrincipalToken(
    {
      tenantId: 'tenant-alpha',
      actorId: 'user-42',
      roles: ['operator', 'analyst'],
      exp: Math.floor(nowMs / 1000) + 600,
    },
    SECRET,
  );

  const okRes = await guard.authenticate(
    { headers: { authorization: `Bearer ${token}` } },
    { requiredRoles: ['operator'], resourceTenantId: 'tenant-alpha' },
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.principal.tenantId, 'tenant-alpha');
  assert.equal(okRes.principal.actorId, 'user-42');
  assert.equal(okRes.principal.authMethod, 'bearer_hmac');
  assert.equal(okRes.headers['Cache-Control'], 'no-store');

  const tampered = `${token.slice(0, -4)}AAAA`;
  const badSig = await guard.authenticate({
    headers: { authorization: `Bearer ${tampered}` },
  });
  assert.equal(badSig.ok, false);
  assert.equal(badSig.status, 401);

  const expiredToken = signPrincipalToken(
    {
      tenantId: 'tenant-alpha',
      actorId: 'user-42',
      roles: ['operator'],
      exp: Math.floor(nowMs / 1000) - 10,
    },
    SECRET,
  );
  const expiredRes = await guard.authenticate({
    headers: { authorization: `Bearer ${expiredToken}` },
  });
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.status, 401);
});

test('authGuard authenticates SHA-256 DB API keys and rejects revoked or unknown keys', async () => {
  const rawKey = 'ge_live_key_alpha_99887766';
  const rawRevoked = 'ge_live_key_revoked_112233';
  const dbRows = {
    [sha256Hex(rawKey)]: {
      tenant_id: 'tenant-beta',
      actor_id: 'svc-worker',
      roles_json: '["admin"]',
      permissions_json: '["write"]',
      revoked_at: null,
      expires_at: null,
    },
    [sha256Hex(rawRevoked)]: {
      tenant_id: 'tenant-beta',
      actor_id: 'svc-old',
      roles_json: '["admin"]',
      revoked_at: '2026-01-01T00:00:00Z',
    },
  };
  const guard = createAuthGuard({
    signingSecret: SECRET,
    findApiKeyByHash: (hash) => dbRows[hash] ?? null,
  });

  const ok = await guard.authenticate(
    { headers: { 'x-api-key': rawKey } },
    { requiredRoles: ['admin'], resourceTenantId: 'tenant-beta' },
  );
  assert.equal(ok.ok, true);
  assert.equal(ok.principal.authMethod, 'api_key_sha256');
  assert.equal(ok.principal.tenantId, 'tenant-beta');

  const revoked = await guard.authenticate({
    headers: { 'x-api-key': rawRevoked },
  });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.status, 401);

  const unknown = await guard.authenticate({
    headers: { 'x-api-key': 'ge_live_unknown' },
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.status, 401);
});

test('authGuard rejects cross-tenant access, insufficient roles, empty roles, and conflicting headers with 403', async () => {
  const nowMs = 1_750_000_000_000;
  const guard = createAuthGuard({ signingSecret: SECRET, now: () => nowMs });
  const token = signPrincipalToken(
    {
      tenantId: 'tenant-a',
      actorId: 'actor-a',
      roles: ['viewer'],
      exp: Math.floor(nowMs / 1000) + 600,
    },
    SECRET,
  );

  const crossTenant = await guard.authenticate(
    { headers: { authorization: `Bearer ${token}` } },
    { resourceTenantId: 'tenant-b' },
  );
  assert.equal(crossTenant.ok, false);
  assert.equal(crossTenant.status, 403);

  const wrongRole = await guard.authenticate(
    { headers: { authorization: `Bearer ${token}` } },
    { requiredRoles: ['admin'] },
  );
  assert.equal(wrongRole.ok, false);
  assert.equal(wrongRole.status, 403);

  const headerConflict = await guard.authenticate({
    headers: {
      authorization: `Bearer ${token}`,
      'x-tenant-id': 'tenant-evil',
    },
  });
  assert.equal(headerConflict.ok, false);
  assert.equal(headerConflict.status, 403);

  const roleHeaderSpoof = await guard.authenticate({
    headers: {
      authorization: `Bearer ${token}`,
      'x-actor-roles': 'admin',
    },
  });
  assert.equal(roleHeaderSpoof.ok, false);
  assert.equal(roleHeaderSpoof.status, 403);

  const emptyRolesToken = signPrincipalToken(
    {
      tenantId: 'tenant-a',
      actorId: 'actor-empty',
      roles: [],
      exp: Math.floor(nowMs / 1000) + 600,
    },
    SECRET,
  );
  const emptyRolesRes = await guard.authenticate(
    { headers: { authorization: `Bearer ${emptyRolesToken}` } },
    { requiredRoles: ['viewer'] },
  );
  assert.equal(emptyRolesRes.ok, false);
  assert.equal(emptyRolesRes.status, 403);
});

test('authGuard supports signed session cookies', async () => {
  const nowMs = 1_750_000_000_000;
  const guard = createAuthGuard({ signingSecret: SECRET, now: () => nowMs });
  const sessionToken = signPrincipalToken(
    {
      tenantId: 'tenant-cookie',
      actorId: 'user-cookie',
      roles: ['operator'],
      exp: Math.floor(nowMs / 1000) + 600,
    },
    SECRET,
  );
  const res = await guard.authenticate({
    headers: { cookie: `theme=dark; gods_eye_session=${sessionToken}` },
  });
  assert.equal(res.ok, true);
  assert.equal(res.principal.authMethod, 'session_cookie');
  assert.equal(res.principal.tenantId, 'tenant-cookie');
});
