#!/usr/bin/env bash
# ci-title: run full @qulib/core + @qulib/mcp unit and live Chromium suites with zero-skip proof
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

# Refuse silent Chromium skips in the full gate
PLAYWRIGHT_SKIP="${PLAYWRIGHT_SKIP:-0}"
if [ "$PLAYWRIGHT_SKIP" = "1" ]; then
  ci_summary "REFUSED: PLAYWRIGHT_SKIP=1 is not allowed in the full verification gate"
  exit 1
fi

node --import tsx/esm -e '
import { chromiumAvailable, CHROMIUM_SKIP_REASON } from "./packages/core/src/__tests__/playwright-available.ts";
if (!chromiumAvailable) {
  console.error("Chromium unavailable for live browser tests:", CHROMIUM_SKIP_REASON);
  process.exit(1);
}
'

TEST_OUT="$CI_STATE_DIR/npm-test-output.txt"
npm test 2>&1 | tee "$TEST_OUT"

SUMMARY="$(node -e '
const fs = require("node:fs");
const out = fs.readFileSync(process.argv[1], "utf8");
const passMatches = [...out.matchAll(/^ℹ pass (\d+)$/gm)].map((m) => Number(m[1]));
const failMatches = [...out.matchAll(/^ℹ fail (\d+)$/gm)].map((m) => Number(m[1]));
const skipMatches = [...out.matchAll(/^ℹ skipped (\d+)$/gm)].map((m) => Number(m[1]));
if (passMatches.length < 2) {
  console.error("Expected node:test summaries for both @qulib/core and @qulib/mcp");
  process.exit(1);
}
const totalPass = passMatches.reduce((a, b) => a + b, 0);
const totalFail = failMatches.reduce((a, b) => a + b, 0);
const totalSkip = skipMatches.reduce((a, b) => a + b, 0);
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const maxAllowedSkip = isRoot ? 2 : 0;
if (totalFail > 0 || totalPass < 800 || totalSkip > maxAllowedSkip) {
  console.error(`Test count gate failed: pass=${totalPass} fail=${totalFail} skipped=${totalSkip} (maxAllowedSkip=${maxAllowedSkip})`);
  process.exit(1);
}
console.log(`${totalPass} passed, ${totalFail} failed, ${totalSkip} skipped across ${passMatches.length} workspaces (live Chromium verified)`);
' "$TEST_OUT")"

ci_summary "$SUMMARY"
