#!/usr/bin/env bash
#
# Local-first 1:1 CI gate for Qulib (@qulib/core + @qulib/mcp).
#
# Runs every step in tools/ci/steps/NN-*.sh even when an earlier step fails
# (one failure never hides a later failure) and writes a HEAD-pinned JSON +
# Markdown evidence receipt.
#
# Usage:
#   bash tools/ci/local.sh                    # full gate (all steps)
#   bash tools/ci/local.sh --only 10-build-typecheck,40-npm-audit
#   bash tools/ci/local.sh --list
set -uo pipefail

CI_REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export CI_REPO_ROOT
# shellcheck source=tools/ci/lib.sh
. "$CI_REPO_ROOT/tools/ci/lib.sh"
cd "$CI_REPO_ROOT" || exit 2

PROFILE="full"
BASE_REF="${CI_LOCAL_BASE:-origin/main}"
ONLY=""
LIST=0

while [ $# -gt 0 ]; do
  case "$1" in
    --profile) PROFILE="${2:?--profile needs a value}"; shift 2 ;;
    --base) BASE_REF="${2:?--base needs a value}"; shift 2 ;;
    --only) ONLY="${2:?--only needs a value}"; shift 2 ;;
    --list) LIST=1; shift ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

case "$PROFILE" in
  full) ;;
  *) echo "unknown profile: $PROFILE (supported: full)" >&2; exit 2 ;;
esac

step_files() {
  local f name
  for f in "$CI_REPO_ROOT"/tools/ci/steps/[0-9][0-9]-*.sh; do
    [ -f "$f" ] || continue
    name="$(basename "$f" .sh)"
    if [ -n "$ONLY" ]; then
      case ",$ONLY," in
        *,"$name",*) printf '%s\n' "$f" ;;
      esac
      continue
    fi
    printf '%s\n' "$f"
  done
}

if [ "$LIST" = 1 ]; then
  for f in $(step_files); do
    printf '%-34s %s\n' "$(basename "$f" .sh)" "$(grep -m1 '^# ci-title:' "$f" | sed 's/^# ci-title: *//')"
  done
  exit 0
fi

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
if ci_is_hosted; then
  CI_RUN_DIR="${RUNNER_TEMP:-/tmp}/qulib-ci-${GITHUB_JOB:-job}-${GITHUB_RUN_ID:-0}-${GITHUB_RUN_ATTEMPT:-1}"
  MODE="hosted"
else
  CI_RUN_DIR="${CI_LOCAL_RUNS:-$CI_REPO_ROOT/.qulib-ci-runs}/qulib-$STAMP-$$"
  MODE="local"
fi

CI_STATE_DIR="$CI_RUN_DIR/state"
CI_LOGS="$CI_RUN_DIR/logs"
mkdir -p "$CI_STATE_DIR" "$CI_LOGS"
: >"$CI_STATE_DIR/meta.tsv"
: >"$CI_STATE_DIR/steps.tsv"

export CI_RUN_DIR CI_STATE_DIR CI_LOGS CI_MODE="$MODE" CI_PROFILE="$PROFILE" CI_BASE_REF="$BASE_REF"

HEAD_SHA="$(git rev-parse HEAD)"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
REMOTE_URL="$(git config --get remote.origin.url 2>/dev/null || true)"
REPO_SLUG="$(printf '%s' "$REMOTE_URL" | sed -E 's#^(https?://github\.com/|git@github\.com:|ssh://git@github\.com/)##; s#\.git$##')"
[ -n "$REPO_SLUG" ] || REPO_SLUG="TapeshN/qulib"
REPO_SHORT="$(basename "$REPO_SLUG")"
[ -n "$REPO_SHORT" ] || REPO_SHORT="qulib"

DIRTY="$(git status --porcelain --untracked-files=normal | sed 's/^...//' | head -20 | paste -sd, -)"

ci_meta repo "$REPO_SLUG"
ci_meta head "$HEAD_SHA"
ci_meta root "$CI_REPO_ROOT"
ci_meta branch "$BRANCH"
ci_meta clean_tree "$([ -z "$DIRTY" ] && echo true || echo false)"
ci_meta dirty_files "$DIRTY"
if [ -n "$ONLY" ]; then
  ci_meta profile "partial:$ONLY"
else
  ci_meta profile "$PROFILE"
fi
ci_meta mode "$MODE"
ci_meta base "$BASE_REF"
ci_meta host "$(hostname -s 2>/dev/null || echo unknown)"
ci_meta runner_kind "$(ci_runner_kind)"
ci_meta runner_os "$(uname -s)"
ci_meta runner_arch "$(uname -m)"
ci_meta node "$(node -v 2>/dev/null || echo unknown)"
ci_meta npm "$(npm -v 2>/dev/null || echo unknown)"
ci_meta started "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
ci_meta runner_version "$CI_RUNNER_VERSION"

printf 'tools/ci/local.sh %s: %s @ %s (%s) profile=%s mode=%s\n' \
  "$CI_RUNNER_VERSION" "$REPO_SLUG" "${HEAD_SHA:0:12}" "$BRANCH" "$PROFILE" "$MODE"
if [ -n "$DIRTY" ]; then
  printf 'WARN: working tree is DIRTY (%s); evidence will record clean_tree=false.\n' "$DIRTY"
fi

overall_fail=0
for f in $(step_files); do
  name="$(basename "$f" .sh)"
  log="$CI_LOGS/$name.log"
  rm -f "$CI_STATE_DIR/summary.$name"
  printf '\n=== %s ===\n' "$name"
  t0="$(date +%s)"
  CI_STEP="$name" bash "$f" 2>&1 | tee "$log"
  rc="${PIPESTATUS[0]}"
  secs=$(( $(date +%s) - t0 ))

  if [ "$rc" -eq 0 ]; then
    status="PASS"
  else
    status="FAIL"
    overall_fail=1
  fi

  summary=""
  if [ -f "$CI_STATE_DIR/summary.$name" ]; then
    summary="$(tr '\n\t' '  ' <"$CI_STATE_DIR/summary.$name")"
  else
    summary="exit $rc (${secs}s)"
  fi
  printf '%s\t%s\t%s\t%s\n' "$name" "$status" "$secs" "$summary" >>"$CI_STATE_DIR/steps.tsv"
  printf -- '--- %s: %s (%ss) — %s\n' "$name" "$status" "$secs" "$summary"
done

AFTER_DIRTY="$(git status --porcelain --untracked-files=normal | sed 's/^...//' | head -20 | paste -sd, -)"
ci_meta tree_clean_after "$([ -z "$AFTER_DIRTY" ] && echo true || echo false)"

OUT_ARGS=(--out-dir "$CI_RUN_DIR/evidence" --out-dir "$CI_REPO_ROOT/.ci-evidence/$REPO_SHORT")
if [ -n "${CI_EVIDENCE_DIR:-}" ]; then
  OUT_ARGS+=(--out-dir "$CI_EVIDENCE_DIR/$REPO_SHORT")
elif [ -n "${TAP_HQ_ROOT:-}" ] && [ -d "${TAP_HQ_ROOT}" ]; then
  OUT_ARGS+=(--out-dir "$TAP_HQ_ROOT/agents-inbox/ci-evidence/$REPO_SHORT")
fi

if ! node "$CI_REPO_ROOT/tools/ci/evidence.mjs" --state "$CI_STATE_DIR" --repo-root "$CI_REPO_ROOT" "${OUT_ARGS[@]}"; then
  overall_fail=1
fi

exit "$overall_fail"
