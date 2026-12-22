# R32 workspace controls

The drawer manages named operational records for each of the 80 roadmap entries. Status is metadata on a record. It never switches a data feed, authorizes a downstream operation or claims a feature is deployed. Feature services own their domain schemas, APIs and client workflows. The existing manifest and PNGs in `public/` remain shared. Offline sync and push have separate acceptance criteria.

## Bring up a private installation

Use the supported Node version and `npm ci`. Provision an absolute SQLite file path via `GODS_EYE_SQLITE_PATH` in a private directory outside the checkout and every HTTP document root. Use owner-only permissions (0700 directory, 0600 file) and a local filesystem with SQLite locking. Configure `GODS_EYE_AUTH_SECRET` from a secret manager with at least 32 random bytes encoded as text. Keep it server-side. Missing configuration returns 503. Do not expose Vite development or preview servers directly to the internet.

1. With the database path exported, run `node scripts/control-key.mjs issue team-a operator-a operator` in a private terminal. Save the ID and one-time key in separate protected locations. For read-only access substitute `viewer` for the last argument.
2. Start `npm run dev`, or build and use `npm run preview` locally. Select **Workspace controls**, provide the key and select **Load**. A signed session can use an empty key field. A key stays in component memory until closed. Clearing or changing it cancels active requests and resets the list.
3. Select the roadmap feature, add notes, edit, pause or resume, and remove with a second confirmation. Refresh on conflict. Reload the page if a write response is lost, or retry the exact operation with its original key. Check the list before creating the same entry again.
4. Issue a replacement before revoking with `node scripts/control-key.mjs revoke team-a KEY_ID`, substituting the returned ID. Revocation affects subsequent key lookups. Rotate the signing secret to invalidate signed sessions and bearer tokens. Generate those tokens only in a trusted identity service. Set Secure, HttpOnly and SameSite on session cookies.

## HTTP contract

Under `/api/v2/gods_eye`, GET `/control` returns the catalog and client capabilities. For a slug or short alias such as `r32-f01`, GET `/{slug}/control?limit=10&offset=0` returns items, total, limit, offset and committed write count. Maximum page size is 100. GET `/{slug}/control/{id}` returns one record. A missing or out-of-scope record returns 404. IDs are server-generated UUIDs. The API never accepts tenant IDs from the body.

Send an API key in `x-api-key` or a signed bearer token or a signed session cookie. Reading requires a viewer, analyst, operator or admin role with `prod:read`. Changing data requires an operator or admin with `prod:write` or, for DELETE, `prod:delete`. The explicit `prod:*` grant covers those operation scopes. Cookie mutations require same-origin requests. Preserve the public origin at a trusted TLS boundary. The plugin uses the actual socket scheme and Host. It never trusts client-forwarded scheme headers.

Write JSON objects of at most 4 KiB. Add an `Idempotency-Key` of 12–128 letters, digits, underscores or hyphens. POST a title (3–160 Unicode code points after trimming) to the collection. PATCH an item with its integer version and a title or status (`active` or `paused`). DELETE an item with its version. Successful creations return 201. Other successes return 200. Version mismatches and reused keys with different operations return 409. Exact retries of a committed mutation return the earlier response for 24 hours within its actor, tenant and feature. The record, audit, usage entry and receipt commit together. Updates and deletes leave the audit intact. Audit hashes provide consistency checks. An independent trusted checkpoint is needed for tamper evidence against database administrators.

The fixed limit is 60 requests per verified tenant per minute across SQLite connections. Honor Retry-After on 429. Reject oversized bodies with 413 and unsupported media with 415. Never serve a domain endpoint from the control namespace. Keep TLS, edge abuse protection, database backup, secret rotation and per-tenant authorization on downstream modules in the deployment checklist.

## Migration and restore drill

Quiesce writers and take an encrypted SQLite online backup before rollout. Verify `PRAGMA integrity_check`, migration rows, key counts and audit totals on the copy. Start one process to apply missing SQL versions in one transaction. Version 017 adds separate controls, replay receipts, rate windows and append-only audit and usage triggers. No domain table is repurposed. Check the migration ledger, read back a known tenant record and verify a second tenant cannot see it. On failure stop writers, preserve the failed volume for diagnosis, restore the verified backup to a fresh private location, point the prior release at it and reconcile writes since backup before enabling traffic. Never copy a live WAL database as a single file or delete version rows as a downgrade.

After a build, run `node scripts/qa-control-plane.mjs` against a temporary preview database and a local Puppeteer Chrome installation. The script generates disposable credentials, checks the browser workflow and removes its own database. The SQLite backup test restores a snapshot to a new file, verifies integrity, repeats a committed request and checks tenant isolation. See [incidents.md](incidents.md) for recovery.
