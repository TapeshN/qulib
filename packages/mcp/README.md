# @qulib/mcp

**AI-callable release confidence over Model Context Protocol (`io.github.TapeshN/qulib`).**

[![npm @qulib/mcp](https://img.shields.io/npm/v/@qulib/mcp?label=%40qulib%2Fmcp)](https://www.npmjs.com/package/@qulib/mcp)
[![npm @qulib/core](https://img.shields.io/npm/v/@qulib/core?label=%40qulib%2Fcore)](https://www.npmjs.com/package/@qulib/core)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/TapeshN/qulib/blob/main/LICENSE)
[![CI](https://github.com/TapeshN/qulib/actions/workflows/ci.yml/badge.svg)](https://github.com/TapeshN/qulib/actions/workflows/ci.yml)

`@qulib/mcp` exposes Qulib's release-confidence engine (CLI entry `qulib-mcp`) so Claude Code, Claude Desktop, Cursor, and other MCP hosts can evaluate deployed web apps, map PR blast radius, audit rendered layout geometry and WCAG accessibility, validate specs, and scaffold Playwright/Cypress tests — all behind fail-closed host security boundaries.

---

## Quick install

### Claude Code

```bash
claude mcp add qulib --scope user npx -y @qulib/mcp
```

### Claude Desktop / Cursor / Windsurf

Add Qulib under `mcpServers` in your client config (`claude_desktop_config.json` or editor MCP settings):

```json
{
  "mcpServers": {
    "qulib": {
      "command": "npx",
      "args": ["-y", "@qulib/mcp"],
      "env": {
        "ANTHROPIC_API_KEY": "sk-ant-..."
      }
    }
  }
}
```

- **No API key required:** Omit `ANTHROPIC_API_KEY` to run all deterministic crawls, layout geometry audits, axe-core checks, PR blast-radius mapping, and template test scaffolding — or set `"QULIB_NO_EGRESS": "1"` and pass `llmProvider: "ollama"` for 100% local loopback inference.
- **One-time browser setup:** Qulib uses Playwright Chromium under the hood. Run once on the MCP host:

```bash
npx playwright install chromium
```

Restart your MCP host after updating config or environment variables.

---

## Example usage

Ask your agent:

> "Use Qulib to evaluate `https://staging.example.com` against my repo at `/path/to/repo` (`origin/main`) and tell me if it's ready to ship."

The agent calls `qulib_score_confidence({ url: "https://staging.example.com", repoPath: "/path/to/repo", diffRef: "origin/main" })` and receives a fused verdict:

```json
{
  "releaseConfidence": {
    "verdict": "caution",
    "confidenceScore": 64,
    "level": 3,
    "label": "Moderate confidence — proceed with known risks",
    "topRisks": [
      "2 PR-affected routes have no matching E2E test coverage",
      "1 clipped button at 390×844 mobile viewport"
    ],
    "recommendedNextChecks": [
      "Add Playwright coverage for /checkout",
      "Fix horizontal overflow on /pricing"
    ],
    "honestyNotes": [
      "API coverage: applicable (12 endpoints discovered, 9 covered)"
    ]
  }
}
```

---

## MCP tool catalog (13 canonical tools)

| Tool | Purpose |
|---|---|
| **`qulib_score_confidence`** | **Flagship.** Fuses `qulib_analyze_app`, `qulib_score_automation`, `qulib_score_api`, and optional `diffRef` blast radius into one `ship` / `caution` / `hold` / `block` verdict (`0–100`, `L1`–`L5`, honesty notes). |
| **`qulib_analyze_app`** | Live-app QA scan: dual-viewport layout geometry (`1440×900` + `390×844`), bounded mutation-safe stateful UI explorer, axe-core WCAG 2 A/AA, broken links, silent `5xx` capture, and prioritized gaps. |
| **`qulib_map_blast_radius`** | Static reverse-import `git diff` mapper: maps changed files in `repoPath` to affected UI routes, affected APIs, and untested changed routes. |
| **`qulib_score_automation`** | Scores a local repository's test-automation maturity (`0–100`, `L1`–`L5`) across 6–7 applicable dimensions. |
| **`qulib_score_api`** | Discovers API endpoints (OpenAPI, Next.js, Express, Fastify, NestJS, optional tRPC) and scores test coverage. |
| **`qulib_scaffold_tests`** | Generates ready-to-run `playwright` or `cypress-e2e` suites from live crawls, 7 built-in recipes, or pre-recorded Chrome DevTools Recorder `journeys`. |
| **`qulib_validate_spec`** | Grades observed app behavior against supplied PRD/requirements (`conforms` / `partial` / `violates` / `insufficient-evidence`). |
| **`qulib_diff`** | Structured diff between two saved `report.json` files — added/resolved gaps, severity changes, semantic vs. selector drift, and confidence delta. |
| **`qulib_score_provenance`** | Grades evidence provenance with HMAC-SHA256 cryptographic receipt verification (`requireReceipts: true`) and Witnessed-State Ratio (`WSR`). |
| **`qulib_detect_prompt_leakage`** | Scans a captured route payload (`path`, `bodySnippet`, `headers`) for accidentally exposed AI system prompts or internal instructions. |
| **`qulib_score_decisions`** | Scores pivotal agent decision forks from a JSONL log (`forksPath`, confined to allowed roots) — deterministic by default with optional LLM refinement. |
| **`qulib_explore_auth`** | Enumerates all sign-in paths (OAuth, SSO, forms, magic link) with sanitized labels and `suggestedAgentBehavior`. |
| **`qulib_detect_auth`** | Fast single-pass auth pattern detection with a recommended auth setup. |
| **`qulib_score_bug_report`** *(opt-in)* | Enabled only when `QULIB_ENABLE_EVAL_TOOLS=1`: grades a learner bug report against a planted-bug target (`matched`, 4-part rubric, feedback). |

*Legacy aliases `analyze_app`, `explore_auth`, and `detect_auth` remain available for backwards compatibility through `v1.0`.*

---

## Tool behavior notes

### `qulib_analyze_app` response modes

| Mode | When to use | Payload shape |
|---|---|---|
| **Default** *(compact)* | Routine agent turns, small context windows | `summary`, `topGaps`, `costIntelligenceSummary`, `nextDeterministicChecks`, `repoInventorySummary` |
| **`includeFullReport: true`** | Deep dives, full scenario export | Complete `gapAnalysis` and `repoInventory` (all sensitive fields scrubbed) |
| **`agentSummary: true`** | CI orchestrators & automated gates | Compact versioned `{ schemaVersion: 1, gate, coverageStatus, topRisks, honestyNotes }` |

### `qulib_scaffold_tests` recipes & Recorder journeys

- Supports both **`playwright`** and **`cypress-e2e`** frameworks.
- Pass `recipes` (e.g. `["auth", "a11y", "nav", "forms", "rbac", "api-health"]`) to append deterministic test patterns.
- Pass `journeys` to scaffold directly from **Chrome DevTools Recorder** JSON exports or `NeutralScenario` objects without crawling. Unmappable steps surface in `journeyWarnings`, zero-step flows are excluded into `rejectedJourneys`, sensitive inputs are replaced with `{{REDACTED_CREDENTIAL}}`, and generated specs pass a TypeScript AST injection gate.

---

## Authenticated scanning (zero raw passwords in MCP)

Primary passwords are **never** accepted in MCP tool schemas or model arguments.

### Option 1 — Playwright `storage-state` (OAuth, SSO, MFA, magic links)

Capture a session locally via [`@qulib/core`](https://www.npmjs.com/package/@qulib/core) into the MCP session directory (`~/.qulib/sessions` or `QULIB_MCP_STORAGE_STATE_DIR`):

```bash
npx @qulib/core auth init \
  --base-url https://staging.example.com \
  --out ~/.qulib/sessions/staging-session.json
```

Then pass the relative filename handle to `qulib_analyze_app`:

```json
{
  "url": "https://staging.example.com",
  "auth": {
    "type": "storage-state",
    "path": "staging-session.json"
  }
}
```

Path traversal, symlinks, non-`0600` files, and mixed-origin session bundles outside approved origins are rejected fail-closed.

### Option 2 — Opaque local `credentialsHandle` (automated form login)

Store credentials once on the MCP host in an owner-only (`chmod 600`) JSON file under `~/.qulib/credentials/` (or `QULIB_MCP_CREDENTIALS_DIR`) with an **immutable `allowedOrigins` binding**:

```bash
mkdir -p -m 700 ~/.qulib/credentials
cat <<'EOF' > ~/.qulib/credentials/staging-app.json
{
  "username": "qa@staging.example.com",
  "password": "<secret>",
  "allowedOrigins": ["https://staging.example.com"]
}
EOF
chmod 600 ~/.qulib/credentials/staging-app.json
```

Enable form login on the MCP host with `QULIB_MCP_ALLOW_FORM_LOGIN=1` (and optionally `QULIB_MCP_ALLOWED_AUTH_ORIGINS=https://sso.example.com` for separate IdP redirects), then ask your agent to use `credentialsHandle: "staging-app"`. The server resolves the handle strictly on the host, enforces `POST`-only login forms, enters origin-only egress lockdown before credential entry, and never exposes passwords to the LLM.

---

## Security & host governance

`@qulib/mcp` runs fail-closed by default: private/loopback/RFC1918 and cloud-metadata SSRF targets are blocked, browser traffic is DNS-pinned in `readOnlyMode: true`, Service Workers and WebSockets are blocked, and local `stdio` runs unlock all OSS tools out of the box (hosted tier checks activate only when `QULIB_HOSTED_MODE=1` or `TAP_TIER` is set).

| Environment variable | Default | Purpose |
|---|---|---|
| `QULIB_NO_EGRESS` | unset | Set to `1` to enforce a monotonic local-only floor (blocks cloud LLM calls; pair with loopback Ollama). |
| `QULIB_MCP_ALLOW_PRIVATE_TARGETS` | unset (`false`) | Set to `1` to permit scanning loopback/RFC1918 targets (cloud metadata remains unconditionally blocked). |
| `QULIB_ALLOWED_TARGET_ORIGINS` | unset | Comma-separated origin allowlist restricting which HTTP(S) targets the browser may contact. |
| `QULIB_MCP_ALLOW_MUTATIONS` | unset (`false`) | Set to `1` to allow callers to pass `readOnlyMode: false`. |
| `QULIB_MCP_ALLOW_FORM_LOGIN` | unset (`false`) | Set to `1` to allow host-local `credentialsHandle` form-login flows. |
| `QULIB_MCP_ALLOWED_AUTH_ORIGINS` | unset | Host-owned origin allowlist for cross-origin IdP login / storage-state sessions. |
| `QULIB_MCP_ALLOWED_ROOTS` | unset | Colon/comma-separated canonical filesystem roots confining repo scans, `qulib_diff`, and `qulib_score_decisions`. Also the only way to keep a correction ledger outside `~/.qulib/learning/`: when unset, `qulib_record_correction` and `qulib_compile_turn_prompt` accept ledger paths in that directory only. |
| `QULIB_MCP_ALLOWED_ANTHROPIC_MODELS` | Haiku / Sonnet defaults | Host-owned comma-separated allowlist of permitted Anthropic model IDs. |
| `QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL` | `4096` | Monotonic ceiling on per-call LLM output tokens. |
| `QULIB_JUDGE_MAX_CALLS_PER_MIN` | `20` | Cost-weighted sliding-window rate limit for LLM-capable MCP tools. |
| `QULIB_ENABLE_EVAL_TOOLS` | unset | Set to `1` to register optional `qulib_score_bug_report` eval tool. |
| `QULIB_DEBUG` | unset | Set to `1` for verbose redacted stderr diagnostics. |

Full security architecture: [SECURITY.md](https://github.com/TapeshN/qulib/blob/main/SECURITY.md).

---

## Links & license

- **Repository & docs:** [github.com/TapeshN/qulib](https://github.com/TapeshN/qulib)
- **Core engine & CLI:** [`@qulib/core`](https://www.npmjs.com/package/@qulib/core)
- **Changelog:** [CHANGELOG.md](https://github.com/TapeshN/qulib/blob/main/CHANGELOG.md)
- **Security policy:** [SECURITY.md](https://github.com/TapeshN/qulib/blob/main/SECURITY.md)
- **License:** MIT
