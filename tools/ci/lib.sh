#!/usr/bin/env bash
# Shared shell primitives for tools/ci/local.sh and tools/ci/steps/NN-*.sh.

CI_RUNNER_VERSION="1.0.0"

ci_is_hosted() {
  [ "${GITHUB_ACTIONS:-}" = "true" ]
}

ci_runner_kind() {
  if [ "${GITHUB_ACTIONS:-}" = "true" ]; then
    if [ "${RUNNER_ENVIRONMENT:-}" = "self-hosted" ]; then
      echo "actions-self-hosted"
    else
      echo "actions-hosted"
    fi
  elif [ -f "/.dockerenv" ]; then
    echo "container"
  else
    echo "local-workstation"
  fi
}

ci_meta() {
  local key="$1"
  local val="${2:-}"
  printf '%s\t%s\n' "$key" "$val" >>"$CI_STATE_DIR/meta.tsv"
}

ci_summary() {
  local msg="$1"
  printf '%s' "$msg" >"$CI_STATE_DIR/summary.${CI_STEP:-unknown}"
}

ci_require_file() {
  local rel="$1"
  if [ ! -f "$CI_REPO_ROOT/$rel" ]; then
    echo "NOT PRESENT: missing required file $rel (exit 78 — never a silent pass)" >&2
    ci_summary "NOT PRESENT: missing $rel"
    exit 78
  fi
}
