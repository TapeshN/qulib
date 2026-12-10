#!/usr/bin/env bash
# ci-title: verify git checkout, Node runtime floor, and runner self-test
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

TOP="$(git rev-parse --show-toplevel)"
if [ "$TOP" != "$CI_REPO_ROOT" ]; then
  ci_summary "git top-level mismatch ($TOP != $CI_REPO_ROOT)"
  exit 1
fi

NODE_MAJOR="$(node -p 'Number(process.versions.node.split(".")[0])')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  ci_summary "Node >=20 required, found $(node -v)"
  exit 1
fi

ci_require_file "tools/ci/tests/ci-evidence.test.mjs"
node --test "$CI_REPO_ROOT/tools/ci/tests/ci-evidence.test.mjs"

ci_summary "node $(node -v), npm $(npm -v), runner self-test PASS"
