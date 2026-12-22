# Verification standards

Run the following from the checkout root on a supported Node version. Keep an up-to-date local main ref. Run against the proposed changes, then against the committed range. This repository uses formatting, architecture and type-related tests rather than a separate lint command.

```bash
npm ci
npm run doctor -- --json
npm run format:check
npm run check:boundaries
npm run layer-token:check -- --base-ref origin/main
npm run library:check -- --base-ref origin/main
npm run i18n
npm audit --omit=dev
node scripts/ci/run-tests-json.mjs --out /tmp/gods-eye-evidence.json \
  server/auth/authGuard.test.mjs server/ci/verifyPrEvidence.test.mjs \
  src/tooling/viteBuild.test.mjs src/tooling/applicationHtml.test.mjs \
  src/ui/kit/viewControls.test.mjs src/i18n/catalog.test.mjs \
  server/prod/*.test.mjs server/standalone/browserChunks.test.mjs \
  src/render/cesium/drawIconMoves.test.mjs src/render/unboundCamera.test.mjs
node scripts/ci/verify-pr-evidence.mjs --test-report /tmp/gods-eye-evidence.json --staged
node scripts/ci/verify-pr-evidence.mjs --diff main..HEAD
npm test
npm run build
node scripts/qa-control-plane.mjs
```

A focused report with missing, skipped or failing tests is rejected. Record all warnings, failures and conditional skips from the full run separately. The release target is zero errors, warnings and skips. Never remove an assertion or loosen a threshold to make a gate pass. Verify each feature through its own database, domain behavior, identity-checked HTTP contract and mounted UI. Include unauthorized requests, storage failure, retry, concurrent update and browser tests. An isolated control record or green smoke test alone cannot certify a domain feature.

For each PR verify the actual Actions run on the proposed head, including any OS or browser jobs. A successful local evidence command alone cannot establish the remote workflow state. See [controls.md](controls.md) and [control-plane.md](control-plane.md).
