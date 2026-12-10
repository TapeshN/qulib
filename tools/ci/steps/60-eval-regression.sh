#!/usr/bin/env bash
# ci-title: run all 7 golden eval suites against baseline ledger without dirtying git tree
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

ci_require_file "packages/core/evals/ledger.jsonl"

TEMP_LEDGER="$CI_STATE_DIR/eval-ledger.jsonl"
cp "$CI_REPO_ROOT/packages/core/evals/ledger.jsonl" "$TEMP_LEDGER"

QULIB_EVAL_LEDGER_PATH="$TEMP_LEDGER" npm run eval:check -w @qulib/core

ci_summary "7/7 golden eval suites CLEAN (exit 0); tracked ledger untouched"
