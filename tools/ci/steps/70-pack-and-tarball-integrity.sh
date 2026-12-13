#!/usr/bin/env bash
# ci-title: pack @qulib/core and @qulib/mcp tarballs, audit file manifests & SHA-256, and run an isolated CLI install smoke
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

PACK_DIR="$(mktemp -d)"
SMOKE_DIR="$(mktemp -d)"
LOG_DIR="$(mktemp -d)"
cleanup_tmp() {
  rm -rf "$PACK_DIR" "$SMOKE_DIR" "$LOG_DIR"
}
trap cleanup_tmp EXIT

# How many trailing lines of a failed command's output to print.
FAIL_TAIL_LINES=40
LAST_LOG=""

# run_logged <label> <working dir> <command...>
#
# Runs one command with stdout and stderr captured to a file (the path is left in LAST_LOG).
# A passing command stays quiet. A failing one is never swallowed: the step prints which
# command failed, its exit code and the tail of its output, records the same as the step
# summary (so the evidence receipt carries the reason, not a bare "exit 1"), and stops.
run_logged() {
  local label="$1" dir="$2"
  shift 2
  LAST_LOG="$LOG_DIR/$(printf '%s' "$label" | tr -c 'A-Za-z0-9._-' '_').log"
  local rc=0
  (cd "$dir" && "$@") >"$LAST_LOG" 2>&1 || rc=$?
  if [ "$rc" -eq 0 ]; then
    return 0
  fi

  local hint=""
  if grep -qE 'ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH' "$LAST_LOG"; then
    hint="the runner could not reach the npm registry, which the isolated install needs"
  elif grep -qE 'ETARGET|notarget' "$LAST_LOG"; then
    hint="npm found no published version satisfying a dependency range of the tarball"
  fi

  {
    printf 'FAILED: %s (exit %s)\n' "$label" "$rc"
    printf '  command: %.300s\n' "$*"
    [ -z "$hint" ] || printf '  likely cause: %s\n' "$hint"
    printf -- '--- last %s lines of its output ---\n' "$FAIL_TAIL_LINES"
    tail -n "$FAIL_TAIL_LINES" "$LAST_LOG" || true
    printf -- '--- end of output ---\n'
  } >&2

  ci_summary "FAILED at: $label (exit $rc)${hint:+ — $hint}"
  exit 1
}

# Exactly one tarball with the given name prefix must exist in PACK_DIR.
packed_tarball() {
  local prefix="$1" found=()
  shopt -s nullglob
  found=("$PACK_DIR"/"$prefix"*.tgz)
  shopt -u nullglob
  if [ "${#found[@]}" -ne 1 ]; then
    echo "FAILED: expected exactly one $prefix*.tgz in the pack directory, found ${#found[@]}" >&2
    ci_summary "FAILED at: locating the packed $prefix tarball (found ${#found[@]})"
    exit 1
  fi
  printf '%s' "${found[0]}"
}

# Both packages build themselves on pack (their `prepack` script), so this step does not
# depend on an earlier step having left a dist/ behind.
run_logged "npm pack @qulib/core" "$CI_REPO_ROOT" npm pack -w @qulib/core --pack-destination "$PACK_DIR"
run_logged "npm pack @qulib/mcp" "$CI_REPO_ROOT" npm pack -w @qulib/mcp --pack-destination "$PACK_DIR"
CORE_TGZ="$(packed_tarball qulib-core-)"
MCP_TGZ="$(packed_tarball qulib-mcp-)"

VERIFY_TARBALLS_JS='
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

function verifyTarball(label, tgzPath) {
  const buf = fs.readFileSync(tgzPath);
  const sha = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
  const entries = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" }).split("\n").filter(Boolean);
  const forbidden = entries.filter((e) =>
    /(?:^|\/)\.env($|\.)|__tests__|\.test\.(js|ts|d\.ts)$|\.spec\.(js|ts)$/.test(e)
  );
  if (forbidden.length > 0) {
    console.error(`${label} tarball leaked forbidden test or .env file(s):`, forbidden);
    process.exit(1);
  }
  if (!entries.some((e) => e === "package/package.json") || !entries.some((e) => e.startsWith("package/dist/"))) {
    console.error(`${label} missing package.json or dist/ artifacts`);
    process.exit(1);
  }
  return `${label}:sha256:${sha}(${entries.length} files)`;
}

const coreInfo = verifyTarball("core", process.argv[1]);
const mcpInfo = verifyTarball("mcp", process.argv[2]);
console.log(`${coreInfo}, ${mcpInfo}`);
'
run_logged "tarball file manifest and SHA-256 check" "$CI_REPO_ROOT" node -e "$VERIFY_TARBALLS_JS" "$CORE_TGZ" "$MCP_TGZ"
SUMMARY="$(tail -n 1 "$LAST_LOG")"

# Isolated smoke: install the packed @qulib/core tarball into an empty project, the way a
# user would, and run the installed CLI.
#
# The install resolves the tarball's dependency ranges against the npm registry, so it needs
# registry access. It deliberately does NOT pass --prefer-offline: that flag makes npm trust
# whatever registry metadata is already in its cache without checking its age, and a
# long-lived cache (a CI runner's shared cache volume) that predates a dependency's newer
# release then fails the install with ETARGET even though the version exists.
printf '{"name":"qulib-install-smoke","version":"0.0.0","private":true}\n' >"$SMOKE_DIR/package.json"
run_logged "npm install of the packed @qulib/core tarball into an empty project" "$SMOKE_DIR" \
  npm install --no-audit --no-fund --ignore-scripts "$CORE_TGZ"
run_logged "qulib --version (installed CLI)" "$SMOKE_DIR" ./node_modules/.bin/qulib --version
run_logged "qulib confidence --help (installed CLI)" "$SMOKE_DIR" ./node_modules/.bin/qulib confidence --help
run_logged "qulib blast-radius --help (installed CLI)" "$SMOKE_DIR" ./node_modules/.bin/qulib blast-radius --help

ci_summary "tarballs verified ($SUMMARY) + isolated qulib CLI install smoke PASS"
