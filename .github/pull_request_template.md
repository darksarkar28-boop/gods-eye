## What this changes

<!-- One or two sentences: what changed and why. Link the issue if there is one. -->

**Roadmap task, linked issue and dependencies**

<!-- Link the task in #1. List related PRs, overlap and merge order. Keep #1 open. -->

## Acceptance evidence

| Requirement | Implementation path | Test or reproduction | Expected and observed result | Remaining work |
|---|---|---|---|---|
| | | | | |

## How I verified it

<!-- See CONTRIBUTING.md and #1. Keep the first failure and final rerun. Mark missing evidence Not Verified with an owner and next step. Keep incomplete work in draft. -->

- Base and head SHAs, OS, Node, browser, device and data mode
- Exact commands and counts for passed, failed and skipped checks
- Regression reproduced on base, fix, remaining risk and rollback
- [ ] Clean install, doctor, formatting, boundaries, token, library, changelog and production audit checks
- [ ] `npm run check:pr -- origin/main`, `npm test` and `npm run build`
- [ ] `npm run qa:tracking-ci` and `npm run qa:roadmap`
- [ ] Applicable focused, live-provider, hardware and performance checks with measurements
- [ ] Relevant invalid, empty, loading, offline, failure, retry, access denial, privacy and concurrency cases
- [ ] Relevant persistence, share links, cleanup, mobile, keyboard, translations and existing workflows
- [ ] Evidence for visual changes, including screenshots or a short recording

<!-- Explain any inapplicable lines. Reviewers verify each requirement. Maintainers recheck the combined revision before merging. -->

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
