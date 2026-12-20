# Engineering Controls & Governance (`gods-eye`)

## Enforced Repository Controls
- **Two-Job Hardened CI Gate (`.github/workflows/gods-eye-verification-gate.yml`):**
  - Pinned commit-SHA GitHub Actions with `step-security/harden-runner`.
  - Least-privilege `contents: read` permissions on `pull_request`.
  - Zero `continue-on-error: true` steps.
  - Mandatory `verify-pr-evidence.mjs` diff + JSON test report validation.
- **Branch Protection (`ci/main-rules.json`, `ci/protect-main.sh`):**
  - Requires pull requests with passing `Policy & Diff Evidence Gate` and `Format, Boundaries, Build & Regression Gate` checks before merging into `main`.
  - Blocks force pushes and branch deletions on `main`.
- **Code Ownership (`.github/CODEOWNERS`):**
  - `@darksarkar28-boop` owns all repository paths, including `core/auth/`, `scripts/ci/`, `.github/workflows/`, `docs/engineering/`, and `ci/`.
