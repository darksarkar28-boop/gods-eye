## What this changes

<!-- One or two sentences: what changed and why. For master trackers use: Part of #<tracker> (<FEATURE_IDs>) — never Closes/Fixes #<tracker>. -->

## How I verified it

- [ ] `npm run format:check`
- [ ] `npm run check:boundaries`
- [ ] `npm run build`
- [ ] `node scripts/ci/run-tests-json.mjs --out /tmp/test-report.json <suite-paths>`
- [ ] `node scripts/ci/verify-pr-evidence.mjs --test-report /tmp/test-report.json --diff origin/main..HEAD`
- [ ] `npm run test:track` (dev server running, when applicable)
- [ ] Feature gate for the area I touched: <!-- e.g. `node scripts/qa-radio.mjs`, or "none applies" -->

## Exact 100% Production Verification Evidence

- **Layer 1 (Persistence & Migrations):** Real SQLite (`node:sqlite`) SQL migration + live DB repository classes (zero in-memory Map/array adapters in production routes).
- **Layer 2 (Domain & Crypto):** Real `node:crypto` (HMAC-SHA256 / AES-256-GCM / SHA-256 / `timingSafeEqual`), per-tenant isolation, rate limiting, optimistic locking, and `[SES-2]` deterministic fallback.
- **Layer 3 (Auth & Routes):** Centralized fail-closed `core/auth/authGuard.js` (zero spoofable `x-tenant-id`/`x-actor-*` headers) + dedicated schema-validated REST & roadmap slug alias routes.
- **Layer 4 (UI & Regression Tests):** Mounted interactive Vue 3 UI controls + positive/negative tests with zero skipped tests (`node scripts/ci/run-tests-json.mjs`).

<!-- Screenshots are welcome for anything visual. -->

## New layer checklist

<!--
Fill this in if the PR adds a new data layer. Delete the whole section if it doesn't.
See "Adding a new layer" in CONTRIBUTING.md.
-->

**Screenshots**

<!-- At least one screenshot of the layer on the globe, plus its info card or panel if it has one. -->

**Recording**

<!--
Preferably 15 to 30 seconds: turn the layer on, move around, open a record.
Drag an .mp4 or .mov in here; GitHub accepts up to 10 MB on free accounts.
If it's bigger, link to it instead.
-->

**Proposed category**

<!--
Which layer-panel group should it sit in? The current groups are in PANEL_GROUPS
in src/ui/layerPanel.js: Movement, Cameras, Infrastructure, Events, Weather, Audio,
and Tools (its rows render in the separate TOOLS panel).
If none fits, propose a new group and say why.
-->

Category:

**Data source and licence**

- Source (provider and endpoint):
- Licence or terms (link):
- Attribution shown in the app:
- Needs a key? (none / optional / required):
- Fetched at runtime, or bundled in the repo:

<!-- Bundled data must be data we have the right to redistribute. -->

- [ ] Added a row to `DATA_SOURCES.md`
- [ ] Credit is registered in `src/data/dataCredits.js`
- [ ] Share-link token assigned with `npm run layer-token:next`, if the layer is shareable

## Docs

- [ ] A `changelog.d/<pr-number>-<slug>.md` fragment added and any `docs/CURRENT-STATE.md` statement this PR makes false corrected, or this PR doesn't change runtime behaviour
