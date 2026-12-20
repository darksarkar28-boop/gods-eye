# Verification Standards (`gods-eye`)

Every production pull request and batch branch in `darksarkar28-boop/gods-eye` MUST pass all local and CI verification gates with **0 errors, 0 warnings, 0 skipped tests**:

1. **Formatter Check:** `npm run format:check`
2. **Import Direction & Package Boundaries:** `npm run check:boundaries`
3. **Unit & Integration Regression Tests (JSON Report):**
   ```bash
   node scripts/ci/run-tests-json.mjs --out /tmp/gods-eye-test-report.json \
     server/ci/verifyPrEvidence.test.mjs \
     server/auth/authGuard.test.mjs \
     src/tooling/viteBuild.test.mjs
   ```
4. **Fail-Closed Policy & Evidence Gate:**
   ```bash
   node scripts/ci/verify-pr-evidence.mjs --test-report /tmp/gods-eye-test-report.json
   node scripts/ci/verify-pr-evidence.mjs --diff main..HEAD
   ```
5. **Production Build:** `npm run build`

## Mandatory 4-Layer Production Completion Rule
- **Layer 1:** Real persistent SQLite (`node:sqlite`) SQL migrations (`IF NOT EXISTS`, composite `tenant_id` indexes, `version` column) + live DB repository classes (no volatile in-memory Map/array runtime adapters inside production API routes).
- **Layer 2:** Complete domain logic using real `node:crypto` (HMAC-SHA256, AES-256-GCM, SHA-256, `timingSafeEqual`), strict tenant isolation, idempotency deduplication, optimistic locking (`409`), immutable usage ledgers, cascading deletes, and deterministic fallback.
- **Layer 3:** Centralized fail-closed auth (`core/auth/authGuard.js`) wired to DB SHA-256 API keys + validated env HMAC-SHA256 tokens/sessions, zero spoofable identity/role headers, `Cache-Control: no-store`, 1 dedicated schema-validated REST route per feature + exact roadmap slug alias.
- **Layer 4:** Mounted interactive CRUD UI wired via authenticated `fetch()` + positive and negative regression test suites.
