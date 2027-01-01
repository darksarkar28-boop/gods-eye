# AGENTS.md — Standing Engineering Rules for `gods-eye`

1. **Always check live repository state** via the GitHub Public API (`darksarkar28-boop/gods-eye`) before starting a batch so no feature is duplicated or built against stale specs.
2. **Exact 100% 4-Layer Completion:** Every feature batch must deliver real SQLite (`node:sqlite`) persistence + SQL migrations, real `node:crypto` domain logic, centralized fail-closed `core/auth/authGuard.js` routes + exact roadmap slug aliases, and mounted interactive Vue CRUD UI + positive/negative tests.
3. **Test Location Rule:** `scripts/run-unit-tests.mjs` enforces `UNIT_TEST_ROOTS = ['src', 'server']`. Place all new `*.test.mjs` files under `server/` (e.g., `server/ci/`, `server/auth/`, `server/prod/`) or `src/`.
4. **Never close master tracker issues:** Use `Part of #19 (...)`, `Part of #20 (...)`, or `Part of #1 (...)` — never `Closes #19`, `Fixes #19`, `Closes #20`, or `Closes #1`.
5. **Mandatory Verification Before Commit:** Run `npm run format:check`, `npm run check:boundaries`, JSON test suite + `node scripts/ci/verify-pr-evidence.mjs --test-report`, `node scripts/ci/verify-pr-evidence.mjs --diff main..HEAD`, and `npm run build`.
