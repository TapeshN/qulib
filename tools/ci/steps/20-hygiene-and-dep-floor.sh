#!/usr/bin/env bash
# ci-title: enforce repository vocabulary hygiene and patched dependency security floors
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

ci_require_file "packages/core/src/__tests__/repo-vocabulary-hygiene.test.ts"
ci_require_file "packages/core/src/__tests__/dependency-security-floor.test.ts"
ci_require_file "packages/mcp/src/__tests__/dependency-security-floor.test.ts"
ci_require_file "packages/core/src/__tests__/security-hardening.test.ts"
ci_require_file "packages/core/src/__tests__/security-hardening-pass3.test.ts"
ci_require_file "packages/mcp/src/__tests__/security-hardening.test.ts"
ci_require_file "packages/mcp/src/__tests__/security-hardening-pass3.test.ts"
ci_require_file "tools/ci/tests/action-input-injection.test.mjs"

node --import tsx/esm --test \
  packages/core/src/__tests__/repo-vocabulary-hygiene.test.ts \
  packages/core/src/__tests__/dependency-security-floor.test.ts \
  packages/mcp/src/__tests__/dependency-security-floor.test.ts \
  packages/core/src/__tests__/security-hardening.test.ts \
  packages/core/src/__tests__/security-hardening-pass3.test.ts \
  packages/mcp/src/__tests__/security-hardening.test.ts \
  packages/mcp/src/__tests__/security-hardening-pass3.test.ts

# The composite qulib-analyze action must keep its inputs out of shell source.
node --test tools/ci/tests/action-input-injection.test.mjs

ci_summary "vocabulary hygiene + dep floors + 46/46 Daybreak security boundary controls PASS"
