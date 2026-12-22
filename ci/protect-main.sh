#!/usr/bin/env bash
set -euo pipefail

REPO="${1:-darksarkar28-boop/gods-eye}"
BRANCH="${2:-main}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Applying branch protection rules to ${REPO}@${BRANCH}..."
gh api \
  --method PUT \
  -H "Accept: application/vnd.github+json" \
  "/repos/${REPO}/branches/${BRANCH}/protection" \
  --input "${SCRIPT_DIR}/main-rules.json"
echo "Branch protection applied successfully."
