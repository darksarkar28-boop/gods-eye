# Engineering controls

The active jobs are defined in [.github/workflows/ci.yml](../../.github/workflows/ci.yml). They check the two supported Node versions, the Street Level browser scenarios and onboarding on Windows. Local evidence commands are listed in [verification.md](verification.md). Inspect the actual run for the exact commit under review.

The proposed policy in `ci/main-rules.json` and installer in `ci/protect-main.sh` do not establish live branch protection. Do not apply rules referencing jobs that are absent. Review job names, permissions, event coverage and the repository's existing rules before separately authorizing any change. The existing browser job also runs the authenticated control journey. Checkout, Node setup and artifact upload are pinned to Node 24 actions. CODEOWNERS describes review ownership. Approval enforcement depends on the host configuration.

Production routes require verified identity, least privilege, persistent tenant-scoped access, bounded input, immutable evidence and executable failure tests. See [control-plane.md](control-plane.md) for the shared boundary. Independent domain routes need their own registration and acceptance evidence.
