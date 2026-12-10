#!/usr/bin/env bash
# ci-title: audit npm dependency graph for unpatched moderate/high/critical advisories
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

AUDIT_JSON="$CI_STATE_DIR/npm-audit.json"
npm audit --json >"$AUDIT_JSON" || true

SUMMARY="$(node "$CI_REPO_ROOT/tools/ci/audit-judge.mjs" "$AUDIT_JSON" --fail-at moderate --summary)"
node "$CI_REPO_ROOT/tools/ci/audit-judge.mjs" "$AUDIT_JSON" --fail-at moderate

ci_summary "$SUMMARY"
