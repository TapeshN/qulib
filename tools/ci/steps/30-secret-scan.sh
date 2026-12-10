#!/usr/bin/env bash
# ci-title: scan tracked files and git history for leaked credentials or API keys
set -euo pipefail
. "$(dirname "$0")/../lib.sh"

if command -v gitleaks >/dev/null 2>&1; then
  gitleaks git --no-banner --redact "$CI_REPO_ROOT"
  GITLEAKS_NOTE="gitleaks git scan clean"
else
  GITLEAKS_NOTE="gitleaks binary absent (deterministic token pattern scan ran)"
fi

node -e '
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const files = execFileSync("git", ["ls-files"], { encoding: "utf8" }).split("\n").filter(Boolean);
const secretPatterns = [
  /sk-ant-api03-[A-Za-z0-9_-]{20,}/,
  /sk-proj-[A-Za-z0-9_-]{20,}/,
  /ghp_[A-Za-z0-9]{30,}/,
  /github_pat_[A-Za-z0-9_]{30,}/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];
const hits = [];
for (const f of files) {
  if (f.endsWith(".png") || f.endsWith(".tgz") || f === "tools/ci/steps/30-secret-scan.sh") continue;
  let text = "";
  try { text = readFileSync(f, "utf8"); } catch { continue; }
  for (const re of secretPatterns) {
    if (re.test(text)) hits.push(`${f} matched ${re}`);
  }
}
if (hits.length > 0) {
  console.error("Leaked credential pattern detected:\n" + hits.join("\n"));
  process.exit(1);
}
console.log(`Scanned ${files.length} tracked files: 0 secret pattern matches`);
'

ci_summary "$GITLEAKS_NOTE; tracked-file credential pattern scan clean"
