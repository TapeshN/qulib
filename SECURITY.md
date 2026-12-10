# Security Policy

## Reporting a vulnerability

If you discover a security issue in Qulib, please report it privately rather than opening a public issue.

Email: tapeshnagarwal@gmail.com

Include:

- A description of the issue
- Steps to reproduce
- Affected version(s)
- Any suggested fix

We will acknowledge receipt within 72 hours and aim to publish a patched release within 14 days for valid reports.

## Scope

In-scope:

- Code in `packages/core/` and `packages/mcp/`
- The npm-published packages `@qulib/core` and `@qulib/mcp`

Out of scope:

- Issues caused by user misconfiguration (e.g., hardcoded credentials in `qulib.config.ts`)
- Third-party dependencies — please report those upstream

## Credential & session boundaries

- Primary authentication secrets (passwords, API keys, bearer tokens, and raw cookie values) are never logged, accepted via CLI `argv` flags, embedded in generated test source, or transmitted to LLM providers.
- Form-login credentials are entered and submitted only after verifying that both the document origin and the effective `<form action>` / `<button formaction>` destination belong to the operator-approved origin set; outgoing credential-bearing requests or redirects to unapproved origins are aborted.
- Explicit user-invoked session capture (`qulib auth init --out <path>` and `qulib auth login --out <path>`) writes an origin-filtered, owner-only (`0600`) Playwright storage-state file containing exclusively cookies and `localStorage` origins approved for the target application. On import, mixed-origin bundles are rejected and only filtered in-memory entries are loaded into the browser context.

## MCP deployment & operator controls

`@qulib/mcp` ships as a local `stdio` server that inherits the host process's OS account privileges. Operators running `@qulib/mcp` in shared, automated, or agentic environments can harden host boundaries with the following environment controls:

- `QULIB_ALLOWED_TARGET_ORIGINS`: Comma-separated allowlist of HTTP(S) origins Playwright tools may contact. By default, `@qulib/mcp` resolves DNS and blocks loopback, RFC1918 private, link-local, CGNAT, multicast, IPv4-mapped IPv6, and cloud-metadata destinations across initial navigation, redirects, and subresource hops (set `QULIB_MCP_ALLOW_PRIVATE_TARGETS=1` only when intentionally probing local dev servers).
- `QULIB_MCP_ALLOWED_ROOTS` (and `QULIB_REPORTS_ALLOWED_ROOT` / `QULIB_FORKS_ALLOWED_ROOT`): Colon-separated (or comma-separated) canonical directory roots confining repository scans, report diffs, decision-fork evaluations, and artifact reads.
- `QULIB_MCP_STORAGE_STATE_DIR`: Owner-only (`0700`) directory confining relative `storage-state` session handles (defaults to `~/.qulib/sessions`).
- `QULIB_NO_EGRESS=1`: Monotonic floor disabling cloud LLM calls and telemetry and restricting local Ollama calls to loopback without following cross-host HTTP redirects. (`OllamaProvider` enforces loopback URLs by default even when `QULIB_NO_EGRESS` is unset unless the host operator explicitly sets `QULIB_ALLOW_REMOTE_OLLAMA=1`.)
- `QULIB_MCP_ALLOW_MUTATIONS=1`: Explicit host-operator opt-in required before an MCP client may pass `readOnlyMode: false` to `qulib_analyze_app` (by default all non-`GET`/`HEAD`/`OPTIONS` browser requests are aborted).
- `QULIB_JUDGE_MAX_CALLS_PER_MIN` (and `QULIB_JUDGE_MAX_CONCURRENT`): Per-session sliding-window call budget and active concurrency semaphore shared across all cloud-capable LLM tools (`qulib_analyze_app`, `qulib_scaffold_tests`, `qulib_validate_spec`, `qulib_score_bug_report`, and `qulib_score_decisions`), charging batched requests by projected provider call count.
