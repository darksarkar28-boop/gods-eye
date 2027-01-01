#!/usr/bin/env bash
set -euo pipefail

REPO="${1:-darksarkar28-boop/gods-eye}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

gh issue create \
  --repo "${REPO}" \
  --title "[GOVERNANCE] Standing Engineering Standards & 4-Layer Verification Gate" \
  --body-file "${SCRIPT_DIR}/standing-guide-issue.md"
