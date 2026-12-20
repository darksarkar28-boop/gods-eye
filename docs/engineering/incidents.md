# Incident & Failure Mode Playbook (`gods-eye`)

## Fail-Closed Security & Availability Rules
1. **Authentication & Secret Failures:** If `GODS_EYE_AUTH_SECRET` is unset or shorter than 32 characters, token verification fails closed (`401`). Never substitute a hardcoded fallback secret.
2. **Spoofed Identity Headers:** Any request presenting `x-tenant-id`, `x-actor-id`, `x-actor-roles`, or `x-actor-permissions` without a verified credential is rejected with `401`; any mismatch against the verified credential is rejected with `403`.
3. **Degraded Pool Fallback (`[SES-2]`):** When downstream spatial/tile/graph pools degrade, services enter per-tenant deterministic circuit-breaker fallback (`<500ms` budget) and emit an explicit `degraded: true` status with audit checksums.
4. **Optimistic Concurrency & Idempotency:** Stale `expectedVersion` writes return `409 Conflict`; duplicate `Idempotency-Key` requests within the same tenant return the cached deterministic response without double-applying mutations or double-charging usage ledgers.
5. **Tracker Issue Safety:** Never commit `Closes #1`, `Closes #19`, or `Closes #20`. Always reference `Part of #<tracker> (<FEATURE_IDs>)`.
