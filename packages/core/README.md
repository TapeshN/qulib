# @qulib/core

**Release confidence for deployed web apps — answering one question: should we ship?**

[![npm @qulib/core](https://img.shields.io/npm/v/@qulib/core?label=%40qulib%2Fcore)](https://www.npmjs.com/package/@qulib/core)
[![npm @qulib/mcp](https://img.shields.io/npm/v/@qulib/mcp?label=%40qulib%2Fmcp)](https://www.npmjs.com/package/@qulib/mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://github.com/TapeshN/qulib/blob/main/LICENSE)
[![CI](https://github.com/TapeshN/qulib/actions/workflows/ci.yml/badge.svg)](https://github.com/TapeshN/qulib/actions/workflows/ci.yml)

`@qulib/core` is the TypeScript engine and `qulib` CLI that fuses live-app verification, repository automation maturity, API coverage, and PR blast-radius analysis into one honest ship verdict: **`ship` / `caution` / `hold` / `block`**.

It prefers **honest uncertainty** over fake confidence: when auth blocks a crawl, coverage is thin, or repository scanning is truncated, Qulib caps or blocks the verdict and says why.

---

## Key capabilities

- **Fused release confidence (`qulib confidence`):** Combines live-app quality, repo test-automation maturity (`L1`–`L5`), API endpoint coverage, and PR blast radius into a single `0–100` CI-gateable verdict.
- **Dual-viewport rendered layout & geometry auditing:** Evaluates every crawled `2xx`/`3xx` page at desktop (`1440×900`) and mobile (`390×844`) for `horizontal-overflow`, `sticky-overlap`, `broken-media`, `clipped-control`, `control-escapes-container`, and `undersized-touch-target` defects deterministically in Playwright Chromium — no vision API required.
- **Bounded, mutation-safe stateful UI explorer:** Exercises safe tabs, disclosures, `<details>`, and dialog triggers under a destructive-verb filter and `readOnlyMode` network firewall, surfacing hidden `5xx` XHR/fetch failures, WCAG violations inside revealed panels, and dead `no-op-control` elements.
- **PR `git diff` blast-radius mapper (`qulib blast-radius` / `--diff`):** Traces changed files through TypeScript/JavaScript reverse imports, `tsconfig.json` path aliases, monorepo `apps/*` roots, and nested `layout.tsx` subtrees into exact `affectedRoutes`, `untestedAffectedRoutes`, `affectedApis`, and `globalImpact` triggers.
- **Accessibility-tree semantic vs. selector-drift attribution:** Runs `axe-core` (WCAG 2 A/AA) and captures WAI-ARIA snapshots so `qulib baseline compare` and `qulib analyze-diff` distinguish `selector-drift` (with self-healing `suggestedSelectorPatch` hints) and `copy-drift` from true `structural-removal`.
- **100% local `--no-egress` inference:** Run entirely offline with deterministic checks or pair `--no-egress --llm-provider ollama` against loopback Ollama (no cloud API key required).
- **Playwright & Cypress test scaffolding + Chrome DevTools Recorder import:** Generates runnable suites from live crawls, 7 built-in recipes (`auth`, `a11y`, `nav`, `seed`, `forms`, `rbac`, `api-health`), or Recorder JSON exports with TypeScript AST injection guards and automatic credential redaction.
- **Spec-grounded validation (`qulib validate`):** Grades observed app behavior against a Markdown/text PRD with a fail-closed 3-state CI gate (`0` conforms, `1` violates/partial, `2` insufficient-evidence).
- **Cryptographic provenance receipts & Cost Intelligence:** Binds collector evidence with HMAC-SHA256 receipts (`issueEvidenceReceipt` / `verifyEvidenceReceipt`) and tracks per-call token usage and prompt reuse (`qulib cost doctor`).

---

## Install & quick start

```bash
npm install @qulib/core
npx playwright install chromium
```

### 1. Run a fused release-confidence check (CI-ready)

```bash
# Live URL + local repo + PR diff prioritization + CI merge gate:
npx @qulib/core confidence \
  --url https://staging.example.com \
  --repo . \
  --diff origin/main \
  --fail-on hold \
  --min-score 70
```

Sample output:

```json
{
  "verdict": "caution",
  "confidenceScore": 64,
  "level": 3,
  "label": "L3 — moderate confidence, known risks",
  "topRisks": [
    "2 PR-affected routes have no matching E2E test coverage",
    "1 clipped primary button detected at 390×844 mobile viewport"
  ],
  "recommendedNextChecks": [
    "Add Playwright coverage for /checkout and /billing",
    "Fix horizontal overflow on /pricing at 390×844"
  ],
  "honestyNotes": [
    "API coverage: applicable (12 endpoints discovered, 9 covered)"
  ]
}
```

### 2. Instant PR blast-radius map (static, <200ms, no browser)

```bash
npx @qulib/core blast-radius --repo . --diff origin/main --json
```

### 3. Full live-app gap analysis (cloud, deterministic, or strict local Ollama)

```bash
# Default deterministic + optional Anthropic scenario synthesis:
npx @qulib/core analyze --url https://staging.example.com

# Strict zero-egress mode with local loopback Ollama:
npx @qulib/core analyze \
  --url https://staging.example.com \
  --no-egress \
  --llm-provider ollama \
  --llm-model qwen3.5:9b \
  --ephemeral
```

### 4. Validate against a spec (fail-closed 3-state gate)

```bash
# Exit 0 ONLY on 'conforms'; exit 1 on 'violates'/'partial'; exit 2 on 'insufficient-evidence':
npx @qulib/core validate \
  --spec requirements.md \
  --report output/report.json \
  --enable-llm-judge \
  --fail-on-violation
```

### 5. Track regressions & semantic drift across releases

```bash
npx @qulib/core baseline save --url https://staging.example.com --from-report output/report.json --label release-rc1
npx @qulib/core baseline compare --url https://staging.example.com --json

# Or diff any two report.json files directly:
npx @qulib/core analyze-diff --from before-report.json --to after-report.json
```

### 6. Scaffold Playwright or Cypress specs with built-in recipes

```bash
npx @qulib/core scaffold \
  --url https://staging.example.com \
  --framework playwright \
  --recipes auth,a11y,nav,forms,rbac,api-health \
  --validate-specs
```

---

## CLI command reference

| Command | Purpose |
|---|---|
| `qulib confidence` *(alias: `release-confidence`)* | **Flagship.** Fused `ship` / `caution` / `hold` / `block` verdict with `--fail-on` and `--min-score` CI gates. |
| `qulib analyze` | Full live-app gap analysis (`output/report.json`, `output/report.md`, `--ephemeral`, `--agent-summary`). |
| `qulib blast-radius` | Static reverse-import `git diff` mapper to affected UI routes, API endpoints, and untested changed pages. |
| `qulib scaffold` | Generate runnable `playwright` or `cypress-e2e` suites from live crawls, recipes, or Recorder flows. |
| `qulib validate` | Grade observed behavior against a spec/PRD with fail-closed 3-state `--fail-on-violation` exit codes. |
| `qulib baseline save \| list \| compare` | Snapshot quality baselines and attribute regressions (`selector-drift`, `copy-drift`, `structural-removal`). |
| `qulib analyze-diff` | Structured diff between two `report.json` files (added/resolved gaps, severity shifts, confidence delta). |
| `qulib score-automation` *(alias: `automation-score`)* | Repo-only test-automation maturity scoring (`L1`–`L5`) across 6–7 applicable dimensions. |
| `qulib detect-auth` / `qulib explore-auth` | Discover OAuth, SSO, magic-link, and form-login paths before scanning authenticated surfaces. |
| `qulib auth init \| login \| providers` | Capture `0600` Playwright `storage-state` sessions and register custom SSO provider labels. |
| `qulib score-decisions` / `qulib score-bug-report` | Deterministic + optional LLM-judge scorers for agent decision forks and bug reports. |
| `qulib cost doctor` | Inspect LLM token usage, per-call caps, repeated prompt fingerprints, and deterministic conversion hints. |
| `qulib clean` | Remove generated `output/` and `.scan-state/` artifacts. |

---

## Authenticated scanning

Qulib supports three auth modes: **anonymous** (default), **storage-state** (recommended for OAuth/SSO/MFA), and **form-login**.

### OAuth, SSO, MFA, or magic links (`storage-state`)

Capture a session once in a real browser, then reuse the `chmod 600` file across scans:

```bash
qulib auth init --base-url https://app.example.com --out ~/.qulib/sessions/app-state.json

qulib analyze \
  --url https://app.example.com \
  --auth-storage-state ~/.qulib/sessions/app-state.json
```

If your app relies on external IdP cookies during the scan (for example, an enterprise SSO domain), explicitly allowlist those origins:

```bash
qulib analyze \
  --url https://app.example.com \
  --auth-storage-state ~/.qulib/sessions/app-state.json \
  --allowed-origins "https://sso.example.com"
```

### Automated form login (`--auth-credentials-file`)

Primary passwords are never accepted as CLI `argv` flags so secrets stay out of shell history and process listings. Store credentials in an owner-only (`chmod 600`) JSON file:

```bash
install -m 600 /dev/null ~/.qulib/app-creds.json
# Write: {"username":"qa@example.com","password":"<secret>"}

qulib analyze \
  --url https://app.example.com \
  --auth-form-login \
  --login-url https://app.example.com/login \
  --auth-credentials-file ~/.qulib/app-creds.json \
  --username-selector "input[name=email]" \
  --password-selector "input[name=password]" \
  --submit-selector "button[type=submit]"
```

For multi-path login screens, inspect paths with `qulib explore-auth --url https://app.example.com`, capture via `qulib auth login --base-url https://app.example.com --auth-path <id> --credentials-file ~/.qulib/app-creds.json --out ~/.qulib/sessions/app-state.json`, or register custom SSO labels locally (`~/.qulib/providers.json`) with `qulib auth providers add --id corp-sso --label "Corp SSO" --pattern "corp sso"`.

### Pre-crawl storage-state validation

Before crawling, Qulib validates the session file and fails closed with `status: "blocked"` (never fabricating confidence) using stable reason codes:

| Reason code | Meaning |
|---|---|
| `missing-file` | Path passed to `--auth-storage-state` does not exist. |
| `unreadable-file` | File permissions or ownership prevent reading. |
| `invalid-json` | File is not valid Playwright storage-state JSON. |
| `no-auth-cookies` | File contains zero cookies and zero `localStorage` entries. |
| `wrong-origin` | Session contains unapproved origins/domains or redirects off-origin. |
| `expired-or-unauthorized` | Loaded session lands back on a password form or receives `401`/`403`. |
| `unknown` | Validation could not complete for an unexpected reason. |

---

## Chrome DevTools Recorder journey interchange

Convert Chrome DevTools Recorder JSON exports (DevTools → Recorder → *Export as JSON*) directly into framework-neutral scenarios and compile them into Playwright or Cypress specs:

```ts
import { readFileSync } from 'node:fs';
import { importRecorderFlow, isRecorderFlow, scaffoldTests } from '@qulib/core';

const raw = JSON.parse(readFileSync('checkout-flow.json', 'utf8'));

if (isRecorderFlow(raw)) {
  const { scenario, warnings, rejected } = importRecorderFlow(raw);
  for (const w of warnings) console.warn(w);

  if (!rejected) {
    const result = await scaffoldTests('https://app.example.com', {
      framework: 'playwright', // or 'cypress-e2e'
      scenarios: [scenario],
    });
    console.log(result.generatedTests.map((t) => t.filename));
  }
}
```

**Built-in fidelity & safety guarantees:**
- **Resilient selector ranking (`pickResilientSelector`):** Prefers `aria/` and `text/` selectors over brittle positional `css`/`xpath` chains.
- **Framework-neutral key presses:** `keyDown` maps to `key-press`, rendering native `.press(key)` in Playwright and properly escaped `.type(...)` sequences (`escapeCypressType`) in Cypress, warning explicitly for keys Cypress cannot type.
- **No silent downgrades:** Unmappable steps (`hover`, `scroll`, `waitForExpression`, orphan `keyUp`, non-`>=` count operators, or ambiguous `change` targets on `<select>`/checkbox/radio) surface named warnings; zero-step flows set `rejected: true`.
- **Mandatory credential redaction & AST injection guard:** Sensitive inputs, tokens, and opaque auth passwords are replaced with `{{REDACTED_CREDENTIAL}}`, every generated comment is newline-sanitized (`CR`/`LF`/`U+2028`/`U+2029`), and test code is verified by a TypeScript AST boundary gate before emission.

---

## Programmatic API

```ts
import {
  analyzeApp,
  computeBlastRadius,
  computeReleaseConfidence,
  buildConfidenceInputFromQulib,
  validateSpecConformance,
  DEFAULT_HARNESS_CONFIG,
} from '@qulib/core';

// 1. Static PR blast-radius analysis
const blast = await computeBlastRadius('/path/to/repo', { diffRef: 'origin/main' });

// 2. Live-app analysis prioritizing PR-affected routes
const analysis = await analyzeApp({
  url: 'https://staging.example.com',
  writeArtifacts: false,
  config: {
    ...DEFAULT_HARNESS_CONFIG,
    priorityPaths: blast.affectedRoutes,
  },
});

// 3. Fused release-confidence verdict
const confidence = computeReleaseConfidence(
  buildConfidenceInputFromQulib({
    analyze: analysis,
    blastRadius: blast,
    subject: { kind: 'release', ref: 'staging-rc1', tenantId: 'default' },
  })
);

// 4. Optional spec conformance check
const spec = await validateSpecConformance({
  requirements: [{ id: 'req-1', text: 'Checkout page loads without console or 5xx errors' }],
  observed: { url: 'https://staging.example.com', summary: JSON.stringify(analysis.gapAnalysis) },
  enableLlmJudge: false,
});

console.log(confidence.verdict, confidence.confidenceScore, spec.verdict);
```

---

## Configuration & security by default

- **Safe implicit config discovery:** Running `qulib` in an unfamiliar checkout **never** executes `qulib.config.ts`/`.js`/`.mjs` implicitly. Place pure data in `qulib.config.json` (which rejects privileged overrides implicitly) or pass `--config <file>` explicitly to authorize an executable TypeScript/JavaScript config module.
- **Browser SSRF & DNS-rebinding firewall:** `networkPolicy` unconditionally blocks cloud metadata endpoints (IPv4/IPv6/DNS), pins non-private hostnames directly to DNS-validated IPs with a bounded semaphore proxy (`16` active / `256` queued / `32 MiB`), validates every `3xx` redirect hop, blocks Service Workers, blocks WebSockets in `readOnlyMode: true` (default), and neutralizes WebRTC non-proxied UDP leaks.
- **Zero-secret & strict-egress guarantees:** `QULIB_NO_EGRESS=1` is a monotonic process floor; credential URLs, cookies, PEM private keys, and provider tokens are scrubbed across reports, telemetry, and outbound LLM boundaries; artifact writers enforce `O_NOFOLLOW` regular-file containment.

Full threat model and security controls: [SECURITY.md](https://github.com/TapeshN/qulib/blob/main/SECURITY.md).

---

## Using with AI coding agents (MCP)

Install [`@qulib/mcp`](https://www.npmjs.com/package/@qulib/mcp) to expose all 13 Qulib tools to Claude Code, Claude Desktop, Cursor, and other MCP hosts:

```bash
claude mcp add qulib --scope user npx -y @qulib/mcp
```

---

## Links & license

- **Repository & docs:** [github.com/TapeshN/qulib](https://github.com/TapeshN/qulib)
- **Changelog:** [CHANGELOG.md](https://github.com/TapeshN/qulib/blob/main/CHANGELOG.md)
- **Security policy:** [SECURITY.md](https://github.com/TapeshN/qulib/blob/main/SECURITY.md)
- **MCP server package:** [`@qulib/mcp`](https://www.npmjs.com/package/@qulib/mcp)
- **License:** MIT
