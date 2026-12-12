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

- Primary authentication secrets (passwords, API keys, PEM private keys, bearer tokens, session cookies, and URL path/query tokens) are never logged, accepted via CLI `argv` flags or credential-bearing CLI/MCP URLs (`CredentialFreeHttpUrlSchema` / `assertCredentialFreeCliUrl`), accepted in LLM-facing MCP tool schemas, embedded in generated test source, or transmitted to LLM providers.
- MCP form-login resolves credentials exclusively server-side through opaque local handles (`credentialsHandle` under owner-only `0600` `~/.qulib/credentials/` or `QULIB_MCP_CREDENTIALS_DIR`). Every credential handle file MUST declare an immutable `allowedOrigins` (or `origin`) binding; requests whose target, login, or auth origin falls outside that binding fail closed before credentials are used. MCP form-login also requires explicit host opt-in (`QULIB_MCP_ALLOW_FORM_LOGIN=1` or `QULIB_MCP_ALLOW_MUTATIONS=1`).
- Before filling or submitting form credentials, Qulib verifies the live document origin, effective `<form action>` / `<button formaction>` destinations, and explicit `POST` form method (`GET` and omitted-method login forms are rejected before credential entry), enters strict origin-only egress lockdown (aborting every cross-origin HTTP(S) request regardless of method or resource type, aborting credential-bearing `GET`/`HEAD` URLs, neutralizing WebRTC via Chromium launch flags and `RTCPeerConnection` lockdown, and blocking WebSockets and Service Workers), and caps login submission strictly to approved `POST` requests.
- Explicit user-invoked session capture (`qulib auth init --out <path>` and `qulib auth login --out <path>`) writes an origin-filtered, owner-only (`0600`) Playwright storage-state file containing exclusively cookies and `localStorage` origins approved for the target application. On import, mixed-origin bundles are rejected and only filtered in-memory entries are loaded into the browser context.
- Every journey representation (direct `NeutralScenario`, Chrome DevTools Recorder imports, LLM scenarios, and adapter inputs) passes through one mandatory credential sanitizer (`sanitizeScenarioCredentials`) plus a fail-closed final generated-source secret gate (`assertGeneratedSourceSecretFree`).
- Authenticated crawls omit raw HTML body snippets and minimize target-controlled `console.error` / DOM control labels by default; active session cookie/localStorage/password values and stripped credential URL path segments (`/reset/:redacted-token`, `/magic/:redacted-token`) are tracked via isolated async secret taint (`runWithSecretTaint`) and verified by an independent provider-boundary deny scan (`assertOutboundPromptSecretFree`) before any LLM call.
- CLI configuration discovery never implicitly imports or evaluates repository `.ts`/`.js`/`.mjs` files when `--config` is omitted (only non-executable `qulib.config.json` is parsed as pure data; module evaluation requires explicit `--config <file>`).

## MCP deployment & operator controls

`@qulib/mcp` ships as a local `stdio` server that inherits the host process's OS account privileges. Operators running `@qulib/mcp` in shared, automated, or agentic environments can harden host boundaries with the following environment controls:

- `QULIB_ALLOWED_TARGET_ORIGINS`: Comma-separated allowlist of HTTP(S) origins Playwright tools may contact. Origin allowlisting is strictly orthogonal to private-network access (`QULIB_MCP_ALLOW_PRIVATE_TARGETS=1` is always required independently for loopback/RFC1918 destinations). By default, `@qulib/mcp` resolves DNS, unconditionally blocks cloud-metadata destinations (even via DNS on allowlisted origins), blocks private/reserved targets, binds intercepted browser HTTP(S) requests directly to the validated DNS IP address under per-context concurrency & aggregate memory budgets (`32 MiB` in-flight cap), blocks Service Workers (`serviceWorkers: 'block'`), disables non-proxied WebRTC UDP, and blocks WebSockets under `readOnlyMode` or whenever DNS-rebinding IP pinning is required.
- `QULIB_MCP_ALLOWED_AUTH_ORIGINS`: Host-owned comma-separated allowlist of extra origins permitted for MCP `form-login` (`loginUrl`, `allowedAuthOrigins`) and `storage-state` (`allowedOrigins`). Untrusted MCP requests may select a subset from, never expand, host-approved auth/session origins.
- `QULIB_MCP_CREDENTIALS_DIR` & `QULIB_MCP_STORAGE_STATE_DIR`: Owner-only (`0700`) directories confining opaque MCP `credentialsHandle` files (default `~/.qulib/credentials`, each bound to immutable `allowedOrigins`) and `storage-state` session handles (default `~/.qulib/sessions`).
- `QULIB_MCP_ALLOWED_ROOTS` (and `QULIB_REPORTS_ALLOWED_ROOT` / `QULIB_FORKS_ALLOWED_ROOT`): Colon-separated (or comma-separated) canonical directory roots confining repository scans (including discovered Git worktree top-levels), report diffs (strictly intersecting `QULIB_MCP_ALLOWED_ROOTS` and `QULIB_REPORTS_ALLOWED_ROOT` when both are set), decision-fork evaluations, and artifact reads. Note: Node.js `node:fs` does not expose POSIX `openat2(RESOLVE_NO_SYMLINKS)` or `renameat`; `safeWriteFileWithinRoot` enforces pre/post parent-directory inode (`dev`/`ino`) and canonical `realpath` verification around exclusive temp writes and atomic renames, and operators should point output roots at process-owned non-shared directories. Correction-ledger paths (`qulib_record_correction`, `qulib_compile_turn_prompt`, `qulib learn --ledger`) are confined even when this variable is unset: they must resolve inside `~/.qulib/learning/`, or inside these roots once configured; symlinks are refused, and an existing file is never rewritten unless every line in it is a ledger record.
- `QULIB_NO_EGRESS=1`: Monotonic floor disabling cloud LLM calls and telemetry and restricting local Ollama calls to loopback without following cross-host HTTP redirects. (`OllamaProvider` enforces loopback URLs by default even when `QULIB_NO_EGRESS` is unset unless the host operator explicitly sets `QULIB_ALLOW_REMOTE_OLLAMA=1`.)
- `QULIB_MCP_ALLOW_MUTATIONS=1` / `QULIB_MCP_ALLOW_FORM_LOGIN=1`: Explicit host-operator opt-ins required before an MCP client may pass `readOnlyMode: false` or trigger MCP `form-login` `POST` submissions (pre-captured `storage-state` remains usable in default read-only mode).
- `QULIB_MCP_ALLOWED_ANTHROPIC_MODELS` & `QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL`: Host-owned Anthropic model allowlist and monotonic per-call max output token ceiling (default `4096`).
- `QULIB_JUDGE_MAX_CALLS_PER_MIN`, `QULIB_JUDGE_MAX_CONCURRENT`, and `QULIB_JUDGE_MAX_CUMULATIVE_UNITS`: Cost-weighted (by call count, worst-case output tokens, and model tier) per-session sliding-window budget, process-wide cumulative unit ceiling, and active concurrency semaphore shared across **all** LLM-capable tools (`qulib_analyze_app`, `qulib_scaffold_tests`, `qulib_validate_spec`, `qulib_score_bug_report`, `qulib_score_decisions`) for **both** Anthropic and local Ollama providers.
