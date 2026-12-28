# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries for **0.3.1 and earlier** were reconstructed from git tags (`v0.1.1` … `v0.2.2`) and release commits on `main`.

## [Unreleased]

---

## [0.16.1] — 2026-12-28

Security release. A Deep Codex Daybreak scan of 0.16.0 reported 66 findings (4 High, 56 Medium, 6 Low). All 66 were
confirmed real and fixed, each with a test that fails on 0.16.0 (#201, #202, #203, #204).

### Fixed

- A button or link that a live page removes while Qulib is reading it no longer ends the whole scan with a 30-second
  timeout. It is skipped, and the rest of the site is checked.
- A page that cancels a request while Qulib is answering it no longer ends the program with "Route is already handled".

### Security

- **Publishing:** the publish workflow installs dependencies without running their install scripts.
- **Credentials (all 4 Highs):**
  - Saved session cookies are bound to the exact approved host, and an MCP session handle refuses a parent-domain
    cookie before any navigation.
  - A repository config can't send an authenticated crawl to another host.
  - Every page in the login context closes before the credential firewall lifts, so a login popup can't beacon the
    password.
  - Recorded values in fields that aren't clearly non-secret become a placeholder, as do keypress runs and secret-named
    query parameters.
  - Layout findings sent to an LLM carry no DOM identifiers.
  - The client manifest is written 0600, and session capture won't overwrite a file inside a git checkout.
- **Verdicts fail closed:**
  - Unknown, pending, invalid, incomplete or zero-evidence inputs never give `ship`.
  - A failed CI build blocks the release.
  - API coverage is method-aware.
  - MCP callers and implicit repo configs can only tighten gate policy, provenance thresholds and freshness windows.
  - A truncated blast radius caps the verdict at `caution`.
  - Generated auth, API, access-control and role tests fail rather than pass vacuously.
- **Network:**
  - CLI scans of a public URL block private, loopback and reserved addresses on every DNS answer and redirect hop.
    `localhost` and private `--url` targets are still allowed, as is `--allow-private-targets` /
    `QULIB_ALLOW_PRIVATE_TARGETS=1`.
  - Cross-origin redirected subresources need CORS.
  - The Ollama base URL comes from host config only, is origin-only, and is pinned against rebinding.
- **Limits:** pinned requests, link probes, the auth tools, the Recorder batch, suite consolidation, recipes, template
  matching, the viewport canvas read and `score_decisions` all have deadlines or caps. A malformed OpenAPI operation is
  skipped with a warning instead of aborting the scoring.
- **Files and injection:**
  - MCP repository paths are pinned to the real path that was checked, before any metadata is read.
  - Output paths refuse planted symlinks and an implicit write over the checkout root.
  - Generated upload steps accept only plain file names.
  - CI action input reaches steps only through environment variables.
  - Target text is escaped in `report.md`, the analyze-diff report and the CI job summary.
  - Repository agent rules are fenced as untrusted data.

### Changed

- **Re-capture old sessions:** MCP refuses a session file saved before 0.16.1 that holds a parent-domain cookie.
  Re-capture it with `qulib auth init`.
- **Internal hostnames:** CLI scans of an internal hostname that resolves to a private address need the private-targets
  opt-in.
- **Ollama base URL:** an Ollama base URL with a path is refused.
- **Programmatic API unchanged:** callers with no policy still allow private targets.


## [0.16.0] — 2026-12-11

### Added

- **Canonical secret-free Product & FE/BE Engineering Standards Manifest (`QulibProductManifestSchema`, `VaultRefSchema`, `DomainScopeSchema`, `ProductRoleSchema`, `EnvironmentPersonaSchema`, `createDefaultProductManifest`, `inferProductManifestFromRepo`, `compileStandardsCapsule`, `validateArtifactAgainstStandards`):** versioned `1.0` contract stored locally in gitignored `.qulib/` or `~/.qulib/` directories with `vault://`-only credential pointers, `product.domainScope` (`vertical`, `writingRegister`, `coreEntities`, `criticalInvariants`), `roles[]`, per-environment vaulted `personas`, strict rejection of raw URLs/tokens/inline secrets, widened 10-layer spec topology, lean tag budgets, `Smoke · Sanity · Regression` slice policies, `canonicalStanzas`, and `domainGlossary`. `inferProductManifestFromRepo` deterministically discovers roles, privileges, core entities, and auth hints from Prisma schemas, TypeScript/Zod role unions, ASP.NET/C# `[Authorize(Roles = ...)]` / controllers, OpenAPI specs, and root `AGENTS.md`/`CLAUDE.md`.
- **Principal-QE Cypress & Playwright Anti-Pattern Linter & Cypress Capability Profile (`compileCypressCapabilityProfile`, `qulib_compile_cypress_profile`, `validateArtifactAgainstStandards`):** catches variable-masked `cy.wait(var)` sleeps (allowing `@alias` / alias arrays), `{ force: true }` actionability bypasses on click/check/uncheck/trigger (allowing `.selectFile()` and explicit `// qulib-allow-force:` comments), disjunctive `expect(a || b)` assertions, mid-step `return 'pending'` skips inside `When`/`Then`, brittle DOM traversals (`.parents('div').find()`, `.parent().parent()`, `.filter(':visible').last()`), and escaped-quote `data-testid` casing mismatches; injects a concise Cypress Principal-QE blueprint into `compileStandardsCapsule` while preserving the strict `<= 4096` UTF-8 byte cap.
- **Dynamic QA Suite Topology Architect, Cross-Role RBAC Matrix & Anti-Duplication Router (`architectProductSuiteTopology`, `buildStarterStepsForLayer`, `calibrateFeatureHeaderTags`, `formatTraceabilityTag`, `routeAndNormalizeScenario`, `consolidateFeatureSuite`, `suggestCompanionLayers`):** emits minimal product-specific feature hierarchies with register-adapted falsifiable `When`/`Then` assertions across all 10 layers, populates persona DataTables (`| user_id | role |`) from per-environment personas / `roles`, auto-generates `cross-role-rbac-matrix.feature` (`403 Forbidden`) when `>= 2` distinct non-anonymous roles exist, trims `Feature:` header tag bloat to `@<layer>` + at most 1 domain tag, applies single-pass idempotent `applyDomainGlossary`, and normalizes `traceabilityTagPrefix` without double-prefixing.
- **Authenticated SSO/OIDC/B2C 2-Step Crawler, Live `uiSignals` Discovery & Executable Spec Compiler (`PlaywrightExplorer`, `createAuthenticatedContext`, `bootstrapAuthenticatedStorageState`, `discoverAuthenticatedSuite`, `compileExecutableSpecBundle`, `detectUiArchetypesAndPitfalls`, `RouteUiSignalsSchema`, `HEADLESS_WEBRTC_FAKE_MEDIA_ARGS`):** adds resilient selector defaults, 1-screen & 2-step (`Email -> Next -> Password -> Submit`) sign-in without hard sleeps, `allowInitialIdpRedirect` (DNS-pinned HTTPS IdP redirect validation prior to credential entry), XHR/JS IdP container support (`MAX_LOGIN_POST_REQUESTS = 5`), and owner-only (`0600`) multi-origin session capture; captures structured per-route `uiSignals` (`fileAccepts`, `canvasCount`, `imgCount`, thumbnails, zoom, annotation/stamp tools, search/sort/filter, media streams, `Download All`, same-origin XHR/fetch `apiEndpoints`, and sanitized `roleHints`) inside `PlaywrightExplorer` even when authenticated HTML bodies are omitted; unifies post-login crawl + 5-archetype pitfall detection + 4-gate refinement in `discoverAuthenticatedSuite`; and compiles `FeatureDocument[]` + `QulibProductManifest` into ready-to-run `cypress-cucumber` or `playwright` test bundles self-verified against `validateArtifactAgainstStandards` with `0` violations and automatic dual-canvas 2D `getImageData` blank-viewport pixel-luminance assertions.
- **Hard 4-Gate Suite Refinement & Unbuilt-Coverage Benchmark (`benchmarkAndRefineSuite`, `qulib suite benchmark`, `qulib_benchmark_and_refine_suite`):** proves Stanza Consolidation (100% assertion preservation), Lean Tags & `@smoke` Slice Calibration, Unbuilt Layer & UI Archetype Gap Expansion, and Monotonic `suiteMaturityScore` improvement.
- **Engagement-Cycle Tag & Suite Evolution (`evolveSuiteFromTicketOrBug`, `qulib suite evolve`, `qulib_evolve_suite_tags`):** maps `ticket_diff` changes into dynamic `@sanity` slices and uncovered diff guards, and turns `verified_bug` defects (including silent blank-viewport PNG/JPG render bugs even when matching an existing PDF scenario) into promoted `@p0`–`@p3` / `@smoke` scenarios PLUS dedicated blank-viewport / missing-format `@p0 @smoke` regression guards with automatic `@smoke` cap rebalancing.
- **Deterministic Post-Run Judge, Blank-Viewport Render Oracle & Red->Green Proof Gate (`inspectViewportRenderIntegrity`, `evaluatePostRunVerdict`, `verifyRedToGreenRemediation`, wired into `buildConfidenceInputFromQulib`):** catches silent blank base `<canvas>` / annotation-on-blank-base / `img.naturalWidth === 0` / failed media defects even when HTTP 200 and green toasts fire (`false_positive_blank_render_or_overlay` / `no_ship`), flags `SPA_OR_ROUTE_404_MISMATCH` on auth-boundary 404 probes recommending dynamic post-login workspace URL capture, separates selector drift (`false_failure_suite_drift` / `self_heal_required`), and proves Red->Green fixes with zero sibling regressions.
- **Self-Improving Private Mistake Memory & 3-Layer Evolvable Prompt Compiler (`appendCorrectionRecord`, `readCorrectionLedger`, `compileEvolvableTurnPrompt`):** stores secret-free deduplicated correction directives in owner-only `0600` `~/.qulib/learning/corrections.jsonl` and compiles Turn Rubric + `<=4 KB` Standards Capsule + `<=1 KB` Top-K Learned Corrections.
- **CLI & OSS MCP Surface:** adds `qulib manifest init|validate|capsule|check-artifact`, `qulib suite architect|route|consolidate|evolve|benchmark|discover|compile`, `qulib judge`, `qulib learn record|compile-prompt`, and 14 new local OSS stdio MCP tools (`qulib_infer_product_manifest`, `qulib_compile_standards_capsule`, `qulib_validate_standards_conformance`, `qulib_architect_suite_topology`, `qulib_detect_ui_archetypes`, `qulib_route_or_consolidate_scenario`, `qulib_benchmark_and_refine_suite`, `qulib_evolve_suite_tags`, `qulib_evaluate_post_run_judge`, `qulib_record_correction`, `qulib_compile_turn_prompt`, `qulib_compile_cypress_profile`, `qulib_discover_suite`, `qulib_compile_executable_specs`).

### Security

Found by an independent review of this release before it was published, and fixed before release.

- **The correction ledger can no longer overwrite other files.** `qulib_record_correction` (and `qulib learn record --ledger`) accepted any path for the ledger and rewrote that file, keeping only the lines that were ledger records, so naming an unrelated file emptied it. Ledger paths must now be inside `~/.qulib/learning/`, or inside `QULIB_MCP_ALLOWED_ROOTS` when the host sets it. Symlinks are refused, and an existing file is never rewritten unless every line in it is a ledger record. Reading a ledger (`qulib_compile_turn_prompt`, `qulib learn compile-prompt --ledger`) follows the same rule, and a refusal no longer reveals whether a file exists or how large it is.
- **Manifest and scenario text can no longer become code in generated test files.** `compileExecutableSpecBundle` wrote `product.name` into a comment in the generated Cypress and Playwright helpers without escaping it, so a name containing a comment terminator turned into code that ran with the user's suite. Text placed in generated comments is now neutralised, line breaks in generated string literals are escaped, and `product.name` is limited to letters, digits, spaces, `.`, `_` and `-` (at most 100 characters, starting with a letter or digit). Repo inference produces names that follow the same rule.
- **Feature paths can no longer steer a compiled file out of its output folder.** A feature path containing `..` came back as a file path outside the bundle, or on top of another generated file. Such paths, and paths with backslashes or control characters, are now refused.
- **Learned corrections are treated as untrusted data in turn prompts.** A correction's rule text was replayed into later prompts as written, so it could carry its own headings, fenced blocks or extra lines and pose as part of the prompt. Rule text must now be a single plain line (checked when it is recorded, when a ledger is loaded and when a prompt is compiled), and the corrections section is labelled as data that carries no authority. The label counts toward `maxCorrectionsBytes`, whose minimum is now 256.
- **The secret check recognises more shapes.** It now catches passwords in non-HTTP connection strings (`postgres://`, `mongodb+srv://`, `redis://` and any other scheme with a user before the host), credentials written with a colon (`"password": "..."` and `password: ...`), Azure `AccountKey=` / `SharedAccessKey=` values and Azure SAS `sig=` signatures. Placeholders, vault references, type names and CSS selectors are still accepted.
- **A login password echoed into a URL by the application under test is redacted from scan results.** Authenticated suite discovery already scrubbed the password from page text and from error messages, but not from link, route and request paths. The path sanitiser every scan uses now replaces any path segment containing a secret the scan holds with `:redacted-token`.
- **`allowInitialIdpRedirect` can no longer send a credential to an identity provider nobody approved.** With form login and `allowInitialIdpRedirect`, a same-origin `loginUrl` that redirected to another HTTPS origin had that origin added to the approved set, and the host-local credential was typed and submitted there even though neither the credential handle's bound origins nor the host's `QULIB_MCP_ALLOWED_AUTH_ORIGINS` listed it. The same adoption happened when the login page loaded another origin in an iframe or a popup before credential entry, and when the redirect was followed through the DNS-pinned path. The approved set is now fixed for the whole login (the target origin plus `allowedAuthOrigins`, which over MCP must be bound in the handle and listed by the host), and any redirect, frame or popup to another origin is refused before credentials are entered, with a message naming the origin and saying that `allowInitialIdpRedirect` never approves one on its own. A redirect to an IdP listed in `allowedAuthOrigins` still logs in. `qulib_discover_suite` and `qulib_analyze_app` report these refusals as `QULIB_POLICY_VIOLATION`. Core configs that relied on the flag alone must now list the IdP in `allowedAuthOrigins`.
- **Every login request now goes through the DNS-pinned path, so no redirect hop skips the origin check.** Requests that went to Chromium directly (IP-literal hosts, or private targets allowed without `pinResolvedDns`) had their redirects followed by the browser, so an approved origin could answer the credential POST with a 307 to an outside origin and the credential was sent there. A blocked hop (a meta-refresh or script redirect after load, a hand-off after step 1 of a two-step form, a post-submit redirect) is now reported straight away as a refusal naming the origin instead of as a login timeout, and a raw navigation error no longer quotes the login URL's query string or token path.
- **Over MCP, `allowInitialIdpRedirect` no longer selects origins.** `qulib_discover_suite` used to turn the flag with no `allowedAuthOrigins` into every origin in `QULIB_MCP_ALLOWED_AUTH_ORIGINS`. Both form-login tools now compute the credential origins in one place: the requested origins (the caller's `allowedAuthOrigins`, or the login origin) that the host approves and the credential handle is bound to. A requested origin outside either is refused, never dropped silently.
- **Login hardening from the second review.** The login context no longer exposes `WebTransport`, and browsers qulib launches run with `--disable-quic`, so no QUIC channel can bypass the login firewall. A 307/308 that replays the credential POST now counts against the cap of 5 login POSTs, so approved origins cannot bounce the credential back and forth. Over MCP the credential handle must bind the target origin, the login origin and every requested origin; anything unbound is refused with `QULIB_POLICY_VIOLATION` before any navigation.
- **A redirect from an IP-literal page can no longer take the browser past the network policy.** The browser firewall only checked redirect hops for hostname requests; a request to an IP address (and, with private targets allowed, any request without `pinResolvedDns`) was handed to Chromium, which followed a 3xx itself. A public IP-literal target could therefore redirect the MCP browser to loopback, private-network or cloud-metadata addresses, or outside `QULIB_ALLOWED_TARGET_ORIGINS`. Every browser request now goes through the pinned transport, which checks each redirect hop against the policy. The same gap in `qulib auth login` let a 307 on the credential POST resend the password to another origin; that path is pinned too.
- **A redirect to another origin no longer carries the first origin's headers.** When a request's redirect was followed in Node, only cookies and `Authorization` were removed before a cross-origin hop; an API key set with `extraHTTPHeaders`, `Origin`, `Referer` and custom headers went on to the new origin. A cross-origin hop now forwards only `accept`, `accept-language`, `user-agent` and, on a 307/308 that keeps its body, `content-type`.
- **Cloud metadata addresses inside NAT64 and 6to4 addresses are blocked.** `64:ff9b::a9fe:a9fe` and `2002:a9fe:a9fe::` route to `169.254.169.254` but were not recognised as metadata, so they were accepted when private targets are allowed. The metadata check now reads the IPv4 address inside IPv4-mapped, IPv4-compatible, NAT64 and 6to4 forms.
- **Blast-radius analysis cannot be made to run commands by a repository's git config.** The check before `git diff` read only `.git/config`, so a checkout with `extensions.worktreeConfig` and a `config.worktree` (or `worktrees/<name>/config.worktree`) that defined a clean filter made the analysis run that command as the user running qulib. qulib now parses every config file git would read from the repository (`config` and `config.worktree` in the git directory, the common directory and every submodule git directory under `.git/modules`) and refuses executable settings: filters, `core.fsmonitor`, `core.sshCommand`, diff `textconv`/`command`/`external`, shell aliases, credential helpers, `gpg.program`, and any include. git itself runs with no system or global config and no inherited `GIT_*` variables; fsmonitor, hooks, ssh, external diff and transports are switched off. A repository's own `core.hooksPath` (as set by husky) is allowed, because every call overrides it with `-c core.hooksPath=/dev/null`.
- **git never recurses into submodules, and filters are disabled wholesale.** `git diff` used to start a child git in each dirty submodule, which read that submodule's own config and attributes and could run its filter. Every call now ignores submodules. Every call also reads attributes from the empty tree (`--attr-source`) and sets `core.attributesFile=/dev/null`, so no `.gitattributes` at any depth can assign a filter. A repository whose `.git/info/attributes` assigns a filter is refused, because git reads that file even with `--attr-source`. Blast radius now needs git 2.40 or newer and says so when git is older.
- **Verified, unchanged:** MCP browser tools refuse private, loopback and link-local targets unless the host sets `QULIB_MCP_ALLOW_PRIVATE_TARGETS=1`; this now has a dedicated test.

### Fixed

- **The pinned transport handles HTTPS to IP addresses and honours `ignoreHTTPSErrors` outside MCP mode.** Now that every browser request goes through it, it must do what Chromium did: it sends no TLS server name for an IP address (it used to send an IPv6 address with its brackets, `[::1]`) and checks the certificate against the bare address. A context created with `ignoreHTTPSErrors` can load a self-signed HTTPS target from the CLI or a library caller; MCP mode always verifies certificates.
- **`npm pack` of `@qulib/mcp` always includes `dist/`.** The package now builds itself on pack, as `@qulib/core` does; packing from a tree that had not been built used to produce a tarball without `dist/`.
- **The tarball check in the local gate (`tools/ci/steps/70-pack-and-tarball-integrity.sh`) says what failed.** A failing command is named with its exit code and the end of its output instead of a bare `exit 1`, and the smoke install no longer passes `--prefer-offline`, which made it fail on a runner whose cached registry metadata was older than a dependency's latest release.

### Known limitations

- **Blast radius assumes the checkout is not changed while it is analysed.** qulib inspects a repository's git config and attributes, then runs git. Someone who can write to the checkout during that window could change the files between the check and the git call. The command-line overrides still apply in that window: no system or global config, no submodule recursion, attributes from the empty tree, and fsmonitor, hooks, ssh and external diff off. Do not analyse a checkout that an untrusted party can modify at the same time.
- **During form login, any request to an origin outside the approved set ends the login once credential entry has started.** This includes harmless third-party traffic such as an analytics pixel. qulib fails closed rather than guessing which outside requests are safe; if your login page loads such resources, run the login from a page that does not, or use pre-captured storage-state auth.

---

## [0.15.2] — 2026-12-10

### Fixed

- **Official MCP Registry namespace & schema alignment (`packages/mcp/package.json`, `packages/mcp/server.json`):** Updated `mcpName` / `server.json.name` to case-exact `io.github.TapeshN/qulib` (matching GitHub login case enforced by `registry.modelcontextprotocol.io`) and shortened `server.json.description` to 97 characters (`<= 100` schema limit), enabling verified publication to the official MCP Registry.

---

## [0.15.1] — 2026-12-10

### Documentation

- **Public npm & GitHub README overhaul (`README.md`, `packages/core/README.md`, `packages/mcp/README.md`):** Rewrote the `@qulib/core` and `@qulib/mcp` package READMEs for clear public onboarding on npmjs.com, showcasing all `v0.15.x` frontier capabilities (dual-viewport layout geometry auditing, bounded mutation-safe stateful UI explorer, PR `git diff` blast-radius mapping, semantic vs. selector-drift attribution, strict local `--no-egress` Ollama mode, fail-closed 3-state `qulib validate`, Chrome DevTools Recorder journey interchange, programmatic TypeScript API, and host-governance security controls) with full GitHub links, concise tables, and verified CLI/API examples.

---

## [0.15.0] — 2026-12-10

### Added

- **Dual-viewport rendered layout & geometry invariant engine (`auditPageLayoutGeometry`):** automatically evaluates every crawled `2xx`/`3xx` page across desktop (`1440×900`) and mobile (`390×844`) viewports for six visual/layout defect classes (`horizontal-overflow`, `sticky-overlap`, `broken-media`, `clipped-control`, `control-escapes-container`, and `undersized-touch-target`), surfacing structured `layout-geometry` gaps without external vision APIs.
- **Bounded, mutation-safe stateful UI explorer (`explorePageStatefulUi`):** exercises safe in-page tabs (`[role="tab"]`), disclosures (`[aria-expanded="false"]`), dialog triggers (`[aria-haspopup="dialog"]`), and `<details>` panels while skipping destructive/mutating verbs and aborting non-`GET`/`HEAD`/`OPTIONS` requests under `readOnlyMode`. Surfaces newly discovered routes, scoped WCAG violations inside revealed panels/dialogs, and `no-op-control` gaps when clicking an interactive control produces zero DOM, ARIA, or network change.
- **PR diff-to-route & API blast-radius mapper (`computeBlastRadius`, `qulib blast-radius`, `qulib_map_blast_radius`):** resolves `git diff` changes through a repository's static reverse-import graph (TypeScript ESM `.js` → `.ts`/`.tsx`, `tsconfig.json` path aliases, monorepo `apps/*` roots, and nested `layout.tsx` subtrees) to pinpoint exact `affectedRoutes`, `untestedAffectedRoutes`, `affectedApis`, and `globalImpact` triggers, and feeds `--diff <gitRef>` into `qulib analyze` and `qulib confidence`.
- **Accessibility-tree semantic vs. selector-drift attribution (`capturePageSemanticElements`, `attributeSemanticDrift`):** captures WAI-ARIA roles, landmarks, accessible names, and selector anchors during crawls so `qulib baseline compare` and `qulib diff` distinguish `selector-drift` (with self-healing `suggestedSelectorPatch` recommendations) from `copy-drift` and true `structural-removal`.
- **Local `--no-egress` inference (`OllamaProvider`) & expanded 7-recipe E2E catalog:** adds zero-cloud-egress local LLM scenario generation and spec-conformance judging via loopback Ollama (`--no-egress --llm-provider ollama`, `QULIB_NO_EGRESS=1`) plus three new scaffold recipes (`forms`, `rbac`, `api-health` alongside `auth`, `a11y`, `nav`, `seed`), SPA post-hydration `5xx` XHR/fetch capture, Next.js route-group/parallel-slot normalization, and SvelteKit/Astro route scanning.
- **Cryptographic HMAC-SHA256 evidence provenance receipts (`issueEvidenceReceipt`, `verifyEvidenceReceipt`):** binds `EvidenceItem` payloads to collector execution metadata with constant-time HMAC verification so `qulib_score_provenance` (`requireReceipts: true`) distinguishes witnessed collector evidence from self-attested inputs.
- **Deterministic 8-step local CI gate (`tools/ci/local.sh`, `npm run ci:local`):** verifies preflight contracts, workspace `tsc` builds, vocabulary hygiene & dependency security floors, secret scanning, `0`-advisory `npm audit`, full unit + live-Chromium witness suites, `7/7` golden eval suites, and `npm pack` tarball SHA-256 + offline CLI install smoke, emitting a `HEAD`-pinned JSON evidence receipt.

### Security

- **Browser SSRF, DNS-pinned transport, WebSocket/Service-Worker & read-only context firewall (`network-policy.ts`):** unconditionally blocks cloud metadata endpoints across both literal hosts and DNS resolution (even on allowlisted origins), binds intercepted browser HTTP(S) requests directly to DNS-validated IPs via pinned `http`/`https` transport (preserving `Host`/TLS SNI to prevent TOCTOU DNS rebinding), blocks Service Workers (`serviceWorkers: 'block'`) across all contexts, blocks WebSockets via `context.routeWebSocket` under `readOnlyMode` (requiring `QULIB_MCP_ALLOWED_WS_ORIGINS` opt-in when mutations are enabled), validates `probeInternalLink` hops with `maxRedirects: 0`, and gates MCP `readOnlyMode: false` and `form-login` behind host `QULIB_MCP_ALLOW_MUTATIONS=1` / `QULIB_MCP_ALLOW_FORM_LOGIN=1`.
- **Origin-bound authentication, opaque MCP credential handles & owner-only `0600` session boundaries (`credentials-handle.ts`, `storage-state-guard.ts`, `apply.ts`, `auth-login-resolve.ts`, `explore.ts`):** removes raw `password` fields from MCP tool schemas in favor of host-local opaque `credentialsHandle` files (`~/.qulib/credentials/`, `QULIB_MCP_CREDENTIALS_DIR`); enforces host-owned `QULIB_MCP_ALLOWED_AUTH_ORIGINS` for MCP `form-login` and `storage-state` origin selection; enters strict origin-only egress lockdown before credential fill (aborting all cross-origin GET/POST subresources during login); sanitizes untrusted login-page labels/options and removes target text from `exploreAuth` command hints; rejects credential-bearing CLI URLs (`assertCredentialFreeCliUrl`) across all URL-taking CLI commands; and confines Playwright `storage-state` handles to `0600` owner-only files.
- **Unified scenario credential sanitization, URL path templating, session taint & independent LLM boundary scanning (`scenario-sanitizer.ts`, `url-safety.ts`, `secret-taint.ts`):** runs one mandatory credential sanitizer (`sanitizeScenarioCredentials`) across direct `NeutralScenario`, Recorder imports (including opaque selectors), LLM scenarios, and adapters plus a fail-closed final generated-source gate (`assertGeneratedSourceSecretFree`); templates credential URL path segments (`/reset/:redacted-token`, `/magic/:redacted-token`); expands `redactSecretsInText` for `Cookie`/`Set-Cookie`, all `Authorization` schemes, and session/CSRF/localStorage keys; minimizes authenticated `console.error` and DOM control labels by default; removes the MCP `summarizeAnalyzeResult` full-export early-return bypass; and enforces async session taint tracking (`runWithSecretTaint`) with an independent outbound deny scan (`assertOutboundPromptSecretFree`) at Anthropic and Ollama provider boundaries.
- **Non-executable implicit config discovery, bounded `O_NOFOLLOW` file I/O, linear $O(N+K)$ provenance & symlink-safe CI probing (`config-loader.ts`, `bounded-read.ts`, `safe-write.ts`, `bounded-fs.ts`, `provenance.ts`, `automation-maturity.ts`):** prevents untrusted repo RCE by ignoring implicit `.ts`/`.js`/`.mjs` configs without explicit `--config` (supporting non-executable `qulib.config.json` as pure data); enforces descriptor-verified regular-file reads (`O_NOFOLLOW`, `QULIB_MCP_ALLOWED_ROOTS` `realpath` containment), cancelable `glob.stream` budgets, symlink-safe `opendir`-capped CI maturity probing (`probeCiWithinBudget`), $O(N+K)$ bounded provenance scoring (`100` evidence items, `20` deduplicated `changeTypes`, `256 KiB` cap), YAML 1.2 alias-expansion bounds (`CORE_SCHEMA`), baseline ID traversal guards, and `.git/config` `fsmonitor`/`filter`/`include` execution blocks.
- **Prompt-injection fencing, fail-closed gates & cost-weighted provider-agnostic MCP quotas (`rate-limit.ts`):** enforces host-owned `QULIB_MCP_ALLOWED_ANTHROPIC_MODELS`, monotonic `QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL`, cost-weighted + process-wide cumulative unit budgets (`QULIB_JUDGE_MAX_CUMULATIVE_UNITS`), and shared rate/concurrency limiting across **both** Anthropic and local Ollama (including under `QULIB_NO_EGRESS=1`), while failing closed on truncated repo inventories, unreachable targets (`verdict: 'block'`), and `qulib validate --fail-on-violation` `insufficient-evidence` (`exit 2`).

### Added (Prior Unreleased)

- **Clean-twin false-positive guard for the golden eval (precision half):** every golden case previously only scored recall — does qulib detect the seeded defect. `evals/golden/<suite>/*.json` cases can now declare `cleanTwinOf: "<seeded-case-id>"`, marking themselves as the defect-free twin of a seeded-defect case (derived by removing the seeded defect, never a new fixture). The runner cross-references every twin against its own result and emits a new `EvalRunSummary.falsePositiveRate` / `EvalLedgerEntry.falsePositiveRate` metric (`undefined`, never `0`, when a suite has no twins). Any nonzero false-positive rate is a hard deduction — it forces the suite's outcome to `FAIL`, which flows through the existing rollup into `npm run eval` and the `npm run eval:check` CI merge gate unchanged. Reference pair shipped for `prompt-leakage`: `clean-header.json` / `clean-route.json` twin `leaky-header` / `leaky-inline-script`. See `packages/core/evals/README.md` § "Clean-twin false-positive guard".
- **Chrome DevTools Recorder journey interchange — closes the journey → NeutralScenario bridge gap:** `importRecorderFlow` (new `@qulib/core` export) converts a Chrome DevTools Recorder export (`{ title, steps: [{ type, ... }] }` — DevTools → Recorder panel → "Export as JSON") into the existing `NeutralScenario` model that `analyzeApp`'s crawl, every recipe, and `scaffoldTests`/every `TestAdapter` already produce and consume — a converted scenario flows through `scaffoldTests(url, { scenarios })` identically to a crawl- or recipe-derived one. `navigate` seeds the scenario's `targetPath`; `click`/`change`/`keyDown` map to `click`/`type` steps; `waitForElement` maps to `assert-visible`/`assert-hidden`; a step's `assertedEvents` (e.g. `navigation`) becomes an extra assertion step. Each step's `selectors` fallback chain is resolved by the new `pickResilientSelector` export, which prefers `aria/`/`text/`-prefixed selectors over brittle `css`/`xpath` ones. Parsing tolerates any step type it does not know how to map (`hover`, `scroll`, `waitForExpression`, `setViewport`, a future unrecognized `type`) — skip with a warning, never throw; only a structurally malformed flow throws. The `qulib_scaffold_tests` MCP tool gains an optional `journeys` input (format auto-detected per entry via the new `isRecorderFlow` export — a Recorder export or an already-shaped `NeutralScenario`) so a caller can scaffold straight from a recorded flow instead of crawling. See `packages/core/README.md` § "Journey interchange (Chrome DevTools Recorder)".
- **New `'select'` `TestStep` action:** additive to the action union — renders `cy.get(t).select(v)` (Cypress) / `page.locator(t).selectOption(v)` (Playwright). Lets a reviewer opt a Recorder-converted or hand-authored step into real `<select>` semantics instead of `.type()`.

### Fixed

- **Recorder honesty pass — assert-count, change/select disambiguation, empty-scenario rejection (round-2 hardening of the journey interchange above, all in `packages/core/src/tools/journeys/recorder-import.ts` + `packages/mcp/src/journey-input.ts`):**
  - `waitForElement` steps carrying a Recorder element-COUNT assertion (`count`/`operator`, e.g. "wait until >= 3 matching elements exist") were silently downgraded to a single-element `assert-visible`, discarding the count semantics with zero warning even though `TestStep` already has an `assert-count` action the Cypress adapter already renders. Now converts to `assert-count`; any `operator` other than `>=` (the only one the Cypress adapter renders faithfully) emits a warning rather than silently mis-rendering.
  - A `change` step targeting a real `<select>` is indistinguishable in Recorder JSON from a text input, but was unconditionally converted to `type` — the generated `cy.get(t).type(value)` throws at runtime against a `<select>` even though the scenario is schema-valid and the spec compiles. Every `change` step now carries a warning naming the possible-`<select>` ambiguity and pointing at the new `'select'` action to opt in after review; the converter never silently guesses.
  - A Recorder flow whose every step is unmappable (`hover`/`scroll`/`waitForExpression`/unknown, or no usable selector) previously still converted to a schema-valid zero-step `NeutralScenario` that scaffolded into a stub-only "successful" spec, silently incrementing `scenarioCount`/`testCount`. `importRecorderFlow` now also returns `rejected: boolean`; the MCP `journey-input.ts` wiring excludes a rejected journey from the scaffold input entirely and reports it in a new, distinct `rejectedJourneys` response field on `qulib_scaffold_tests` — never counted as a successful conversion. `scaffoldTests` was also tightened to treat "caller supplied `scenarios` (even `[]`)" as "do not crawl", so an all-rejected `journeys[]` input still honors the documented "journeys supplied ⇒ never crawl" contract instead of silently falling back to a live crawl.
- **Recorder round-3 hardening — exhaustive step-type x adapter fidelity (closes the "same class of bug in another step type" whack-a-mole from rounds 1-2):**
  - **New framework-neutral `'key-press'` `TestStep` action (additive to the action union):** a Recorder `keyDown` step previously converted straight to a `'type'` step carrying Cypress-only `{key}` special-sequence syntax (e.g. `value: "{enter}"`) baked in at conversion time — wrong under Playwright (`.fill()` would write the LITERAL string `"{enter}"` instead of pressing a key) and wrong under Cypress itself for any key outside its small special-sequence whitelist (`{tab}` throws at real runtime even though the generated spec compiles). `keyDown` now converts to `'key-press'`, carrying the RAW `KeyboardEvent.key` value Recorder recorded; each adapter renders it in its own idiom at RENDER time — `cypress-e2e-adapter.ts` renders real `.type("{token}")` syntax only for keys in a new `cypress-special-keys.ts` whitelist (re-derived from Cypress's own documented special-character-sequence table) and falls back to a safe, non-throwing comment naming the exact key + risk for anything outside it (e.g. "Tab"); `playwright-adapter.ts` renders every key faithfully via `page.locator(t).press(key)`, since Playwright's key names match Recorder's `KeyboardEvent.key` values directly and are not limited to a fixed whitelist. A key Cypress cannot render is warned about BY NAME at conversion time (`recorder-import.ts`), naming both the exact key and the `cypress-e2e` adapter.
  - **Broadened the `change`-step warning (previously named only `<select>`):** `.type()`/`.fill()` also throw at runtime against a checkbox or radio input, not just a `<select>` — Recorder's `change` step is identical for all three. The warning now names `<select>`, checkbox, AND radio, and both frameworks (`cy.get(t).type(v)` / `page.locator(t).fill(v)`) that share the failure — a warning that trains a reviewer to rule out only ONE of several real risks was worse than none.
  - **`assertedEvents` entries whose `type` is not `"navigation"` now warn by name** instead of silently no-op'ing — this previously contradicted the module's own "unmappable signals are skipped WITH A WARNING" contract (e.g. Recorder's `resourceLoad`/`click` asserted-event types vanished with zero trace).
  - **`waitForElement`'s non-`>=` operator warning now names BOTH adapters**, not just Cypress — `playwright-adapter.ts` has the exact same `>=`-only limitation for `assert-count` (`toBeGreaterThanOrEqual`), so naming only Cypress was the same false-reassurance-warning bug as the `change`-step fix above, just hiding in a different step type.
  - **`setViewport` now warns** instead of a fully silent no-op: its recorded dimensions are informational only — they are never threaded into the generated project config (`cypress.config.ts`/`playwright.config.ts` both use a fixed default viewport) — so silently dropping them without a trace understated a real (if minor) fidelity gap.
  - **Honest Playwright support:** `qulib_scaffold_tests`'s MCP tool description and `framework` field description previously claimed "playwright is accepted but not yet implemented (returns an error)" — false; `createAdapter('playwright')` (`adapter-factory.ts`) and `scaffoldTests` (`buildPlaywrightProjectConfig`) have always fully implemented it, and the `key-press` fix above closes the one real Recorder-path fidelity gap Playwright had. Both descriptions now say cypress-e2e and playwright are fully implemented.
  - See the exhaustive Recorder-step-type x adapter fidelity table in `packages/core/src/tools/journeys/__tests__/recorder-import.test.ts` — every cell is either rendered faithfully (with a test asserting the exact adapter output) or names its exact warning (with a test asserting the warning fires).
- **Clean-twin near-duplicate guard (`packages/core/evals/runner/load-cases.ts`):** `cleanTwinOf` previously only checked that the referenced id exists and is not self-referential — a structurally unrelated twin could still pad the `falsePositiveRate` denominator with zero real coverage. The loader now also rejects a twin whose `input` falls below a calibrated token-similarity floor against its seeded case's `input`, thrown loudly at load time. See `packages/core/evals/README.md` § "Clean-twin false-positive guard".
- **Recorder round-4 hardening — last-mile fidelity/vocabulary-parity cells (`recorder-import.ts`, `cypress-special-keys.ts`, `cypress-e2e-adapter.ts`, `context-builder.ts`):**
  - **Orphan `keyUp` no longer an unconditional silent drop:** this module's own prior comment claimed "`keyUp` is always paired with a `keyDown`, nothing lost" — an unenforced assumption, not a guarantee, and exactly the silent-drop class the round-3 `assertedEvents` fix closed. `importRecorderFlow` now tracks which keys had a `keyDown` actually CONVERTED earlier in the same flow: a `keyUp` matching a still-pending prior `keyDown` for that key is truly redundant and stays silent; a `keyUp` with no matching prior `keyDown` (a trimmed/hand-edited export, a chord's second-key release, or any Recorder-shaped JSON not produced by an unedited Recorder session) is now warned about by index + key instead of vanishing.
  - **Single printable characters now render faithfully in Cypress (closes an inverse facade):** the round-3 `keyDown` fidelity warning + `cypress-e2e-adapter.ts`'s safe-comment fallback previously fired for ANY key outside the `{token}` special-sequence whitelist — but a single printable character (a letter, digit, punctuation mark, or space) renders FAITHFULLY via a plain unbraced `cy.get(t).type("a")`, firing a real keydown/keypress/input/keyup sequence. A common single-key shortcut recording (e.g. Gmail's `c`/`j`/`k`) was wrongly getting a broken comment and a false "cannot render" warning instead of the working code. New shared `isSingleTypeableCharacter` export in `cypress-special-keys.ts`: `cypress-e2e-adapter.ts`'s `key-press` case now renders a single printable character unbraced (never through the `{token}` path, never the comment fallback), and `recorder-import.ts`'s fidelity warning now fires ONLY for a key that is genuinely un-typeable in Cypress — outside BOTH the `{token}` whitelist AND the single-printable-character case (e.g. `Tab`, `F1`, `Shift`). Playwright's `.press()` was already faithful for every key and is unchanged.
  - **LLM prompt action vocabulary now matches `TestStepSchema` exactly (closes a producer/schema drift):** `key-press` and `select` were added to `TestStepSchema` and both adapters in round 3 but never to the gap-driven scenario generator's LLM prompt (`context-builder.ts`) — a producer that could not even ADVERTISE those actions undercut the "exhaustive" framing as much as an adapter that could not render one. `buildGapPrompt`'s documented action union is now derived directly from `TestStepSchema.shape.action.options` (zod's own enum-values accessor) rather than a hand-copied literal list, so the two can never drift apart again.
  - See the updated `packages/core/README.md` § "Journey interchange (Chrome DevTools Recorder)" → "Honesty guardrails" for the user-facing description of both fidelity fixes.
- **Recorder round-5 hardening — closes a round-4 regression + two minor gaps (`cypress-special-keys.ts`, `cypress-e2e-adapter.ts`, `playwright-adapter.ts`, new `adapters/comment-safety.ts`):**
  - **REGRESSION FIX — a literal `"{"` keypress no longer renders an unescaped, throwing `cy.type("{")`:** round-4's "single printable character is always faithful" branch rendered `cy.get(t).type("{")` verbatim for a `keyDown` with `key: "{"` — but Cypress's `.type()` treats an unescaped `"{"` as the OPENING of a `{token}` special-sequence, so that call compiles fine and then THROWS at real Cypress runtime with zero warning, exactly the "compiles then crashes silently" facade this whole line of fixes exists to close. Round-3 was conservatively correct here (warned + commented for `"{"`); round-4's generalization broke it. `cypress-e2e-adapter.ts`'s `key-press` case now escapes a literal `"{"` to Cypress's own documented form, `"{{}"`, via the new `escapeCypressTypeLiteral` export in `cypress-special-keys.ts`, before emitting the `.type(...)` call. Per Cypress's own special-character-sequence table, no other single printable character needs escaping — `"}"` alone (with no preceding unescaped `"{"`) is never treated as special and renders literally, unchanged.
  - **Astral-plane characters (emoji, etc.) no longer mis-routed to the warned/comment path:** `isSingleTypeableCharacter` gated on `key.length === 1` — a UTF-16 CODE-UNIT count — so a single astral-plane character (one Unicode code point, but a two-code-unit surrogate pair in UTF-16, e.g. an emoji reaction shortcut) was mis-classified as "not a single character" and routed to the un-typeable warned/commented path even though Cypress's `.type()` renders it faithfully. Fails safe (an over-warn, not a broken spec) but still wrong. Now uses `[...key].length === 1` (code-point iteration via the spread operator), so a genuine single keypress — including a surrogate-pair emoji — is correctly recognized as faithfully renderable.
  - **Newline-safe generated `//` comments (pre-existing since the original journey-interchange feature, not a round-4 regression, but a real risk given qulib generates EXECUTABLE specs from external input):** several "safe comment" fallbacks in `cypress-e2e-adapter.ts` and `playwright-adapter.ts` interpolated raw string fields (`TestStep.description`, a `key-press` step's raw key, `NeutralScenario.description`/`id`/`targetPath`/recipe tag) directly into a single-line `// ...` comment. A `//` comment terminates at the first line break — so a raw newline embedded in one of these fields (from a hand-edited or non-Recorder-produced flow) would silently end the comment early and turn the rest of that field's text into LIVE, UNCOMMENTED code in the generated spec. New `sanitizeForComment` export (`adapters/comment-safety.ts`) strips CR/LF and the two Unicode line-terminator code points (U+2028/U+2029) from any text headed into a bare `//` comment, collapsing a multi-line input to one safe comment line. Every raw-text `//` comment interpolation in both adapters now routes through it; the pre-existing `JSON.stringify(...)` code-STRING interpolations elsewhere in both adapters were already safe (a raw newline inside `JSON.stringify` output is already escaped to the two-character `\n` sequence, which cannot terminate anything) and are unchanged.
  - See `packages/core/README.md` § "Journey interchange (Chrome DevTools Recorder)" → "Honesty guardrails" for the user-facing description of all three fixes.
- **Recorder round-6 hardening — closes the interpolation-facade class STRUCTURALLY instead of point-patching the next site (`cypress-special-keys.ts`, `cypress-e2e-adapter.ts`, `api-adapter.ts`, new `adapters/__tests__/type-and-comment-choke-point-guard.test.ts`):**
  - **The `'type'` `TestStep` action — the COMMON path, any recorded `change`-event value — is now Cypress-DSL-escaped:** rounds 2-5 only ever escaped a literal `"{"` when it was the WHOLE key-press value; the far more common `'type'` action (any recorded text) interpolated the raw value straight into `cy.get(t).type(v)` with no escaping at all. Reproduced two failure modes through the real `importRecorderFlow` → `CypressE2EAdapter` pipeline: a value like `"template: {editor}"` throws `CypressError: Special character sequence: {editor} is not recognized` at real runtime; a value like `"press {enter} to search"` (ordinary prose) silently types "press ", fires a REAL Enter keypress (submitting a form / navigating), then types " to search" — no error, just silently wrong test behavior. New `escapeCypressType` export in `cypress-special-keys.ts` escapes EVERY `"{"` occurrence anywhere in a string (not just a whole-string equality check) to Cypress's own documented `"{{}"` form; the `'type'` action and the single-char key-press path both now route through this ONE function (`escapeCypressTypeLiteral` is kept only as a deprecated backward-compatible alias — there is one escaper now, not two).
  - **`api-adapter.ts` — the THIRD adapter round-5 missed — now sanitizes its `//` comments:** round-5 wired `sanitizeForComment` into `cypress-e2e-adapter.ts` and `playwright-adapter.ts` only; `api-adapter.ts` interpolated `step.description`/`scenario.description`/`scenario.id`/`scenario.targetPath` directly into bare `//` comments, unsanitized — the same newline-terminates-comment code-injection risk. All six comment interpolation sites in `api-adapter.ts` now route through `sanitizeForComment`.
  - **New STRUCTURAL guard test, not another one-off regression test:** rounds 2-5 each added a targeted regression test for the ONE site just fixed, and each round the reviewer found the same bug class at the next untouched site. `adapters/__tests__/type-and-comment-choke-point-guard.test.ts` source-scans `cypress-e2e-adapter.ts`, `playwright-adapter.ts`, and `api-adapter.ts` and FAILS the build if it finds ANY `.type(${expr})` call whose `expr` does not route through `escapeCypressType(...)`/`toCypressTypeToken(...)`, or ANY `//` comment template that interpolates a raw, free-text `scenario`/`step` field without `sanitizeForComment(...)` — including a site nobody has written yet. Two self-tests feed each scanner a synthetic bad snippet and assert it is caught, proving the guard has teeth rather than only ever running green against already-fixed source.
  - **Fixed a silent test-harness gap that would have hidden regressions in this exact area:** `packages/core/src/adapters/__tests__/cypress-e2e-adapter.test.ts` (the dedicated `select`/`key-press` regression suite added in rounds 2-4) was never listed in `package.json`'s `test` script — `npm test` silently never ran it. Added it, and the new guard test file, to the script.
  - See `packages/core/README.md` § "Journey interchange (Chrome DevTools Recorder)" → "Honesty guardrails" for the user-facing description.
- **Recorder round-7 hardening — the round-6 guard was itself still whack-a-mole; made it match the SHAPE, not a list of field names (`api-adapter.ts`, `cypress-e2e-adapter.ts`, `playwright-adapter.ts`, `adapters/__tests__/type-and-comment-choke-point-guard.test.ts`):**
  - **`api-adapter.ts`'s `renderEndpointTest`/`scaffoldApiTests` — a site round-5/6 never touched — interpolated raw fields straight into `//` comments, unsanitized:** `ep.summary` (free text lifted from a caller-supplied OpenAPI spec), `ep.sourceFile`, `ep.sourceTier`, `ep.confidence`, and `apiSurface.repoPath`. Same newline-terminates-comment injection class as every prior round. All five sites now route through `sanitizeForComment`.
  - **The round-6 guard's comment scanner enumerated a fixed list of KNOWN field names** (`scenario.description`/`scenario.id`/`scenario.targetPath`/`step.description`) — so `ep.summary`, a genuinely new field at an untouched site, was invisible to it by construction; the guard itself was the whack-a-mole. The scanner is now **field-NAME-agnostic**: it fails on ANY `${...}` interpolation inside a bare `//`-comment template that is not itself a call to `sanitizeForComment(...)`, regardless of what the expression is named — a small, explicit, documented allowlist covers only the two shapes that can never carry a line terminator (a bare numeric literal, a `.length` property access). A new self-test proves this by feeding the scanner a field name (`widget.provenanceNote`) that has never appeared anywhere in this codebase or in any prior round's fix, and asserting it is still caught.
  - **The `.type()` scanner** was already shape-based (checks for the `escapeCypressType`/`toCypressTypeToken` call, never a field name); rewritten to find the interpolated expression's bounds by brace-depth counting instead of a `[^}]*` regex, so an expression that itself contains a brace can no longer desync the scan.
  - **`cypress-e2e-adapter.ts`/`playwright-adapter.ts` restructured to drop a pattern the new guard correctly refuses to special-case:** both previously built an already-sanitized `recipeComment` string and then spliced it into a SECOND `//`-comment template as a bare `${recipeComment}` hole. That value was safe, but the guard has no way to prove a bare identifier is safe at the shape level — and "trust this variable name" is exactly the judgment call a mechanical gate must not make. The recipe note is now emitted as its own standalone, directly-sanitized `//` line instead, producing byte-identical output with no double-interpolation to reason about.
  - **Re-scanned all three adapters with the new agnostic guard — zero further violations** beyond the api-adapter.ts sites and the `step.action` comment site (a closed zod enum, previously exempted by name in round-6's guard; now routed through `sanitizeForComment` too since the round-7 guard makes no such exemption).
  - See `packages/core/README.md` § "Journey interchange (Chrome DevTools Recorder)" → "Honesty guardrails" for the user-facing description.
- **Recorder round-8 hardening (FINAL) — replaces the SOURCE-TEXT guard with a BEHAVIORAL, output-based one; closes the `+`-concatenation bypass class the source-scanner is structurally blind to, and a real leak that class hid (`cypress-e2e-adapter.ts`, new `adapters/__tests__/behavioral-injection-guard.test.ts`):**
  - **The round-6/7 source-text scanner is a SHAPE assumption, not a behavior check — and round-8 review + an independent verifier both found the predicted hole:** `type-and-comment-choke-point-guard.test.ts` only ever inspects a `${...}` hole when it sits inside a SINGLE backtick template literal whose own content starts with `//`. A comment built any other way — `+`-concatenating a `//`-prefixed literal to a SECOND literal that does not itself start with `//` (a template split across multiple pieces, a block comment, a `.should()`/`.trigger()` string argument) — is invisible to it, because that second literal is never recognized as "comment-shaped" on its own even though it is concatenated onto the first at runtime and becomes part of the SAME logical `//` comment line in the generated file.
  - **New authoritative gate: `adapters/__tests__/behavioral-injection-guard.test.ts` — shape-independent by construction.** For every adapter (`cypress-e2e`, `playwright`, `api`) and every public spec-emitting entrypoint (`render`/`renderAll` on all three, plus `ApiAdapter.scaffoldApiTests`’s non-empty AND zero-endpoints branches), it sets EVERY raw externally-derived string field (`NeutralScenario.id/title/description/targetPath`, the `recipe-` tag suffix, every `TestStep.target/value/description` across all 12 actions with and without a target present, `DiscoveredEndpoint.path/sourceFile/summary`, `ApiSurface.repoPath`) to a sentinel embedding a raw CR, LF, U+2028 LINE SEPARATOR, and U+2029 PARAGRAPH SEPARATOR around a uniquely-tagged live-code marker (`INJECTED_MARKER_STATEMENT_<field>()`) plus a Cypress `{enter}` special-sequence token. It then runs the REAL adapter and parses the REAL generated output with the TypeScript compiler (`typescript`, already a direct `@qulib/core` dependency), asserting the marker never resolves to a live `Identifier`/`CallExpression` AST node anywhere in the output (only a collapsed comment or a `JSON.stringify`-escaped string literal may contain it) and that no `.type(...)` string argument carries an un-escaped Cypress `{`. This checks what the generated file IS, not how the source that produced it was shaped — immune to the next reformatting of the same bug.
  - **The behavioral guard immediately caught a REAL leak the source-scanner had never seen, in already-shipped code:** `cypress-e2e-adapter.ts`'s `key-press` "outside Cypress's whitelist" warning comment is built from THREE backtick literals joined by `+`; only the first starts with `//`, so the round-7 scanner never inspected the second/third, where `${t}` (the selector) and two `${JSON.stringify(key)}` calls sat unsanitized. `JSON.stringify` is safe for a REAL generated string literal (it escapes a raw newline to the two-character `\n` sequence) but this text is comment DECORATION, not an actual string literal in the output — and critically, `JSON.stringify` does NOT escape U+2028/U+2029 at all (they became legal raw content inside a genuine JS string literal as of ES2019, so it has no reason to), so a `step.value`/`step.target` containing either code point sailed straight through and terminated the `//` comment in the generated file exactly like a raw CR/LF would, leaking the rest of the warning text as live, uncommented code. Fixed by routing both `key` and `step.target` through `sanitizeForComment` FIRST, before `JSON.stringify`, at all four sites in that comment.
  - **The source-text scanner is KEPT as a fast, cheap lint** — it still fails fast on the shapes it can see — but the behavioral guard is now the AUTHORITATIVE gate against this injection class, and includes a "prove the gate has teeth" self-test that feeds it a synthetic reproduction of the exact `+`-concatenation bypass (never routed through any real adapter) and asserts it is caught by OUTPUT shape alone.
  - See `packages/core/README.md` § "Journey interchange (Chrome DevTools Recorder)" → "Honesty guardrails" for the user-facing description.

---

## [0.14.1] — 2026-07-04

### Added
- **Official MCP registry metadata for `@qulib/mcp`.** Added the `mcpName`
  (`io.github.tapeshn/qulib`) field to `packages/mcp/package.json` and a
  `packages/mcp/server.json` manifest (schema `2025-12-11`, npm package `@qulib/mcp`,
  stdio transport) so the server can be listed in the official Model Context Protocol
  registry. Metadata-only patch scoped to the published `@qulib/mcp` package — no code,
  tool, or behavior change; `@qulib/core` is unaffected. Registry publish itself
  (npm republish of `0.14.1` + `mcp-publisher` GitHub device-auth) is an operator step;
  runbook at `packages/mcp/REGISTRY-PUBLISH.md`.

---

## [0.14.0] — 2026-07-02

### Added

- **Per-session rate limit on the LLM-as-judge tools (cost/DoS hardening):** `qulib_score_bug_report` and `qulib_score_decisions` now apply a lightweight, dependency-free, in-process per-session call limiter before any scoring work. Per-field Zod length caps already stop single-call abuse, but a programmatic/direct MCP client could fire either judge tool in a tight loop and drain the deployer's Anthropic API quota. The default budget is 60 calls/minute per session, configurable via `QULIB_JUDGE_MAX_CALLS_PER_MIN` (set to `0` to disable). When exceeded, the handler returns a structured `QULIB_RATE_LIMITED` tool error with a retry hint (no exception, no stack trace) instead of invoking the LLM. Uses a fixed-window counter keyed by MCP session id (stdio shares a single window). Flagged MEDIUM in two security reviews.

### Security

- **MCP error responses no longer leak server stack traces by default:** `toolError` details previously echoed `err.stack`, which discloses the server's absolute filesystem paths. Stack details are now suppressed unless `QULIB_EXPOSE_ERROR_DETAIL=1` is set (opt-in for local debugging), applied pattern-wide across all MCP tool handlers via the new `safeErrorDetail()` helper.
- **LLM-as-judge prompt hardening (defense-in-depth):** the fixed rubric / security instructions for `qulib_score_bug_report` and `qulib_score_decisions` now live in the Anthropic `system:` role, so untrusted learner-report / fork-log text (which stays in the `user:` turn) cannot override the rubric, scoring scale, or output format. Adds an optional `system` field to the LLM provider interface; the bug-report judge also gains the delimiter-token neutralizer for parity with the decision and spec-conformance judges.

### Changed

- **chore(ci):** add cancel-in-progress concurrency to `ci`, `security`, and `qulib-action-selftest` workflows.
- **Honest LLM fallback note:** `qulib score-decisions`, `qulib score-bug-report`, and `qulib validate` now print a one-line note to **stderr** when the LLM judge was requested (a key is present, and where applicable `--enable-llm-judge` was passed) but every result came back deterministic — i.e. the LLM call failed (out of API credits, network, or model). The legitimate "no `ANTHROPIC_API_KEY` → deterministic" case is unchanged and is **not** warned about. `--json` stdout stays pure (the note goes to stderr).

---

## [0.13.0] — 2026-06-27

### Added

- **`qulib validate` CLI + `qulib_validate_spec` MCP tool — spec-grounded validation:** Grade whether a deployed app's OBSERVED behavior conforms to a SUPPLIED spec (PRD / requirements file). Not "does it crash" — "does it match intent." `--spec <file>` parses a text/markdown requirements file; `--report <file>` or `--url` supplies the observed evidence. Without `--enable-llm-judge` (or no `ANTHROPIC_API_KEY`), all requirements return `conforms=unknown` and `verdict=insufficient-evidence` — honest, never fabricating verdicts. With the LLM judge enabled, each requirement is graded individually by the pinned haiku judge; both requirement text and observed summary are treated as untrusted input: wrapped with `delimitUntrusted()` and run through the delimiter-neutralizer (collapse `<<<` / `>>>` runs to `‹‹‹` / `›››`) before entering the prompt, preventing prompt-injection escape from the untrusted block. `--fail-on-violation` exits 1 on `violates` or `partial`; `insufficient-evidence` is not a violation. `--json` keeps stdout pure JSON (gate line to stderr). The MCP tool (`qulib_validate_spec`) follows the same security posture — input errors return a clean tool error without leaking a stack trace.
- **`qulib score-decisions`** — exposes the existing `scoreDecisions()` LLM-judge tool in the CLI. Reads a JSONL forks file (one `DecisionFork` per line) and emits per-fork `decisionQuality` (0..1), `seniorCorrect`, rationale, and aggregate means. Options: `--forks <file.jsonl>` (required), `--json`, `--enable-llm-judge`, `--min-quality <n>` (CI gate: exits non-zero when `aggregate.meanDecisionQuality < n`, prints `GATE: PASS|FAIL — <reason>`; gate line goes to stderr in `--json` mode).
- **`qulib score-bug-report`** — exposes the existing `scoreBugReport()` LLM-judge tool in the CLI. Reads a JSON file (`{ "report": {...}, "target": {...} }`) and emits `matched`, `matchConfidence`, a 4-part rubric (coverage/severity/repro/evidence, each 0–25), and feedback. Options: `--input <file.json>` (required), `--json`. Path is validated (regular file, ≤1 MiB); bad input prints a friendly one-line error with no raw ZodError stack. Falls back to deterministic scoring when `ANTHROPIC_API_KEY` is not set.

---

## [0.12.0] — 2026-06-27

### Added

- **CI release gate** on `qulib confidence`: `--fail-on <verdict>` exits non-zero when the verdict is at or worse than the threshold (`caution` | `hold` | `block`), and `--min-score <n>` exits non-zero when the 0–100 confidence score is below `n` (a `null` score — nothing evaluable — always fails). Prints a `GATE: PASS|FAIL — <reason>` line; in `--json` mode the gate line goes to stderr so stdout stays pure JSON. This wires the "should we ship?" verdict straight into a pipeline. The pure `evaluateConfidenceGate()` is exported for programmatic use.

---

## [0.11.0] — 2026-06-27

### Added

- **`qulib_score_bug_report`** — LLM-as-judge that grades a bug report against a planted-bug target: `matched` verdict, `matchConfidence`, a 4-part rubric (coverage / severity / repro / evidence), and actionable feedback. Falls back to deterministic scoring when no `ANTHROPIC_API_KEY` is set. The learner report is untrusted input and is prompt-injection hardened. Read-only.
- **`qulib_score_decisions`** — pivotal-decision evaluation: scores whether an autonomous agent made the senior-correct call at decision forks (gate block/pass, stop/continue, escalate/proceed) from a JSONL forks file. Returns per-fork `decisionQuality` (0–1), `seniorCorrect`, rationale, and aggregate means. Deterministic baseline by default; optional LLM refinement. `forksPath` is traversal-validated within `QULIB_FORKS_ALLOWED_ROOT` (default: process cwd).
- **Open-core boundary** documented in the README: the tool is fully open and local; calibrated benchmarks + cross-project signal + the hosted service are the gated tier.

### Security

- Decision-scoring path hardening (two adversarial review passes): reject a forks allowed-root of `/` and any symlink resolving to it (path-containment / LFI bypass), and neutralize forged untrusted-block delimiter tokens in fork text before the judge prompt (prompt-injection escape).

---

## [0.10.1] — 2026-06-27

### Fixed

- **Release confidence honesty notes:** Present-but-excluded evidence sources (`not_applicable`, `unknown`, null score) are now narrated before uncollected model sources so `maxListLength` truncation no longer drops notes that name collected sources.

---

## [0.10.0] — 2026-06-13

### Added

- **Per-page coverage heatmap in Markdown reports:** `report.md` now includes a `## Per-page coverage heatmap` section — a sorted table of scanned pages × coverage dimensions (`untested-route`, `a11y`, `console-error`, `broken-link`, `coverage`, `untested-api-endpoint`, `auth-surface`). Each cell shows the worst-severity gap for that page × dimension using an emoji intensity scale (🚨 critical · 🔴 high · 🟠 medium · 🟡 low · `·` none). Rows are sorted worst-first so the pages most in need of attention appear at the top. When no gaps are present the section is omitted entirely (no noise on clean runs). The two pure functions `buildPageHeatmap()` and `renderHeatmapSection()` — plus the `HEATMAP_DIMENSIONS` constant and `DIMENSION_LABELS` map — are exported from `@qulib/core` for programmatic use. Four golden-fixture test cases cover: empty gaps, multi-page mixed severities, a single page with all 7 dimensions populated, and worst-first sort order.

- **`qulib analyze-diff` — structured diff between two analyze_app outputs:** A new `qulib analyze-diff --from <report.json> --to <report.json>` command that compares two serialized `qulib analyze` outputs and produces a structured diff: added findings, removed findings, severity changes, and a confidence score delta. Emits Markdown by default (human-readable, suitable for CI job summaries and PR comments); `--json` emits a schema-valid `AnalyzeDiffResult` for scripted use. `--label-from` and `--label-to` attach human provenance labels to the report. The diff is a pure function of the two inputs — no disk state, no network, no LLM. Reuses the existing `BaselineDelta` schema and `compareBaselines()` logic; no second format is introduced. Golden eval cases added to `npm run eval` (new `analyze-diff` suite). `analyzeRunDiff()`, `formatAnalyzeDiffMarkdown()`, and `loadGapAnalysisFile()` exported from `@qulib/core`.

- **`qulib baseline` CLI — save, list, and compare (headline feature for 0.10):** Exposes the existing file-backed baseline store as a first-class CLI. `qulib baseline save --url <url> --from-report output/report.json` snapshots any `qulib analyze` run; `qulib baseline list --url <url>` shows all saved snapshots newest-first; `qulib baseline compare --url <url>` diffs the two most-recent snapshots and reports per-dimension drift — new gaps, resolved gaps, severity changes, and a confidence delta. Each changed item carries `path`, `category`, and `severity` so CI can attribute regressions to the exact dimension. `--from <id> --to <id>` lets you compare any two snapshots by explicit id. `--json` on all three commands emits machine-readable output for CI pipelines. Baselines are stored under `.qulib-baselines/` (local, gitignored); `--dir` overrides the storage root.

- **Naming convergence — 0.10 non-breaking aliases:** Confidence is the product; naming now converges on that truth without breaking any existing integration. Three legacy MCP tool names predate the `qulib_` prefix convention; they are now aliased under canonical forms: `qulib_analyze_app` (was `analyze_app`), `qulib_explore_auth` (was `explore_auth`), `qulib_detect_auth` (was `detect_auth`). Legacy names keep working unchanged. Two CLI commands gain aliases for integrations that prefer the full concept name: `qulib release-confidence` (alias for `qulib confidence`) and `qulib automation-score` (alias for `qulib score-automation`). All help text for the legacy names is annotated with the canonical form; all canonical help text notes the legacy alias. No deprecation warnings are emitted at runtime (notes in docs only). Removal is planned for 1.0. The `qulib_scaffold_tests` description is corrected: the `playwright` framework option is experimental and not yet implemented (it throws at runtime); the description no longer advertises it as working. The `explorer: 'cypress'` config field description now explicitly states it is not yet implemented and reserved for future use.

### Changed

- **MCP `qulib_scaffold_tests` description:** corrected to not advertise Playwright as a supported scaffold framework. The `cypress-e2e` default remains the only implemented option; `playwright` is now documented as experimental/unreleased.
- **Config schema `explorer` field:** description updated to note that `'cypress'` is reserved for future Cypress-driven exploration and throws at runtime. Always use `'playwright'` in production.

---

## [0.9.0] — 2026-06-10

This release promotes all work merged since v0.8.2 (PRs #92–#113). The headline fix is a broken installed CLI (any `npx @qulib/core` quickstart failed on published v0.8.2); the headline feature is the Release Confidence Layer — qulib can now answer "should we ship?" with a fused, multi-signal verdict.

### Fixed

- **Installed CLI bin shim (PR #109 — headline fix):** `npx @qulib/core analyze` and every other CLI command crashed with `ERR_MODULE_NOT_FOUND` on any published install of v0.8.2. The bin shim was pointing at the TypeScript source (`src/`) and running it via `npx tsx`, but `src/` is excluded from the published tarball and `tsx` is a devDependency. The shim now points at the compiled `dist/cli/index.js` and runs it with plain `node`. A companion fix ensures every packed or published tarball is guaranteed to contain a fresh `dist/` build (via a `prepack` script), and the config loader falls back gracefully when `qulib.config.ts` is not available under plain `node`.
- **CLI default-config fallback (PR #113):** Running `qulib analyze` from any directory without a `qulib.config.ts` file previously crashed with a config-not-found error. The CLI now starts with sensible built-in defaults when no config file is present, so the quickstart (`npx @qulib/core analyze --url https://example.com --ephemeral`) works with zero configuration. An explicit `--config` pointing at a missing file still produces a hard error.
- **`typescript` promoted to a runtime dependency:** `validate-specs.ts` (added in PR #102) imports the TypeScript compiler at module load time to validate generated specs. Because `typescript` was listed as a devDependency, the installed package was missing it and every CLI entry point crashed with `ERR_MODULE_NOT_FOUND` on a fresh install. Moving it to `dependencies` restores the correct runtime behaviour without changing any compile-time semantics.

### Added

- **Release Confidence Layer — `computeReleaseConfidence()` (PRs #95, #96, #97):** A new core function that folds multiple evidence sources (live-app scan, automation maturity, API coverage, CI results, PR metadata) into a single `ReleaseConfidence` output with a `ship` / `caution` / `hold` / `block` verdict. Includes `buildConfidenceInputFromQulib()` to adapt existing qulib outputs into evidence items (auth-required → unknown; blocked → blocking; honesty rules preserved), evidence collectors `ciResultsToEvidence()` and `prMetadataToEvidence()`, and a notquality dogfood example demonstrating a real 76/100 CAUTION verdict from live signals.
- **`qulib_score_confidence` MCP tool (PR #95):** A single MCP call that runs the full confidence pipeline — `analyzeApp` → `computeAutomationMaturity` → `computeApiCoverage` → confidence aggregation — and returns a schema-valid `ReleaseConfidence` with verdict. This is the flagship tool for AI agents that need a single authoritative "should we ship?" answer.
- **`qulib confidence` CLI command (PR #95):** Runs the same confidence pipeline from the command line. `--json` emits the full `ReleaseConfidence` envelope on stdout for CI or scripted use.
- **`qulib scaffold` and `qulib score-automation` CLIs (PR #92):** First-class command-line wrappers for the scaffold and automation-maturity APIs. `scaffold` supports the `cypress-e2e` and `playwright` adapters with `--json` for stdout output; `score-automation` renders `not_applicable` / `unknown` dimensions honestly with an applicable-dimensions-only normalized score.
- **Scaffold dry-run spec validation (PR #102):** `scaffoldTests()` now optionally transpiles every generated spec through the TypeScript compiler before returning it, surfacing generator bugs at scaffold time rather than when a developer first runs the suite. The CLI gains `--validate-specs` to make a validation failure a hard non-zero exit.
- **Reusable GitHub Actions analyze gate (PR #100):** A composite action (`.github/actions/qulib-analyze`) and a reusable workflow (`.github/workflows/qulib-analyze.yml`) that run `qulib analyze --agent-summary`, upload the JSON artifact, write a job summary, and map the gate verdict (`fail` / `warn` / `never`) to a CI exit code. Drop-in CI integration for any repo.
- **Evidence golden eval suite (PR #101):** A new `evidence` eval suite added to `npm run eval` that exercises the CI-results and PR-metadata adapters and the full confidence fusion path through `computeReleaseConfidence`. Closes the eval-coverage gap left after v0.8.2 (doctrine rule 11 — everything ships wrapped in evaluation).
- **Recipe toolshed (PR #93):** Four reusable `NeutralScenario` builders (`auth`, `a11y`, `nav`, `seed`) behind a `RecipeId` enum. `ScaffoldOptions` gains an additive `recipes?: RecipeId[]` parameter with recipe-aware rendering in both the Cypress and Playwright adapters.
- **Baseline monitor (PR #94):** A file-backed baseline store (`save` / `load` / `list` / `delete`) and `compareBaselines()` delta detection that identifies new, resolved, and severity-changed gaps between two snapshots. Full public surface exported from `@qulib/core`.
- **Publish guard (PR #99):** `prepublishOnly` build scripts added to root, `@qulib/core`, and `@qulib/mcp` so a local `npm publish` attempt always builds from a clean state rather than shipping stale or missing `dist/`. The pre-release gate script gains a pack-then-install smoke step that packs core into a tarball, installs it in a fresh directory, and asserts both `qulib --version` and `qulib --help` exit cleanly.

### Changed

- **New public exports from `@qulib/core`:** `computeReleaseConfidence`, `buildConfidenceInputFromQulib`, `ciResultsToEvidence`, `prMetadataToEvidence`, `compareBaselines` and related baseline store helpers, `RecipeId` / `RecipeIdSchema`, and the confidence / views schema types. All additions are additive — existing consumers are unaffected.
- **Multi-tenant eval ledger (PR #98):** Every `evals/ledger.jsonl` entry now carries a `tenantId` (from `TAP_TENANT_ID` env or `'default'`). Pre-existing entries read back as `legacy`.

### Chore

- **Repo hygiene (PR #110):** Removed four broken proposal workflow files (`.github/workflows/proposal-*.yml`) that called reusable workflows in a private repo and had 15/15 startup failures. Updated `CLAUDE.md` version references and `docs/source-map.md` to reflect shipped features.
- **Fresh-clone test reliability (PR #111):** Browser-dependent test suites (`analyze.fixtures.test.ts` and the fixture-server sub-suite in `scaffold.test.ts`) now detect Playwright Chromium availability at runtime and emit a clear skip message when the binary is absent or `PLAYWRIGHT_SKIP=1` is set. Pure-unit tests in those suites remain unconditional. CI coverage is unchanged.
- **Docs truth-up (PR #112):** READMEs for root, `@qulib/core`, and `@qulib/mcp` now accurately describe all seven MCP tools (led by `qulib_score_confidence`), all CLI commands including `scaffold`, `score-automation`, and `confidence`, and the correct quickstart (`npx @qulib/core confidence`). CI snippet refs pinned from `@v1` to `@v0.9.0`.

## [0.8.2] — 2026-06-01

### Added
- **@qulib/core:** repo-first API toolshed — `discoverApiSurface` (tiered, evidence-only discovery across OpenAPI/Swagger specs + Next/Express/Fastify/Hono/Nest routes), `computeApiCoverage` (new `api-test-coverage` dimension; the six existing dimensions rebalanced to sum 1.0; `untested-api-endpoint` gap category), and an `ApiAdapter` for supertest test generation.
- **@qulib/mcp:** `qulib_score_api` — repo → API discovery → contextual coverage score.

### Notes
- Backward-compatible: `computeAutomationMaturity(repo)` without an API surface is unchanged; existing scores are stable.

## [0.7.0] — 2026-05-30

### Added
- **@qulib/core:** `scaffoldTests(url, options?)` — crawls a URL via `analyzeApp`, renders
  `NeutralScenario[]` through the adapter layer, and returns `GeneratedTest[]` + `ProjectConfig`
  (ready-to-write `cypress.config.ts` / `playwright.config.ts` + `package.json` deps +
  support files). Framework: `cypress-e2e` (default) or `playwright`.
- **@qulib/core:** `CypressE2EAdapter.render()` fully implemented — handles all 10 `TestStep`
  action types: `navigate`, `click`, `type`, `assert-visible`, `assert-hidden`, `assert-text`,
  `assert-disabled`, `assert-count`, `wait`, `api-call`.
- **@qulib/mcp:** `qulib_scaffold_tests` tool — accepts `url` + optional `framework` +
  `maxPagesToScan`; returns `generatedTests` (array of `{filename, code, outputPath}`) and
  `projectConfig` so an agent can write the files directly to a repo with no manual test-writing.
- **@qulib/core exports:** `scaffoldTests`, `ScaffoldOptions`, `ScaffoldResult`, `ProjectConfig`
  re-exported from `@qulib/core` root.

## [0.6.0] — 2026-05-27

### Added
- **@qulib/core:** `toAgentSummary(result, policy?)` — a pure, no-I/O helper that projects an `AnalyzeResult` into a small versioned JSON shape (`schemaVersion: 1`) with `gate: 'pass' | 'warn' | 'fail'`, `coverageStatus`, `topRisks`, `recommendedNextChecks`, `honestyNotes`, `costSummary`, and `deterministicFollowUps`. Designed for orchestrators (CI gates, AI agents) that need a single small payload to decide whether a scan is good enough to ship. Conservative defaults — critical gaps, blocked status, or `auth-required` mode never silently pass.
- **@qulib/core CLI:** `qulib analyze --agent-summary` — emits the agent-summary JSON on stdout and writes nothing to disk. Mutually exclusive with `--ephemeral`.
- **@qulib/mcp:** `analyze_app` now accepts `agentSummary: true` to return the compact gate JSON instead of the summary-first envelope. Overrides `includeFullReport`.
- **docs:** `docs/agent-summary-output.md` — public spec for the shape, gate-derivation rules, policy overrides, and the `schemaVersion: 1` stability contract. Also adds the QLIB-001 PRD, implementation chunk plan, and design note.

## [0.5.3] — 2026-05-27

### Fixed
- **@qulib/core:** `detect-auth` no longer derives credential field names from placeholder example values. An email input with `placeholder="you@example.com"` and no `name` attribute previously produced a field name like `"youexamplecom"`; the fallback chain now prefers stable identifiers (`name` → `id` → `autocomplete` → input `type`) and guards placeholder/aria-label fallbacks against values containing `@` or `://`.

### Changed
- Example provider references in docs and tests updated to use notquality.com as the canonical demo target — qulib's own primary test surface.

## [0.5.2] — 2026-05-14

### Fixed
- **@qulib/core:** `detect-auth` now skips click-probe candidates that navigate to a non-login path after click (e.g. a marketing CTA that happens to lead to a sign-up form). Only paths whose post-click URL contains `/login`, `/sign-in`, `/auth`, `/sso`, or `/oauth` are treated as click-to-reveal auth forms. Eliminates false-positive automatable paths from homepage CTA buttons.
- **@qulib/core:** LLM scenario generation now receives each gap's real UUID in the prompt (prefixed `id:xxxx`) instead of a positional counter. Fixes `sourceGapIds` in generated scenarios returning `["1"]`, `["2"]` instead of actual gap UUIDs.

## [0.5.1] — 2026-05-14

### Fixed

- **@qulib/core:** `detect-auth` now probes `[role="button"]` elements in addition to `<button>` tags, and waits up to 5 s for a password field after navigation (was 2 s), so custom SSO providers that navigate to a dedicated login page are correctly detected.
- **@qulib/core:** `explore-auth` now click-probes user-local provider buttons (registered via `qulib auth providers add`) before classifying them as non-automatable OAuth. When clicking reveals a form, the path is returned as `automatable: true` with discovered field names and types.
- **@qulib/core:** `qulib auth login` now accepts `form-multi` paths (3+ fields such as username/password/district) and triggers click-reveal navigation for `user-local` source paths, completing the `qulib auth providers add` → `qulib auth login --auth-path <id>` workflow.

## [0.5.0] — 2026-05-14

### Added

- **PR #30** — local HTML fixtures + deterministic fixture server for offline integration baselines (`packages/core/fixtures/*`, `fixture-server.ts`, `analyze.fixtures.test.ts`).
- **PR #32** — offline CI smoke path using fixtures (`cli-smoke-fixture.ts`) plus a dedicated unit+fixture test job.
- **PR #33** — SKIP semantics now include actionable guidance on non-applicable/unknown automation maturity dimensions, with guidance surfaced in MCP compact summaries.
- **PR #31** — Claude 4 LLM scenario generation hardening: model default update, markdown fence stripping before JSON parse, and `--skip-auth-detection` CLI option.

### Changed

- `smoke-test-cli` CI workflow now runs offline against the local fixture server instead of a live `https://example.com` dependency.
- Core and MCP docs now include copy-paste walkthroughs for public/auth-blocked/authenticated flows, MCP tool mapping, and host env setup/troubleshooting.

### Fixed

- LLM scenario generation no longer fails silently on Claude 4 API keys due to a stale default model and fenced JSON parse path.

### Internal

- v0.5.0 **Runtime QA Intelligence Baseline** — Phase 1 complete.

## [0.4.3] — 2026-05-13

### Fixed

- **@qulib/core:** `qulib analyze` now validates the provided `--auth-storage-state` file **before** crawling. Invalid, missing, wrong-origin, or expired storage state produces an honest `status: 'blocked'` result with `releaseConfidence: 0`, `coverageScore: null`, and a structured `storage-state-invalid` gap explaining how to recover, instead of a misleading `releaseConfidence: 80`-style outcome from crawling 401 pages. The browser is never launched when the file is missing, unreadable, not JSON, or empty — those preflights are pure file checks.
- **@qulib/core:** `validateStorageState` now returns a stable reason code (`missing-file` · `unreadable-file` · `invalid-json` · `no-auth-cookies` · `wrong-origin` · `expired-or-unauthorized` · `unknown`) alongside the human-readable reason, so MCP clients and reports can branch on a fixed enum instead of free-text matching. Origin matching is strict — scheme + host + port must match exactly; subdomain, port, and protocol differences are all rejected.
- **@qulib/core:** `qulib auth login` now refuses to save a storage state when the browser ends the login flow on an origin different from `--base-url` (federated/SSO redirect that never returned to the app). Previously the storage state was saved on the IdP domain with only a soft warning, which caused later `analyze` runs to fail with 401s and (before the validator) misleading release confidence. The new failure message names both the expected and final origins and points the user at `qulib auth init` as the fallback.
- **@qulib/core:** Hardened CLI debug logging — `[qulib] Active config:` now redacts the form-login username as well as the password, and replaces the storage-state file path with `<provided>`. Recovery text in the `auth-block` and `storage-state-invalid` gaps now strips query strings and fragments from echoed URLs so a `?token=…` in `--url` cannot land in `report.md`, `report.json`, or `decision-log.json`.
- **@qulib/core:** New telemetry event `auth.storage-state.validated` (kind only) carrying `{ targetOrigin, valid, reasonCode, storageStateProvided }` — no file path, no cookies, no storage state contents. The existing `scan.blocked` event also carries the `reasonCode` when blocking on storage state validation.

### Changed

- **@qulib/core:** `evaluateStorageStateValidity` and `validateStorageState` now return `StorageStateValidationResult` (`{ valid, reasonCode, reason }`); the old `{ valid, reason }` fields are preserved so existing consumers keep working. A new `preflightStorageStateFile(path)` helper is exported for callers that want a fast file-shape check without launching a browser. `StorageStateInvalidReason` and `StorageStateValidationResult` are exported from `@qulib/core`.
- **@qulib/core:** New `buildStorageStateInvalidGap({ url, reasonCode, reason })` helper exported next to `buildAuthBlockGap`, used by `analyzeApp` and available to embedders building their own report renderers.

### Tests

- **@qulib/core:** Extended `auth-detector.test.ts` to assert every reason code on `evaluateStorageStateValidity` and `preflightStorageStateFile`, including strict-origin cases (`www`-subdomain, http-vs-https, differing port), unparseable final URLs, missing files, invalid JSON, empty storage state (cookies and localStorage both empty), localStorage-only storage state (still valid), and a POSIX-only `unreadable-file` case skipped on Windows/root.
- **@qulib/core:** New `analyze.storage-state-invalid.test.ts` wiring test asserts `analyzeApp` short-circuits to `status: 'blocked'` with `releaseConfidence: 0`, a `storage-state-invalid` gap, a `storage-state-invalid` decision-log entry, and an `auth.storage-state.validated` telemetry event — all without launching Playwright (uses a missing storage state path so the preflight short-circuits).
- **@qulib/core:** Extended `auth-block-gap.test.ts` with a per-reason-code recovery-text assertion for `buildStorageStateInvalidGap`.

### Docs

- **@qulib/core:** README "Scanning authenticated apps" section now documents the storage-state validator, the seven stable reason codes, the strict-origin rule, and the new `auth login` refusal-to-save behavior for federated flows that never return to the app origin.

## [0.4.2] — 2026-05-13

### Fixed

- **@qulib/core:** `qulib --version` now reads from `packages/core/package.json` instead of returning the hardcoded `0.1.0` left over from the initial Commander scaffold.
- **@qulib/core:** Automation maturity scoring no longer awards silent partial credit for absent capabilities. `component-test-ratio` is `not_applicable` when no Cypress is detected (previously defaulted to `50`). `auth-test-coverage` is `not_applicable` when the repo shows no auth routes, auth-named test files, or auth path coverage (previously hard-coded `25`). `test-id-hygiene` is `unknown` when no interactive TSX files were scanned (previously `100`); when applicable, it now scores on the missing-id **ratio** instead of a raw count.
- **@qulib/core:** `analyzeApp` reports now honor `HarnessConfig.outputDir`. Previously the `act` phase hard-coded `<cwd>/output` for `report.json` / `report.md` even when `outputDir` was set, despite the [0.4.0] entry claiming output directory support.
- **@qulib/core:** `qulib auth init` creates the parent directory of `--out` before saving the storage state (parity with `qulib auth login`). Previously a missing intermediate directory failed silently at write time.
- **@qulib/core:** Telemetry events no longer carry full URLs with query strings or fragments. `scan.started`, `phase.observe.started`, and the observe-phase decision log entry pass URLs through `redactUrlForTelemetry`, so secrets embedded in `?token=…` cannot leak via `QULIB_TELEMETRY_STDERR=1`. The exported helper accepts only `http:` and `https:` URLs and emits `protocol://host/pathname` (any `user:pass@` userinfo is stripped from the host). For all other inputs — non-URL strings, `mailto:`, `data:`, `file:`, `javascript:`, and other schemes the WHATWG URL parser accepts but that may carry secret-shaped right-hand sides — it returns the literal string `'[redacted-non-url]'` rather than echoing the input.
- **@qulib/mcp:** MCP server registration version follows the package version instead of being pinned at `0.4.1`.
- **@qulib/mcp:** `analyze_app` compact response replaces the full `repoInventory` (which contained unbounded `testFiles` and `missingTestIds` arrays) with a bounded `repoInventorySummary` of counts + framework verdict. The full `repoInventory` is still returned when `includeFullReport: true`.

### Changed

- **@qulib/core:** `AutomationMaturityDimension` schema gained optional `applicability` (`applicable` | `not_applicable` | `unknown`) and `reason` fields; `AutomationMaturity` gained an optional `scoreFormula` describing the normalization. The overall score is now computed as `round( Σ score·weight / Σ weight )` across applicable dimensions only, so absent or unknown signals cannot drag the headline number down. Changes are additive; existing consumers that don't read the new fields keep working.
- **@qulib/core:** `RepoAnalysis` gained an optional `interactiveTsxFilesScanned` counter that powers the honest test-id hygiene ratio.
- **@qulib/core:** New `resolveReportDir(outputDir?)` helper exported next to `resolveScanStateBaseDir`. When `HarnessConfig.outputDir` is set, both scan state and reports share that directory (state and report file names do not overlap); when unset, reports default to `<cwd>/output` and state defaults to `<cwd>/.scan-state` (legacy behavior).
- **@qulib/core:** New `redactUrlForTelemetry(url)` helper exported from the public API for embedding apps that build their own `TelemetrySink`.

### Tests

- **@qulib/core:** Added `automation-maturity.test.ts` covering the `applicable` / `not_applicable` / `unknown` branches for each dimension and the applicable-only overall normalization.
- **@qulib/core:** Added `cli-version.test.ts` asserting `qulib --version` matches `packages/core/package.json`.
- **@qulib/core:** Added `state-manager.test.ts` covering `resolveReportDir` defaults and the shared-dir contract when `outputDir` is set.
- **@qulib/core:** Added `redact-url.test.ts` covering query/fragment stripping and graceful fallback for non-URL inputs.
- **@qulib/mcp:** Extended `compact-analyze-payload.test.ts` to assert the compact payload never carries the raw `testFiles` or `missingTestIds` arrays and that `includeFullReport: true` still ships the full `repoInventory`.

### Docs

- **@qulib/mcp:** README tools list now documents `qulib_score_automation`, including the `applicability` field on each dimension and the applicable-only normalization. Compact vs full response table updated to call out the new `repoInventorySummary`.
- **@qulib/mcp:** Code comment on the MCP `auth` schemas documents the intentional flat shape vs core's nested `AuthConfigSchema` and the 1:1 translation contract.

## [0.4.1] — 2026-05-13

### Added

- **@qulib/core:** Optional `authOptions` on `DetectedAuth` (each entry is an `AuthPath`); `detectAuth` probes up to four non–IdP `<button>` labels for click-to-reveal username/password flows (and visible `<select>` fields such as District), then restores the login URL between probes.

### Fixed

- **@qulib/core:** `detectAuth` matches OAuth IdP buttons against `BUILT_IN_OAUTH_PROVIDERS` (including Clever, ClassLink, and other built-ins) instead of a short hard-coded list; single-word labels that match a built-in provider name are accepted; SSO-shaped buttons that do not match any built-in pattern are still surfaced as `provider: 'unknown'` in `oauthButtons`.
- **@qulib/core:** Click-to-reveal `authOptions` credential fields now include every visible text/email/password input and `select` (with labels from associated `<label>`, placeholder, aria-label, or name); auth-surface analysis no longer flags “OAuth-only” when `authOptions` includes a `form-login` path (emits a low-severity informational gap instead).

## [0.4.0] — 2026-05-12

### Added

- **@qulib/core:** `LlmProvider` abstraction with `AnthropicProvider` and `createProvider()`; `HarnessConfig` fields `llmProvider`, `llmModel`, `outputDir`, and `scoringWeights`.
- **@qulib/core:** Telemetry hooks (`TelemetrySink`, `emitTelemetry`, `NoopTelemetrySink`) and optional `telemetry` / `telemetrySessionId` on scan artifact options; phase and LLM lifecycle events.
- **@qulib/core:** Repo `framework` detection and `automationMaturity` scoring on `RepoAnalysis`; exports `scanRepo`, `computeAutomationMaturity`, `resolveScanStateBaseDir`.
- **@qulib/mcp:** `qulib_score_automation` tool; structured `QULIB_*` tool errors; optional `QULIB_TELEMETRY_STDERR=1` NDJSON telemetry on stderr; `automationMaturitySummary` in compact `analyze_app` payloads when repo data includes maturity.

### Changed

- **@qulib/core:** `callLLM` delegates to the provider registry; `computeQualityScoreFromGaps` honors optional severity weights (defaults unchanged).
- **@qulib/core:** `StateManager` and decision log paths respect `config.outputDir` (default remains `.scan-state` under cwd).
- **@qulib/mcp:** Migrated to `McpServer` + `registerTool`; server metadata includes description and version aligned with the package.

### Fixed

- **@qulib/mcp:** Deprecated low-level `Server` usage removed in favor of the supported MCP SDK high-level API.

## [0.3.1] — 2026-05-12

### Fixed

- **@qulib/core / @qulib/mcp:** Normalize `bin` paths for reliable npm installs on all platforms ([#21](https://github.com/TapeshN/qulib/pull/21)).

## [0.3.0] — 2026-05-12

### Added

- **@qulib/core:** Cost intelligence for LLM usage (token summaries, budget warnings, deterministic maturity hints, conversion recommendations).
- **@qulib/core:** Auth-wall handling with public-surface analysis, coverage score behavior, and flatter gap reporting for blocked/partial scans.
- **@qulib/mcp:** Stderr progress logger and optional `AnalyzeProgressSink` for `analyze_app`.
- **@qulib/core:** `npm run smoke` script for ephemeral `example.com` analyze.

### Changed

- LLM budget field naming clarified (`llmMaxOutputTokensPerCall` vs legacy `llmTokenBudget`); MCP default responses stay summary-first; cost doctor and docs updates.

### Fixed

- **@qulib/mcp:** Build `@qulib/core` before `tsc`; stricter typing for progress logging.

### Chore

- Live `analyzeApp` integration tests and coverage-score TODO follow-ups.

## [0.2.2] — 2026-05-12

### Added

- **@qulib/core / MCP:** `explore_auth` (multi-path auth exploration, curated + heuristic providers, user-local `~/.qulib/providers.json` registry) ([#15](https://github.com/TapeshN/qulib/pull/15)).

## [0.2.1] — 2026-05-11

### Fixed

- Clear error when Playwright Chromium is not installed; auth detector waits for hydration ([#13](https://github.com/TapeshN/qulib/pull/13)).

## [0.2.0] — 2026-05-11

### Added

- **CLI:** `detect-auth` / auth detection pipeline and **`qulib auth init`** for OAuth/SSO-style flows (storage state capture) ([#10](https://github.com/TapeshN/qulib/pull/10)).
- Manual testing checklist for CLI, auth, and MCP (linked from README).

## [0.1.1] — 2026-05-11

### Fixed

- **Explorer:** Same-site link discovery handles `www` vs apex hostnames ([#8](https://github.com/TapeshN/qulib/pull/8)).

### Chore

- Community onboarding (issue/PR templates, code of conduct, contributing).
- Root `package.json` repository metadata; publish-readiness README and dry-run verification.
