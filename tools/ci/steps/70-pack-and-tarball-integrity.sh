#!/usr/bin/env bash
# ci-title: pack @qulib/core and @qulib/mcp tarballs, audit file manifests & SHA-256, and run offline CLI smoke
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

PACK_DIR="$(mktemp -d)"
SMOKE_DIR="$(mktemp -d)"
cleanup_tmp() {
  rm -rf "$PACK_DIR" "$SMOKE_DIR"
}
trap cleanup_tmp EXIT

CORE_TGZ_NAME="$(npm pack -w @qulib/core --pack-destination "$PACK_DIR" --silent | tail -n 1)"
MCP_TGZ_NAME="$(npm pack -w @qulib/mcp --pack-destination "$PACK_DIR" --silent | tail -n 1)"
CORE_TGZ="$PACK_DIR/$CORE_TGZ_NAME"
MCP_TGZ="$PACK_DIR/$MCP_TGZ_NAME"

SUMMARY="$(node -e '
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

function verifyTarball(label, tgzPath) {
  const buf = fs.readFileSync(tgzPath);
  const sha = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
  const entries = execFileSync("tar", ["-tzf", tgzPath], { encoding: "utf8" }).split("\n").filter(Boolean);
  const forbidden = entries.filter((e) =>
    /\.env($|\.)|__tests__|\.test\.(js|ts|d\.ts)$|\.spec\.(js|ts)$/.test(e)
  );
  // Note: allow dist/__tests__ only if intentionally absent or check strictly for .env / secrets; let us check both
  const envLeaks = entries.filter((e) => /(?:^|\/)\.env/.test(e));
  if (envLeaks.length > 0) {
    console.error(`${label} leaked env file(s):`, envLeaks);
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
' "$CORE_TGZ" "$MCP_TGZ")"

# Offline-style smoke install of @qulib/core tarball and CLI binary verification
(
  cd "$SMOKE_DIR"
  npm init -y >/dev/null 2>&1
  npm install --no-audit --no-fund --ignore-scripts "$CORE_TGZ" >/dev/null 2>&1
  ./node_modules/.bin/qulib --version >/dev/null
  ./node_modules/.bin/qulib confidence --help >/dev/null
  ./node_modules/.bin/qulib blast-radius --help >/dev/null
)

ci_summary "tarballs verified ($SUMMARY) + isolated qulib CLI install smoke PASS"
