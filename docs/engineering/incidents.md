# Control incidents

- **401 or 403.** Check expiry, revocation, the session origin, principal role and operation scopes. Never log raw headers, keys or cookies. Rotate exposed keys using the operator CLI. A missing secret prevents route startup.
- **409.** Refresh before retrying an edit. A reused key with a different body is a separate conflict. Keep the original request ID only for an exact retry.
- **429.** Honor Retry-After. Inspect request rates by workspace, then find clients stuck in retry loops. Never disable the tenant limit.
- **500 or 503.** Stop automated writes. Verify file ownership, free space, WAL locks and required settings. Take a consistent backup, check SQLite integrity on a copy, verify migrations and compare the audit chain and usage counts. A failed mutation must leave no partial charge or record.
- **Lost database or failed rollout.** Follow the restore drill in [control-plane.md](control-plane.md) and reconcile acknowledged operations before reopening traffic. Never fabricate records or report a successful mutation on an unavailable store.
- **Feature provider outage.** The control catalog supplies operational records. Domain owners must independently measure their degraded behavior, publish the source timestamp and report unavailable data. A circuit breaker helper alone gives no latency guarantee.
