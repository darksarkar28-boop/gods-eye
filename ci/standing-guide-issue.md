# Standing Engineering & Verification Guide (`gods-eye`)

This repository enforces exact 100% 4-layer production readiness on every feature batch:

1. **Real Persistence (Layer 1):** SQLite (`node:sqlite`) SQL migrations in `core/db/migrations/` + live repository classes. Zero in-memory runtime adapters in production routes.
2. **Real Cryptography & Domain Invariants (Layer 2):** `node:crypto` HMAC-SHA256 / AES-256-GCM / SHA-256 / `timingSafeEqual`, strict tenant isolation, idempotency deduplication, optimistic locking (`409`), immutable usage ledgers, cascading deletes, and `[SES-2]` deterministic fallback.
3. **Fail-Closed Auth & Dedicated Routes (Layer 3):** Centralized `core/auth/authGuard.js` (SHA-256 DB API keys + validated env HMAC-SHA256 Bearer/session cookies, zero spoofable headers, `Cache-Control: no-store`), 1 dedicated validated REST route per feature + exact roadmap slug alias.
4. **Mounted Interactive UI & Regression Evidence (Layer 4):** Interactive Vue 3 CRUD controls wired via authenticated `fetch()` + 100% passing positive/negative tests validated by `scripts/ci/verify-pr-evidence.mjs`.

Never use `Closes #1`, `Closes #19`, or `Closes #20` — always use `Part of #<tracker> (<FEATURE_IDs>)`.
