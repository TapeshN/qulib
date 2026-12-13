#!/usr/bin/env node
// Naming convention: qulib_{verb}_{noun}. Existing 3 tools predate this convention and retain their names for backwards compatibility.
//
// TODO(@qulib/mcp): When tool count exceeds ~10, evaluate MCP resource types and
// prompt templates as complementary surfaces. Tool explosion is an MCP anti-pattern.
// Prefer composable tools over one-tool-per-capability.
//
// TODO(@qulib/mcp): Evaluate tool-level permission modeling when MCP spec stabilizes.
// Today: all tools are equally trusted. Future: read-only tools (detect_auth, explore_auth)
// vs. write-capable tools (analyze_app with writeArtifacts) should carry different trust levels.

import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const requirePkg = createRequire(import.meta.url);
const pkg = requirePkg('../package.json') as { version: string };
import {
  analyzeApp,
  detectAuth,
  exploreAuth,
  scanRepo,
  computeAutomationMaturity,
  scaffoldTests,
  discoverApiSurfaceWithRepo,
  computeApiCoverage,
  computeReleaseConfidence,
  buildConfidenceInputFromQulib,
  computeProvenanceScore,
  restrictCallerProvenancePolicy,
  analyzeRunDiff,
  loadGapAnalysisFile,
  detectPromptLeakage,
  scoreBugReport,
  BUG_REPORT_JUDGE_MODEL,
  scoreDecisions,
  loadDecisionForks,
  validateSpecConformance,
  computeBlastRadius,
  HttpUrlSchema,
  CredentialFreeHttpUrlSchema,
  assertCredentialFreeCliUrl,
  isLoopbackUrl,
  isHostConfiguredOllamaBaseUrl,
  sanitizeUrlForOutput,
  sanitizeUrlPathname,
  defaultMcpStorageStateRoot,
  defaultMcpCredentialsRoot,
  resolveMcpCredentialsHandle,
  isOperatorNoEgressEnforced,
  buildMcpBrowserNetworkPolicy,
  parseAllowedFilesystemRootsEnv,
  parseAllowedReportRootsEnv,
  assertHttpUrl,
  QulibProductManifestSchema,
  SpecLayerSchema,
  PriorityLevelSchema,
  inferProductManifestFromRepo,
  compileStandardsCapsule,
  validateArtifactAgainstStandards,
  ARTIFACT_KINDS,
  architectProductSuiteTopology,
  compileCypressCapabilityProfile,
  compileExecutableSpecBundle,
  detectUiArchetypesAndPitfalls,
  discoverAuthenticatedSuite,
  routeAndNormalizeScenario,
  consolidateFeatureSuite,
  benchmarkAndRefineSuite,
  evolveSuiteFromTicketOrBug,
  evaluatePostRunVerdict,
  verifyRedToGreenRemediation,
  CorrectionCategorySchema,
  CorrectionSeveritySchema,
  CorrectionRecordSchema,
  AppendCorrectionInputSchema,
  appendCorrectionRecord,
  readCorrectionLedger,
  MIN_MAX_CORRECTIONS_BYTES,
  TurnTypeSchema,
  compileEvolvableTurnPrompt,
} from '@qulib/core';
import type {
  AnalyzeDiffResult,
  AuthConfig,
  BlastRadiusResult,
  HarnessConfig,
  AnalyzeProgressSink,
  TelemetrySink,
} from '@qulib/core';
import { RecipeIdSchema } from '@qulib/core';
import { z } from 'zod';
import { buildAnalyzeAppMcpPayload } from './analyze-app-mcp-payload.js';
import { resolveJourneyScenarios } from './journey-input.js';
import { log } from './logger.js';
import { intersectFormLoginAuthOrigins } from './auth-origins.js';
import { safeErrorDetail, toolError } from './tool-error.js';
import { computeLlmCostUnits, getJudgeRateLimiter, sessionKey } from './rate-limit.js';
import {
  TAP_TIER_ENV,
  buildEntitlementNotice,
  entitlementBlockedPayload,
  resolveEntitlementContext,
  tierAllows,
} from './entitlements.js';

function stderrTelemetrySink(): TelemetrySink {
  return {
    emit(event) {
      process.stderr.write(`${JSON.stringify(event)}\n`);
    },
  };
}

const telemetrySink: TelemetrySink | undefined =
  process.env.QULIB_TELEMETRY_STDERR === '1' ? stderrTelemetrySink() : undefined;

const mcpProgressLog: AnalyzeProgressSink = {
  info: (message: string) => log.info(message),
  warn: (message: string) => log.warn(message),
  error: (message: string) => log.error(message),
  debug: (message: string) => log.debug(message),
};

// ---------------------------------------------------------------------------
// Naming convergence — 0.10 (non-breaking aliases)
//
// Three legacy tools predate the qulib_ prefix convention:
//   explore_auth → qulib_explore_auth (alias)
//   detect_auth  → qulib_detect_auth  (alias)
//   analyze_app  → qulib_analyze_app  (alias)
//
// The legacy names keep working unchanged. New integrations should prefer the
// qulib_ forms. Both will coexist through 1.0; the legacy names are marked
// "alias" in their descriptions. Removal is planned for 1.0.
// ---------------------------------------------------------------------------

// NOTE: MCP `auth` intentionally NEVER exposes raw primary passwords in any LLM-facing
// tool schema. Form-login credentials are referenced by an opaque host-local
// `credentialsHandle` resolved inside the MCP stdio server from owner-only (chmod 600)
// files under `~/.qulib/credentials/` (or `QULIB_MCP_CREDENTIALS_DIR`).
// Extra auth/session origins supplied in MCP requests are ALWAYS intersected against
// host-owned `QULIB_MCP_ALLOWED_AUTH_ORIGINS` (never expanded via target allowlists);
// untrusted request arguments can select from, never expand, host-approved origins.
export const FormLoginMcpAuthSchema = z.object({
  type: z.literal('form-login'),
  loginUrl: CredentialFreeHttpUrlSchema,
  allowedAuthOrigins: z
    .array(CredentialFreeHttpUrlSchema)
    .max(20)
    .optional()
    .describe(
      'Optional subset of host-approved extra identity-provider origins (must be present in host QULIB_MCP_ALLOWED_AUTH_ORIGINS).'
    ),
  credentialsHandle: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9._-]+$/, 'credentialsHandle must match ^[A-Za-z0-9._-]+$')
    .describe(
      'Opaque local credential handle resolved inside the MCP server from ~/.qulib/credentials/<handle>.json (chmod 600) or QULIB_MCP_CREDENTIALS_DIR.'
    ),
  username: z
    .string()
    .max(512)
    .optional()
    .describe('Optional non-secret username override when not present in the credentials handle file.'),
  usernameSelector: z.string().max(512).optional(),
  passwordSelector: z.string().max(512).optional(),
  submitSelector: z.string().max(512).optional(),
  allowInitialIdpRedirect: z
    .boolean()
    .optional()
    .describe(
      'Optional marker that the login starts with an SSO/OIDC/B2C redirect. It approves no origin and never widens allowedAuthOrigins: the IdP origin must be passed in allowedAuthOrigins, be in host QULIB_MCP_ALLOWED_AUTH_ORIGINS, and be bound in the credential handle. A redirect, frame, or popup to any other origin is refused before credentials are entered.'
    ),
  successUrlContains: z.string().max(512).optional(),
});

export const StorageStateMcpAuthSchema = z.object({
  type: z.literal('storage-state'),
  path: z
    .string()
    .min(1)
    .max(512)
    .describe(
      'Session handle or relative filename inside the authorized MCP session root (~/.qulib/sessions or QULIB_MCP_STORAGE_STATE_DIR).'
    ),
  allowedOrigins: z
    .array(CredentialFreeHttpUrlSchema)
    .max(20)
    .optional()
    .describe(
      'Optional subset of host-approved extra origins permitted in storage state (must be present in host QULIB_MCP_ALLOWED_AUTH_ORIGINS).'
    ),
});

// The Ollama endpoint is host configuration: an MCP caller may only restate the host-configured
// origin (QULIB_OLLAMA_BASE_URL or the loopback default), never pick another port, path or query.
const LoopbackHttpUrlSchema = HttpUrlSchema.refine((u) => isLoopbackUrl(u) && isHostConfiguredOllamaBaseUrl(u), {
  message:
    'llmBaseUrl must be the host-configured loopback Ollama origin (QULIB_OLLAMA_BASE_URL, default http://127.0.0.1:11434) with no path, query or userinfo',
});

export const DEFAULT_HOST_ALLOWED_ANTHROPIC_MODELS = [
  'claude-haiku-4-5-20251001',
  'claude-haiku-4-5',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-6',
] as const;

export const DEFAULT_HOST_MAX_OUTPUT_TOKENS_PER_CALL = 4096;

export function parseHostAllowedAuthOriginsEnv(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const dedicated = env.QULIB_MCP_ALLOWED_AUTH_ORIGINS?.trim();
  if (!dedicated) return new Set();
  const out = new Set<string>();
  for (const token of dedicated.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    out.add(assertHttpUrl(trimmed, 'QULIB_MCP_ALLOWED_AUTH_ORIGINS entry').origin);
  }
  return out;
}

export function resolveAndValidateMcpAnthropicModel(
  requestedModel?: string,
  defaultModel = BUG_REPORT_JUDGE_MODEL,
  env: NodeJS.ProcessEnv = process.env
):
  | { ok: true; model: string }
  | { ok: false; error: { content: [{ type: 'text'; text: string }] } } {
  const effectiveModel = requestedModel?.trim() || defaultModel;
  const allowedModels = resolveHostAllowedAnthropicModels(env);
  if (!allowedModels.has(effectiveModel)) {
    return {
      ok: false,
      error: toolError(
        'QULIB_POLICY_VIOLATION',
        `Anthropic model "${effectiveModel}" is not in host-approved QULIB_MCP_ALLOWED_ANTHROPIC_MODELS.`,
        undefined
      ),
    };
  }
  return { ok: true, model: effectiveModel };
}

export function resolveHostAllowedAnthropicModels(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = env.QULIB_MCP_ALLOWED_ANTHROPIC_MODELS?.trim();
  if (!raw) {
    return new Set(DEFAULT_HOST_ALLOWED_ANTHROPIC_MODELS);
  }
  const parsed = raw
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean);
  return parsed.length > 0 ? new Set(parsed) : new Set(DEFAULT_HOST_ALLOWED_ANTHROPIC_MODELS);
}

export function resolveHostMaxOutputTokensPerCall(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL?.trim();
  if (!raw) return DEFAULT_HOST_MAX_OUTPUT_TOKENS_PER_CALL;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 256) return DEFAULT_HOST_MAX_OUTPUT_TOKENS_PER_CALL;
  return Math.min(32768, Math.floor(parsed));
}

export const AnalyzeInputSchema = z.object({
  url: CredentialFreeHttpUrlSchema,
  maxPagesToScan: z.number().int().min(1).max(50).optional(),
  timeoutMs: z.number().int().positive().max(120000).optional(),
  auth: z.discriminatedUnion('type', [FormLoginMcpAuthSchema, StorageStateMcpAuthSchema]).optional(),
  includeFullReport: z.boolean().optional(),
  agentSummary: z
    .boolean()
    .optional()
    .describe(
      'When true, return only the versioned agent-summary JSON ({ schemaVersion: 1, gate, coverageStatus, topRisks, recommendedNextChecks, honestyNotes, costSummary, deterministicFollowUps }). Use this for CI gates and orchestrators that need a single small payload to decide pass/warn/fail. Overrides includeFullReport.'
    ),
  llmTokenBudget: z.number().int().positive().max(32768).optional(),
  llmMaxOutputTokensPerCall: z.number().int().positive().max(32768).optional(),
  testGenerationLimit: z.number().int().positive().max(50).optional(),
  enableLlmScenarios: z.boolean().optional(),
  readOnlyMode: z
    .boolean()
    .optional()
    .describe(
      'Abort non-GET/HEAD/OPTIONS browser requests during exploration (default true). Setting false requires host operator QULIB_MCP_ALLOW_MUTATIONS=1.'
    ),
  noEgress: z.boolean().optional().describe('Enforce local-only execution (blocks cloud LLM calls and non-loopback endpoints; monotonic with host QULIB_NO_EGRESS).'),
  llmProvider: z.enum(['anthropic', 'ollama']).optional().describe('LLM provider for scenario generation (anthropic | ollama).'),
  llmModel: z.string().max(256).optional().describe('Optional LLM model override (e.g. qwen3.5:9b).'),
  llmBaseUrl: LoopbackHttpUrlSchema.optional().describe('Optional loopback base URL for local Ollama.'),
});

const ScoreAutomationInputSchema = z.object({
  repoPath: z.string().describe('Absolute path to the automation repository on the MCP host filesystem'),
  includeFullDimensions: z
    .boolean()
    .optional()
    .describe('When true, includes all dimension detail. Default false returns top recommendations only.'),
});

/**
 * Checks `absPath` against `QULIB_MCP_ALLOWED_ROOTS` (when configured) and returns the canonical
 * target that was checked, so callers can operate on exactly that path rather than on a
 * caller-supplied alias that could be re-pointed after the check.
 */
function assertWithinConfiguredMcpRoots(absPath: string, label: string): string {
  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(absPath);
  } catch {
    canonicalTarget = resolve(absPath);
  }

  const allowedRoots = parseAllowedFilesystemRootsEnv();
  if (!allowedRoots || allowedRoots.length === 0) return canonicalTarget;

  for (const root of allowedRoots) {
    if (resolve(root) === '/') {
      throw new Error('QULIB_MCP_ALLOWED_ROOTS must not contain filesystem root "/"');
    }
    let canonicalRoot: string;
    try {
      canonicalRoot = realpathSync(root);
    } catch {
      continue;
    }
    if (canonicalRoot === '/') {
      throw new Error('QULIB_MCP_ALLOWED_ROOTS must not resolve to filesystem root "/"');
    }
    if (canonicalTarget === canonicalRoot || canonicalTarget.startsWith(canonicalRoot + sep)) {
      return canonicalTarget;
    }
  }
  throw new Error(`${label} must reside within configured QULIB_MCP_ALLOWED_ROOTS`);
}

/**
 * Test-only seam: runs right after a repoPath is validated, so a test can swap the path at
 * exactly the check/use boundary.
 */
export const __testHooks: { afterRepoPathValidated?: (canonicalRepoPath: string) => void } = {};

/**
 * Scan options for a repository path returned by `validateAbsoluteRepoPath`: the scan is pinned
 * to that canonical directory and refuses to run if it was swapped for a symlink afterwards.
 */
const PINNED_REPO_SCAN = { requireCanonicalRoot: true } as const;

function validateAbsoluteRepoPath(repoPath: string): string {
  const norm = normalize(repoPath.trim());
  if (!norm || norm === '.' || norm.includes('..')) {
    throw new Error('repoPath must be absolute and must not contain path traversal segments');
  }
  if (!isAbsolute(norm)) {
    throw new Error('repoPath must be an absolute path on the MCP host');
  }
  const abs = resolve(norm);
  // Return the canonical directory that passed the root check, never the caller's alias.
  const canonical = assertWithinConfiguredMcpRoots(abs, 'repoPath');
  __testHooks.afterRepoPathValidated?.(canonical);
  return canonical;
}

function willInvokeLlm(opts: {
  enabled: boolean;
  noEgress?: boolean;
  llmProvider?: string;
  requireApiKey?: boolean;
}): boolean {
  if (!opts.enabled) return false;
  // Ollama runs locally (including under QULIB_NO_EGRESS=1) and MUST share the
  // unified judge rate-limiter and concurrency semaphore.
  if (opts.llmProvider === 'ollama') return true;
  if (isOperatorNoEgressEnforced() || opts.noEgress === true) return false;
  if (opts.requireApiKey !== false && !process.env.ANTHROPIC_API_KEY?.trim()) return false;
  return true;
}

const mcpServer = new McpServer(
  {
    name: 'qulib-mcp',
    version: pkg.version,
    description:
      'Qulib QA intelligence platform — gap analysis, auth exploration, and quality scoring for deployed web applications',
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

if (!process.env.ANTHROPIC_API_KEY && process.env.QULIB_NO_EGRESS !== '1' && !process.env.QULIB_OLLAMA_MODEL) {
  process.stderr.write(
    '[qulib] WARN  ANTHROPIC_API_KEY is not set.\n' +
      '              Cloud LLM scenario generation will be skipped — pass llmProvider="ollama" for local inference or run deterministic template checks.\n' +
      '              See: https://github.com/TapeshN/qulib#setup\n'
  );
}

const ExploreAuthToolInputSchema = z.object({
  url: CredentialFreeHttpUrlSchema.describe('Full HTTP(S) URL of the deployed app or login page'),
  timeoutMs: z.number().int().positive().max(120000).optional().describe('Navigation timeout in milliseconds (default 20000, max 120000)'),
});

const DetectAuthToolInputSchema = z.object({
  url: CredentialFreeHttpUrlSchema.describe('Full HTTP(S) URL of the deployed app or login page'),
  timeoutMs: z.number().int().positive().max(120000).optional().describe('Page load timeout in milliseconds (default 15000, max 120000)'),
});

async function handleExploreAuth({
  url,
  timeoutMs,
}: {
  url: string;
  timeoutMs?: number;
}): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    assertCredentialFreeCliUrl(url, 'url');
    log.info(`explore_auth url=${sanitizeUrlForOutput(url)} timeoutMs=${timeoutMs ?? 20000}`);
    const result = await exploreAuth(url, timeoutMs, mcpProgressLog, buildMcpBrowserNetworkPolicy());
    log.info(`explore_auth done authRequired=${result.authRequired} paths=${result.authPaths.length}`);
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`explore_auth failed: ${msg}`);
    return toolError('QULIB_AUTH_EXPLORE_FAILED', msg, safeErrorDetail(err));
  }
}

const EXPLORE_AUTH_DESCRIPTION =
  'Use this BEFORE analyze_app when scanning unfamiliar apps. Returns normalized sign-in paths with per-path requirements (storage-state capture via `qulib auth init` or host-local opaque `credentialsHandle` — never ask for or pass raw passwords in MCP arguments). Combines built-in OAuth/SSO labels, user-local patterns from ~/.qulib/providers.json, and sanitized heuristic controls.';

mcpServer.registerTool(
  'explore_auth',
  {
    description: `${EXPLORE_AUTH_DESCRIPTION} (Alias for new integrations: qulib_explore_auth)`,
    inputSchema: ExploreAuthToolInputSchema,
  },
  handleExploreAuth
);

mcpServer.registerTool(
  'qulib_explore_auth',
  {
    description: `${EXPLORE_AUTH_DESCRIPTION} (Canonical qulib_ form; explore_auth is the legacy alias kept for backwards compatibility.)`,
    inputSchema: ExploreAuthToolInputSchema,
  },
  handleExploreAuth
);

async function handleDetectAuth({
  url,
  timeoutMs,
}: {
  url: string;
  timeoutMs?: number;
}): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    assertCredentialFreeCliUrl(url, 'url');
    log.info(`detect_auth url=${sanitizeUrlForOutput(url)} timeoutMs=${timeoutMs ?? 15000}`);
    const result = await detectAuth(url, timeoutMs, mcpProgressLog, buildMcpBrowserNetworkPolicy());
    const providerSummary =
      result.oauthButtons.length > 0
        ? result.oauthButtons.map((b) => b.provider).join(', ')
        : result.provider ?? 'none';
    log.info(
      `detect_auth done type=${result.type} providers=${providerSummary} automatable=${result.type === 'form-login'}`
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`detect_auth failed: ${msg}`);
    return toolError('QULIB_AUTH_DETECT_FAILED', msg, safeErrorDetail(err));
  }
}

const DETECT_AUTH_DESCRIPTION =
  'Detect the authentication pattern used by a deployed web app. Returns the auth type (form-login, oauth, magic-link, none, or unknown) and a recommendation for how to configure qulib to scan past it.';

mcpServer.registerTool(
  'detect_auth',
  {
    description: `${DETECT_AUTH_DESCRIPTION} (Alias for new integrations: qulib_detect_auth)`,
    inputSchema: DetectAuthToolInputSchema,
  },
  handleDetectAuth
);

mcpServer.registerTool(
  'qulib_detect_auth',
  {
    description: `${DETECT_AUTH_DESCRIPTION} (Canonical qulib_ form; detect_auth is the legacy alias kept for backwards compatibility.)`,
    inputSchema: DetectAuthToolInputSchema,
  },
  handleDetectAuth
);

type AnalyzeInput = z.infer<typeof AnalyzeInputSchema>;

export async function handleAnalyzeApp(
  input: AnalyzeInput,
  extra?: { sessionId?: string }
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  let releaseConcurrency: (() => void) | null = null;
  try {
    if (input.noEgress === false && isOperatorNoEgressEnforced()) {
      return toolError(
        'QULIB_POLICY_VIOLATION',
        'Host operator policy QULIB_NO_EGRESS is active; per-request noEgress=false is not permitted.',
        undefined
      );
    }
    if (
      input.readOnlyMode === false &&
      process.env.QULIB_MCP_ALLOW_MUTATIONS !== '1' &&
      process.env.QULIB_MCP_ALLOW_NON_READONLY !== '1'
    ) {
      return toolError(
        'QULIB_POLICY_VIOLATION',
        'MCP browser exploration enforces readOnlyMode=true by default; host operator must set QULIB_MCP_ALLOW_MUTATIONS=1 to permit readOnlyMode=false.',
        undefined
      );
    }

    // Host-owned form-login mutation opt-in: form-login submits an unsafe POST request
    // and is denied by default unless the host operator opts in (prefer storage-state).
    if (
      input.auth?.type === 'form-login' &&
      process.env.QULIB_MCP_ALLOW_FORM_LOGIN !== '1' &&
      process.env.QULIB_MCP_ALLOW_MUTATIONS !== '1' &&
      process.env.QULIB_MCP_ALLOW_NON_READONLY !== '1'
    ) {
      return toolError(
        'QULIB_POLICY_VIOLATION',
        'MCP form-login performs an unsafe credential POST and is disabled by default in read-only mode. Use pre-captured storage-state auth (`qulib auth init`) or set host QULIB_MCP_ALLOW_FORM_LOGIN=1 (or QULIB_MCP_ALLOW_MUTATIONS=1).',
        undefined
      );
    }

    // Reject credential-bearing target/login URLs before logging or browser navigation
    try {
      assertCredentialFreeCliUrl(input.url, 'url');
      if (input.auth?.type === 'form-login') {
        assertCredentialFreeCliUrl(input.auth.loginUrl, 'auth.loginUrl');
      }
    } catch (err) {
      return toolError(
        'QULIB_INPUT_INVALID',
        err instanceof Error ? err.message : 'Credential-bearing URL is not permitted.',
        undefined
      );
    }

    // Host-owned auth/session origin policy: request arguments may only select from
    // host-approved origins (target origin + QULIB_MCP_ALLOWED_AUTH_ORIGINS).
    const targetOrigin = assertHttpUrl(input.url, 'url').origin;
    const hostAllowedAuthOrigins = parseHostAllowedAuthOriginsEnv();
    let verifiedAuthOrigins: string[] | undefined;

    if (input.auth?.type === 'form-login') {
      const hostChecked = intersectFormLoginAuthOrigins({
        targetOrigin,
        loginUrl: input.auth.loginUrl,
        requested: input.auth.allowedAuthOrigins,
        hostAllowed: hostAllowedAuthOrigins,
      });
      if (!hostChecked.ok) {
        return toolError('QULIB_POLICY_VIOLATION', hostChecked.message, undefined);
      }
      verifiedAuthOrigins = hostChecked.origins;
    } else if (input.auth?.type === 'storage-state') {
      if (input.auth.allowedOrigins && input.auth.allowedOrigins.length > 0) {
        const subset: string[] = [];
        for (const rawOrigin of input.auth.allowedOrigins) {
          const orig = assertHttpUrl(rawOrigin, 'auth.allowedOrigins').origin;
          if (orig !== targetOrigin && !hostAllowedAuthOrigins.has(orig)) {
            return toolError(
              'QULIB_POLICY_VIOLATION',
              `Requested storage-state origin "${orig}" is not in host-owned QULIB_MCP_ALLOWED_AUTH_ORIGINS; untrusted MCP input cannot expand approved session origins.`,
              undefined
            );
          }
          subset.push(orig);
        }
        verifiedAuthOrigins = [...new Set(subset)];
      }
    }

    // Host-owned Anthropic model allowlist & monotonic per-call max output token ceiling
    const effectiveProvider = input.llmProvider ?? 'anthropic';
    const hostMaxOutputTokens = resolveHostMaxOutputTokensPerCall();
    const requestedMaxOutputTokens = Math.max(
      input.llmMaxOutputTokensPerCall ?? 0,
      input.llmTokenBudget ?? 0
    );
    if (requestedMaxOutputTokens > hostMaxOutputTokens) {
      return toolError(
        'QULIB_POLICY_VIOLATION',
        `Requested max output tokens (${requestedMaxOutputTokens}) exceeds host ceiling QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL (${hostMaxOutputTokens}).`,
        undefined
      );
    }
    if (
      effectiveProvider === 'anthropic' &&
      (input.llmModel ||
        (input.enableLlmScenarios !== false && !isOperatorNoEgressEnforced() && input.noEgress !== true))
    ) {
      const modelCheck = resolveAndValidateMcpAnthropicModel(input.llmModel);
      if (!modelCheck.ok) return modelCheck.error;
    }

    const effectiveMaxOutputTokens = Math.min(
      hostMaxOutputTokens,
      input.llmMaxOutputTokensPerCall ?? input.llmTokenBudget ?? hostMaxOutputTokens
    );

    if (
      willInvokeLlm({
        enabled: input.enableLlmScenarios !== false,
        noEgress: input.noEgress,
        llmProvider: input.llmProvider,
      })
    ) {
      const costUnits = computeLlmCostUnits({
        calls: 1,
        maxOutputTokens: effectiveMaxOutputTokens,
        provider: effectiveProvider,
        model: input.llmModel,
      });
      const limited = enforceJudgeRateLimit('qulib_analyze_app', extra, costUnits);
      if (limited) return limited;
      releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
      if (!releaseConcurrency) {
        return toolError(
          'QULIB_RATE_LIMITED',
          'Maximum concurrent LLM operations reached. Retry shortly.'
        );
      }
    }

    const successIndicator =
      input.auth?.type === 'form-login' &&
      input.auth.successUrlContains !== undefined &&
      input.auth.successUrlContains !== ''
        ? { urlContains: input.auth.successUrlContains }
        : {};

    let resolvedFormCredentials:
      | { username: string; password: string; allowedOrigins: string[] }
      | undefined;
    if (input.auth?.type === 'form-login') {
      // Origin binding is decided by intersectFormLoginAuthOrigins below (target, login and
      // requested origins must all be bound), so every refusal is one typed policy error.
      resolvedFormCredentials = await resolveMcpCredentialsHandle(input.auth.credentialsHandle, {
        credentialsDir: defaultMcpCredentialsRoot(),
        usernameOverride: input.auth.username,
      });
      const bound = intersectFormLoginAuthOrigins({
        targetOrigin,
        loginUrl: input.auth.loginUrl,
        requested: input.auth.allowedAuthOrigins,
        hostAllowed: hostAllowedAuthOrigins,
        handleBound: new Set(resolvedFormCredentials.allowedOrigins),
      });
      if (!bound.ok) {
        return toolError('QULIB_POLICY_VIOLATION', bound.message, undefined);
      }
      verifiedAuthOrigins = bound.origins;
    }

    const authConfig =
      input.auth?.type === 'form-login'
        ? {
            type: 'form-login' as const,
            loginUrl: input.auth.loginUrl,
            ...(verifiedAuthOrigins && verifiedAuthOrigins.length > 0 && { allowedAuthOrigins: verifiedAuthOrigins }),
            credentials: {
              username: resolvedFormCredentials!.username,
              password: resolvedFormCredentials!.password,
            },
            ...(input.auth.allowInitialIdpRedirect === true &&
            verifiedAuthOrigins &&
            verifiedAuthOrigins.length > 0
              ? { allowInitialIdpRedirect: true }
              : {}),
            selectors: {
              ...(input.auth.usernameSelector ? { username: input.auth.usernameSelector } : {}),
              ...(input.auth.passwordSelector ? { password: input.auth.passwordSelector } : {}),
              ...(input.auth.submitSelector ? { submit: input.auth.submitSelector } : {}),
            },
            successIndicator,
          }
        : input.auth?.type === 'storage-state'
          ? {
              type: 'storage-state' as const,
              path: input.auth.path,
              allowedRootDir: defaultMcpStorageStateRoot(),
              requireOwnerOnly: true,
              strictAllEntriesApproved: true,
              // A caller-named handle must never send a parent-domain cookie to a caller-chosen sibling.
              requireExactCookieHosts: true,
              ...(verifiedAuthOrigins && { allowedOrigins: verifiedAuthOrigins }),
            }
          : undefined;

    const harnessConfig: HarnessConfig = {
      maxPagesToScan: input.maxPagesToScan ?? 10,
      maxDepth: 3,
      minPagesForConfidence: 3,
      timeoutMs: input.timeoutMs ?? 30000,
      retryCount: 0,
      llmTokenBudget: effectiveMaxOutputTokens,
      llmMaxOutputTokensPerCall: effectiveMaxOutputTokens,
      testGenerationLimit: input.testGenerationLimit ?? 5,
      enableLlmScenarios: input.enableLlmScenarios !== false,
      readOnlyMode: input.readOnlyMode ?? true,
      requireHumanReview: false,
      failOnConsoleError: false,
      explorer: 'playwright',
      defaultAdapter: 'playwright',
      adapters: ['playwright'],
      networkPolicy: buildMcpBrowserNetworkPolicy(),
      ...(authConfig && { auth: authConfig }),
      ...(input.noEgress !== undefined && { noEgress: input.noEgress }),
      ...(input.llmProvider && { llmProvider: input.llmProvider }),
      ...(input.llmModel && { llmModel: input.llmModel }),
      ...(input.llmBaseUrl && { llmBaseUrl: input.llmBaseUrl }),
    };

    const result = await analyzeApp({
      url: input.url,
      writeArtifacts: false,
      config: harnessConfig,
      progressLog: mcpProgressLog,
      telemetry: telemetrySink,
    });

    const payload = buildAnalyzeAppMcpPayload(result, {
      includeFullReport: input.includeFullReport,
      agentSummary: input.agentSummary,
    });

    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('Credential handle origin mismatch') ||
      msg.includes('Refusing credential') ||
      msg.includes('Security violation:')
    ) {
      return toolError('QULIB_POLICY_VIOLATION', msg, undefined);
    }
    if (
      msg.includes('credentialsHandle') ||
      msg.includes('Credential handle') ||
      msg.includes('credentials handle file')
    ) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`analyze_app failed: ${msg}`);
    return toolError('QULIB_SCAN_FAILED', msg, safeErrorDetail(err));
  } finally {
    releaseConcurrency?.();
  }
}

const ANALYZE_APP_DESCRIPTION =
  'Analyze a deployed web app for quality gaps. Default response is summary-first (top gaps, cost summary, next checks). Set includeFullReport for the full gapAnalysis. Set agentSummary for the compact gate-decision payload (pass/warn/fail with honesty notes) — use this when calling from a CI gate or orchestrator. Optional llmMaxOutputTokensPerCall / llmTokenBudget (legacy), testGenerationLimit, enableLlmScenarios align with @qulib/core HarnessConfig.';

mcpServer.registerTool(
  'analyze_app',
  {
    description: `${ANALYZE_APP_DESCRIPTION} (Alias for new integrations: qulib_analyze_app)`,
    inputSchema: AnalyzeInputSchema,
  },
  handleAnalyzeApp
);

mcpServer.registerTool(
  'qulib_analyze_app',
  {
    description: `${ANALYZE_APP_DESCRIPTION} (Canonical qulib_ form; analyze_app is the legacy alias kept for backwards compatibility.)`,
    inputSchema: AnalyzeInputSchema,
  },
  handleAnalyzeApp
);

mcpServer.registerTool(
  'qulib_score_automation',
  {
    description:
      'Score an automation repository for QA maturity across six dimensions: test coverage breadth, framework adoption, test-id hygiene, CI integration, auth test coverage, and component test ratio. Returns an overall score (0–100), maturity level (L1–L5), and prioritized recommendations.',
    inputSchema: ScoreAutomationInputSchema,
  },
  async ({ repoPath, includeFullDimensions }) => {
    try {
      // Security: repoPath is an absolute path on the MCP host. We validate it is absolute
      // and does not contain path traversal sequences. The MCP host is responsible for ensuring
      // the path is within an allowed directory. We do not enforce a sandbox here — that is a
      // host-level concern.
      const abs = validateAbsoluteRepoPath(repoPath);
      log.info(`qulib_score_automation repoPath=${abs}`);
      const repo = await scanRepo(abs, PINNED_REPO_SCAN);
      const maturity = repo.automationMaturity ?? computeAutomationMaturity(repo);
      const payload =
        includeFullDimensions === true
          ? maturity
          : {
              overallScore: maturity.overallScore,
              level: maturity.level,
              label: maturity.label,
              topRecommendations: maturity.topRecommendations,
              repoPath: maturity.repoPath,
              computedAt: maturity.computedAt,
              ...(maturity.truncated ? { truncated: maturity.truncated, omittedCount: maturity.omittedCount } : {}),
              ...(maturity.scanWarnings ? { scanWarnings: maturity.scanWarnings } : {}),
            };
      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('repoPath must')) {
        return toolError('QULIB_INPUT_INVALID', msg, undefined);
      }
      log.error(`qulib_score_automation failed: ${msg}`);
      return toolError('QULIB_REPO_SCORE_FAILED', msg, safeErrorDetail(err));
    }
  }
);

/** Recipe ids are de-duplicated before expansion; this only bounds the request payload. */
const MAX_SCAFFOLD_RECIPE_IDS = 32;

const ScaffoldTestsInputSchema = z.object({
  url: CredentialFreeHttpUrlSchema.describe('HTTP(S) URL of the deployed web app to scaffold tests for'),
  framework: z
    .enum(['cypress-e2e', 'playwright'])
    .optional()
    .describe('Test framework to generate. Both cypress-e2e (default) and playwright are fully implemented and produce a real, compilable spec + project config.'),
  maxPagesToScan: z
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .describe('Max pages to crawl when running analyze_app internally. Default: 10'),
  recipes: z
    .array(RecipeIdSchema)
    .max(MAX_SCAFFOLD_RECIPE_IDS)
    .optional()
    .describe(
      'Optional list of reusable test-pattern recipes to append to the scaffold. ' +
        'Each recipe adds field-proven E2E scenarios: ' +
        '"auth" = login/empty-submit/invalid-credentials/protected-route flows; ' +
        '"a11y" = heading/landmark/title/unlabeled-image accessibility checks; ' +
        '"nav" = deep-link/browser-back/404 handling; ' +
        '"seed" = POST data-seeding/state-reset helpers; ' +
        '"forms" = special-character escaping and keyboard Enter submission; ' +
        '"rbac" = anonymous admin UI and protected API 401/403/404 boundary guards; ' +
        '"api-health" = liveness probe and unknown-route non-5xx resilience. ' +
        'Recipe scenarios are APPENDED to crawl-derived scenarios — they never replace them. ' +
        'Example: ["auth", "a11y"] adds 6 ready-to-run test scenarios.'
    ),
  journeys: z
    .array(z.record(z.string(), z.unknown()))
    .max(25)
    .optional()
    .describe(
      'Optional list of pre-recorded user journeys to scaffold tests from INSTEAD of crawling the URL. ' +
        'Each entry is auto-detected as one of two shapes: ' +
        '(1) a Chrome DevTools Recorder export — export a flow from Chrome DevTools > Recorder panel > ' +
        '"Export as JSON", an object with "title" and a "steps" array of typed steps (navigate, click, ' +
        'change, keyDown, doubleClick, hover, scroll, waitForElement, waitForExpression, setViewport, ...); ' +
        'or (2) an already-shaped qulib NeutralScenario ({ id, title, steps: [{ action, ... }], ... }). ' +
        'Recorder selector fallback chains are resolved preferring aria/text selectors over brittle css/xpath. ' +
        'When journeys is non-empty, the URL is NOT crawled — scenarios come entirely from these journeys ' +
        '(plus any requested recipes, which are still appended).'
    ),
});

export async function handleScaffoldTests(
  {
    url,
    framework,
    maxPagesToScan,
    recipes,
    journeys,
  }: z.infer<typeof ScaffoldTestsInputSchema>,
  extra?: { sessionId?: string }
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  const entitlementCtx = resolveEntitlementContext();
  if (!tierAllows(entitlementCtx.tier, 'scaffold_tests')) {
    const notice = buildEntitlementNotice(entitlementCtx, 'scaffold_tests');
    log.warn(`qulib_scaffold_tests entitlement-blocked tier=${entitlementCtx.tier}`);
    return {
      content: [{ type: 'text', text: JSON.stringify(entitlementBlockedPayload(notice), null, 2) }],
    };
  }

  try {
    assertCredentialFreeCliUrl(url, 'url');
  } catch (err) {
    return toolError(
      'QULIB_INPUT_INVALID',
      err instanceof Error ? err.message : 'Credential-bearing URL is not permitted.',
      undefined
    );
  }

  let journeyScenarios: ReturnType<typeof resolveJourneyScenarios> | undefined;
  if (journeys && journeys.length > 0) {
    try {
      journeyScenarios = resolveJourneyScenarios(journeys);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.warn(`qulib_scaffold_tests invalid journeys input: ${msg}`);
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
  }

  const hostMaxOutputTokens = resolveHostMaxOutputTokensPerCall();
  const scaffoldMaxOutputTokens = Math.min(4096, hostMaxOutputTokens);

  let releaseConcurrency: (() => void) | null = null;
  if (!journeyScenarios && !isOperatorNoEgressEnforced()) {
    const modelCheck = resolveAndValidateMcpAnthropicModel(undefined);
    if (!modelCheck.ok) return modelCheck.error;
    if (willInvokeLlm({ enabled: true })) {
      const costUnits = computeLlmCostUnits({
        calls: 1,
        maxOutputTokens: scaffoldMaxOutputTokens,
        provider: 'anthropic',
        model: modelCheck.model,
      });
      const limited = enforceJudgeRateLimit('qulib_scaffold_tests', extra, costUnits);
      if (limited) return limited;
      releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
      if (!releaseConcurrency) {
        return toolError(
          'QULIB_RATE_LIMITED',
          'Maximum concurrent LLM operations reached. Retry shortly.'
        );
      }
    }
  }

  try {
    const recipesLog = recipes && recipes.length > 0 ? ` recipes=[${recipes.join(',')}]` : '';
    const journeysLog = journeyScenarios ? ` journeys=${journeyScenarios.scenarios.length}` : '';
    log.info(`qulib_scaffold_tests url=${sanitizeUrlForOutput(url)} framework=${framework ?? 'cypress-e2e'} maxPagesToScan=${maxPagesToScan ?? 10}${recipesLog}${journeysLog}`);
    const result = await scaffoldTests(url, {
      framework: framework ?? 'cypress-e2e',
      maxPagesToScan: maxPagesToScan ?? 10,
      llmMaxOutputTokensPerCall: scaffoldMaxOutputTokens,
      progressLog: mcpProgressLog,
      telemetry: telemetrySink,
      networkPolicy: buildMcpBrowserNetworkPolicy(),
      ...(recipes && recipes.length > 0 && { recipes }),
      ...(journeyScenarios && { scenarios: journeyScenarios.scenarios }),
    });
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              url: result.url,
              framework: result.framework,
              scenarioCount: result.scenarios.length,
              testCount: result.generatedTests.length,
              generatedTests: result.generatedTests,
              projectConfig: result.projectConfig,
              ...(journeyScenarios && journeyScenarios.warnings.length > 0 && { journeyWarnings: journeyScenarios.warnings }),
              // journeys[] entries that produced zero convertible steps — deliberately
              // NEVER folded into scenarioCount/testCount (a useless stub is not a
              // successful conversion). Distinct field so a caller reading
              // testCount:N as "N real tests" is never misled by a silent stub.
              ...(journeyScenarios && journeyScenarios.rejectedJourneys.length > 0 && { rejectedJourneys: journeyScenarios.rejectedJourneys }),
            },
            null,
            2
          ),
        },
      ],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`qulib_scaffold_tests failed: ${msg}`);
    return toolError('QULIB_SCAFFOLD_FAILED', msg, safeErrorDetail(err));
  } finally {
    releaseConcurrency?.();
  }
}

mcpServer.registerTool(
  'qulib_scaffold_tests',
  {
    description:
      'Generate a ready-to-run test scaffold for a deployed web app. Crawls the URL, identifies quality gaps and user flows, then produces framework-specific test files plus the project config and package.json deps. Returns generatedTests (array of {filename, code, outputPath}) and projectConfig so an agent can write the files directly to a repo without any manual test-writing. Supported frameworks: cypress-e2e (default) and playwright — both fully implemented (real generated specs, project config, and dry-run TypeScript compile validation). Optionally pass recipes (e.g. ["auth","a11y"]) to append field-proven E2E test patterns for common flows — auth adds login/logout/protected-route tests, a11y adds heading/landmark/title checks, nav adds deep-link/404 tests, seed adds state-reset helpers. Optionally pass journeys — pre-recorded user flows (Chrome DevTools Recorder JSON exports, or already-shaped qulib scenarios) — to scaffold from those instead of crawling; format is auto-detected per entry.',
    inputSchema: ScaffoldTestsInputSchema,
  },
  handleScaffoldTests
);

const ScoreApiInputSchema = z.object({
  repoPath: z.string().describe('Absolute path to the repository on the MCP host filesystem'),
  enableTier3: z
    .boolean()
    .optional()
    .describe(
      'Enable Tier3 heuristic discovery (currently: tRPC router definitions). Default false. Tier1=OpenAPI specs, Tier2=framework routes (Next.js, Express, Fastify, NestJS), Tier3=heuristic.'
    ),
  includeEndpointDetail: z
    .boolean()
    .optional()
    .describe('When true, includes per-endpoint coverage detail in the response. Default false.'),
});

export async function handleScoreApi({
  repoPath,
  enableTier3,
  includeEndpointDetail,
}: z.infer<typeof ScoreApiInputSchema>): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const abs = validateAbsoluteRepoPath(repoPath);
    log.info(`qulib_score_api repoPath=${abs} enableTier3=${enableTier3 ?? false}`);

    const repo = await scanRepo(abs, PINNED_REPO_SCAN);
    const apiSurfaceResult = await discoverApiSurfaceWithRepo(abs, repo, {
      enableTier3: enableTier3 ?? false,
      budgets: PINNED_REPO_SCAN,
    });

    const coverageResult = computeApiCoverage(repo, apiSurfaceResult);

    const payload: Record<string, unknown> = {
      repoPath: abs,
      computedAt: new Date().toISOString(),
      endpointsDiscovered: apiSurfaceResult.endpoints.length,
      openApiSpecsFound: apiSurfaceResult.openApiSpecsFound,
      tier3Enabled: apiSurfaceResult.tier3Enabled,
      dimension: coverageResult.dimension,
      untestedHighSeverityCount: coverageResult.untestedHighSeverityCount,
      untestedMediumSeverityCount: coverageResult.untestedMediumSeverityCount,
      ...(apiSurfaceResult.truncated || repo.truncated
        ? {
            truncated: true,
            omittedCount: (apiSurfaceResult.omittedCount ?? 0) + (repo.omittedCount ?? 0),
          }
        : {}),
      ...(apiSurfaceResult.scanWarnings || repo.scanWarnings
        ? {
            scanWarnings: [
              ...new Set([...(apiSurfaceResult.scanWarnings ?? []), ...(repo.scanWarnings ?? [])]),
            ],
          }
        : {}),
    };

    if (includeEndpointDetail === true) {
      payload['endpointCoverage'] = coverageResult.endpointCoverage;
    }

    log.info(
      `qulib_score_api done endpoints=${apiSurfaceResult.endpoints.length} score=${coverageResult.dimension.score} applicability=${coverageResult.dimension.applicability ?? 'applicable'}`
    );

    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('repoPath must')) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_score_api failed: ${msg}`);
    return toolError('QULIB_API_SCORE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_score_api',
  {
    description:
      'Discover API endpoints in a repository and score their test coverage. Returns an api-test-coverage dimension score (0–100) with per-endpoint contextual evidence — which endpoints are covered by tests and which are not. Discovery is evidence-only: Tier1=OpenAPI/Swagger specs, Tier2=framework routes (Next.js App-Router route.ts exports, Pages API routes, Express, Fastify, Hono, NestJS decorators), Tier3=heuristic opt-in (tRPC). Never fabricates endpoints. Returns "not_applicable" when no API endpoints are found.',
    inputSchema: ScoreApiInputSchema,
  },
  handleScoreApi
);

// ---------------------------------------------------------------------------
// qulib_score_confidence — P3 Release Confidence Aggregator
// Composes existing collectors (analyze_app, qulib_score_automation,
// qulib_score_api) into one fused Release Confidence verdict. Honors the
// tool-explosion guardrail by composing, not fanning out (index.ts lines 4–10).
// ---------------------------------------------------------------------------

export const ScoreConfidenceInputSchema = z.object({
  url: CredentialFreeHttpUrlSchema.optional().describe('HTTP(S) URL of the deployed app to analyze (runs analyze_app if provided)'),
  repoPath: z
    .string()
    .optional()
    .describe('Absolute path to the repository (runs qulib_score_automation + qulib_score_api if provided)'),
  includeViews: z
    .object({
      replay: z.boolean().optional().describe('Include the Replay provenance trace in the response'),
      provenance: z.boolean().optional().describe('Include the Provenance WSR block in the response'),
    })
    .optional()
    .describe('Optional projection flags — which views to include beyond the Release Confidence view'),
  subject: z
    .object({
      kind: z.enum(['release', 'pr', 'deploy', 'app', 'repo']).optional(),
      ref: z.string().max(512).optional(),
      tenantId: z.string().max(128).optional(),
    })
    .optional()
    .describe('Subject metadata for the confidence verdict; defaults are inferred from url/repoPath'),
  changeTypes: z
    .array(
      z.enum([
        'refactor',
        'new-export',
        'artifact-reader',
        'config-change',
        'dependency-bump',
        'test-addition',
        'unknown',
      ])
    )
    .max(20)
    .optional()
    .describe('Change types in this release — drives witness-coverage gap analysis (max 20)'),
  provenancePolicy: z
    .object({
      wsrShipThreshold: z.number().min(0).max(1).optional(),
      staleAfterSeconds: z.number().positive().optional(),
      freshThresholdSeconds: z.number().positive().optional(),
    })
    .optional()
    .describe('Provenance rubric policy overrides (WSR ship threshold, TTL decay)'),
  diffRef: z
    .string()
    .optional()
    .describe('Optional git diff ref (e.g. "origin/main" or "HEAD~1") to prioritize crawling PR-affected routes and verify blast-radius test coverage when repoPath is set'),
});

mcpServer.registerTool(
  'qulib_score_confidence',
  {
    description:
      'Compute a fused Release Confidence verdict by composing qulib evidence collectors. ' +
      'Given a URL and/or repo path, runs analyze_app / qulib_score_automation / qulib_score_api as applicable, ' +
      'then fuses the signals into one verdict (ship | caution | hold | block) with a 0–100 confidence score, ' +
      'L1–L5 level, per-source contributions, honesty notes for any excluded/unknown source, and recommended next checks. ' +
      'Returns the Release Confidence view. Pass includeViews.replay for the full provenance trace; includeViews.provenance for WSR grading.',
    inputSchema: ScoreConfidenceInputSchema,
  },
  async ({ url, repoPath, includeViews, subject, changeTypes, provenancePolicy, diffRef }) => {
    try {
      if (url) {
        try {
          assertCredentialFreeCliUrl(url, 'url');
        } catch (err) {
          return toolError(
            'QULIB_INPUT_INVALID',
            err instanceof Error ? err.message : 'Credential-bearing URL is not permitted.',
            undefined
          );
        }
      }
      const safeUrlRef = url ? sanitizeUrlForOutput(url) : undefined;
      // Server-derived identity of what the collectors actually observe. Execution receipts
      // are bound to this, never to caller-supplied labels (which stay unverified).
      const collectedSubject = {
        kind: (url && repoPath ? 'release' : url ? 'app' : 'repo') as 'release' | 'app' | 'repo',
        ref: safeUrlRef ?? repoPath ?? 'unknown',
        tenantId: 'default',
      };
      const subjectRef = subject?.ref ?? collectedSubject.ref;
      const subjectKind = subject?.kind ?? collectedSubject.kind;
      const tenantId = subject?.tenantId ?? collectedSubject.tenantId;
      const confidenceSubject = { kind: subjectKind, ref: subjectRef, tenantId };
      const callerSubjectVerified =
        confidenceSubject.kind === collectedSubject.kind &&
        confidenceSubject.ref === collectedSubject.ref &&
        confidenceSubject.tenantId === collectedSubject.tenantId;

      // Collect evidence from whichever collectors apply.
      let analyzeResult: Awaited<ReturnType<typeof analyzeApp>> | undefined;
      let maturityResult: Awaited<ReturnType<typeof computeAutomationMaturity>> | undefined;
      let apiCoverageResult: Awaited<ReturnType<typeof computeApiCoverage>> | undefined;
      let blastRadiusResult: BlastRadiusResult | undefined;

      if (repoPath) {
        const abs = validateAbsoluteRepoPath(repoPath);
        log.info(`qulib_score_confidence: running qulib_score_automation + qulib_score_api repoPath=${abs}`);
        const repo = await scanRepo(abs, PINNED_REPO_SCAN);
        maturityResult = repo.automationMaturity ?? computeAutomationMaturity(repo);
        const apiSurface = await discoverApiSurfaceWithRepo(abs, repo, {
          enableTier3: false,
          budgets: PINNED_REPO_SCAN,
        });
        apiCoverageResult = computeApiCoverage(repo, apiSurface);
        if (diffRef) {
          blastRadiusResult = await computeBlastRadius(abs, {
            diffRef,
            repoAnalysis: repo,
            apiSurface,
            budgets: PINNED_REPO_SCAN,
          });
        }
      }

      if (url) {
        log.info(`qulib_score_confidence: running analyze_app url=${sanitizeUrlForOutput(url)}`);
        const harnessConfig: HarnessConfig = {
          maxPagesToScan: 10,
          maxDepth: 3,
          minPagesForConfidence: 3,
          timeoutMs: 30000,
          retryCount: 0,
          llmTokenBudget: 4096,
          testGenerationLimit: 5,
          enableLlmScenarios: false,
          readOnlyMode: true,
          requireHumanReview: false,
          failOnConsoleError: false,
          explorer: 'playwright',
          defaultAdapter: 'playwright',
          adapters: ['playwright'],
          networkPolicy: buildMcpBrowserNetworkPolicy(),
          ...(blastRadiusResult && blastRadiusResult.affectedRoutes.length > 0
            ? { priorityPaths: blastRadiusResult.affectedRoutes }
            : {}),
        };
        analyzeResult = await analyzeApp({
          url,
          writeArtifacts: false,
          config: harnessConfig,
          progressLog: mcpProgressLog,
          telemetry: telemetrySink,
        });
      }

      // Build the evidence bundle from qulib's own collectors.
      const confidenceInput = buildConfidenceInputFromQulib({
        analyze: analyzeResult,
        maturity: maturityResult,
        apiCoverage: apiCoverageResult,
        blastRadius: blastRadiusResult,
        subject: confidenceSubject,
        receiptSubject: collectedSubject,
      });

      // Run the pure scorer.
      const rc = computeReleaseConfidence(confidenceInput);

      // Build the response payload (Release Confidence view is always included).
      const payload: Record<string, unknown> = {
        releaseConfidence: rc,
        subjectBinding: {
          collectedTarget: collectedSubject,
          callerSubjectVerified,
          note: callerSubjectVerified
            ? 'Evidence receipts are bound to the collected target.'
            : 'Caller-supplied subject differs from the collected target; receipts are bound to the collected target only, so evidence is not witnessed for the caller subject.',
        },
      };

      if (includeViews?.replay) {
        const { buildReplay } = await import('@qulib/core');
        payload['replay'] = buildReplay(confidenceInput, rc);
      }

      if (includeViews?.provenance) {
        const restricted = restrictCallerProvenancePolicy(provenancePolicy);
        payload['provenance'] = computeProvenanceScore(
          {
            subject: confidenceSubject,
            evidence: confidenceInput.evidence,
            policy: restricted.policy,
            changeTypes,
          },
          rc.computedAt,
          { requireReceipts: true }
        );
        if (restricted.warnings.length > 0) payload['provenancePolicyWarnings'] = restricted.warnings;
      }

      log.info(
        `qulib_score_confidence done verdict=${rc.verdict} confidenceScore=${rc.confidenceScore ?? 'null'} ` +
        `level=${rc.level} evidenceSources=${confidenceInput.evidence.length}`
      );

      return {
        content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('repoPath must')) {
        return toolError('QULIB_INPUT_INVALID', msg, undefined);
      }
      log.error(`qulib_score_confidence failed: ${msg}`);
      return toolError('QULIB_CONFIDENCE_FAILED', msg, safeErrorDetail(err));
    }
  }
);

// ---------------------------------------------------------------------------
// qulib_score_provenance — deterministic WSR grading (P0-2 differentiator)
// Grades whether release evidence is WITNESSED or merely CLAIMED.
// ---------------------------------------------------------------------------

const MAX_PROVENANCE_PAYLOAD_BYTES = 256 * 1024;

export const ScoreProvenanceInputSchema = z.object({
  evidence: z
    .array(
      z.object({
        source: z.enum([
          'live-app-quality',
          'accessibility',
          'crawl-coverage',
          'test-automation',
          'api-coverage',
          'ci-results',
          'deploy-metadata',
          'error-telemetry',
          'feature-flags',
          'doc-health',
          'human-approval',
          'agent-evidence',
        ]),
        score: z.number().min(0).max(100).nullable(),
        weight: z.number().min(0).max(1),
        applicability: z.enum(['applicable', 'not_applicable', 'unknown']).optional(),
        blocking: z.boolean().optional(),
        evidence: z.array(z.string().max(1000)).max(50),
        recommendations: z.array(z.string().max(1000)).max(50).optional(),
        reason: z.string().max(2000).optional(),
        collectedAt: z.string().datetime(),
        collector: z.object({
          tool: z.string().max(256),
          inputRef: z.string().max(1024).optional(),
          durationMs: z.number().optional(),
          receipt: z.string().max(256).optional(),
        }),
      })
    )
    .min(1)
    .max(100)
    .describe('Evidence bundle to grade (1–100 items) — same shape as Release Confidence evidence items'),
  subject: z
    .object({
      kind: z.enum(['release', 'pr', 'deploy', 'app', 'repo']).default('release'),
      ref: z.string().max(512),
      tenantId: z.string().max(128).optional(),
    })
    .describe('What is being graded'),
  changeTypes: z
    .array(
      z.enum([
        'refactor',
        'new-export',
        'artifact-reader',
        'config-change',
        'dependency-bump',
        'test-addition',
        'unknown',
      ])
    )
    .max(20)
    .optional()
    .describe('Change types in this release for witness-coverage taxonomy (max 20, deduplicated)'),
  policy: z
    .object({
      wsrShipThreshold: z.number().min(0).max(1).optional(),
      staleAfterSeconds: z.number().positive().optional(),
      freshThresholdSeconds: z.number().positive().optional(),
    })
    .optional()
    .describe('Provenance rubric policy (WSR ship threshold, TTL decay windows)'),
});

export async function handleScoreProvenance({
  evidence,
  subject,
  changeTypes,
  policy,
}: z.infer<typeof ScoreProvenanceInputSchema>): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const payloadBytes = Buffer.byteLength(
      JSON.stringify({ evidence, subject, changeTypes, policy }),
      'utf8'
    );
    if (payloadBytes > MAX_PROVENANCE_PAYLOAD_BYTES) {
      return toolError(
        'QULIB_INPUT_INVALID',
        `Provenance input payload exceeds ${MAX_PROVENANCE_PAYLOAD_BYTES} byte limit (${payloadBytes} bytes).`,
        undefined
      );
    }

    const normalizedEvidence = evidence.map((item) => ({
      ...item,
      applicability: item.applicability ?? ('applicable' as const),
      blocking: item.blocking ?? false,
      recommendations: item.recommendations ?? [],
    }));
    const uniqueChangeTypes = changeTypes ? [...new Set(changeTypes)] : undefined;
    const restricted = restrictCallerProvenancePolicy(policy);

    const ps = computeProvenanceScore(
      {
        subject: {
          kind: subject.kind,
          ref: subject.ref,
          tenantId: subject.tenantId ?? 'default',
        },
        evidence: normalizedEvidence,
        changeTypes: uniqueChangeTypes,
        policy: restricted.policy,
      },
      undefined,
      { requireReceipts: true }
    );

    log.info(
      `qulib_score_provenance done wsr=${ps.wsr ?? 'null'} shipGate=${ps.shipGate} ` +
        `witnessed=${ps.witnessedMass.toFixed(3)} claimed=${ps.claimedMass.toFixed(3)} stale=${ps.staleMass.toFixed(3)}`
    );

    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(
            {
              provenance: ps,
              ...(restricted.warnings.length > 0 ? { policyWarnings: restricted.warnings } : {}),
            },
            null,
            2
          ),
        },
      ],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`qulib_score_provenance failed: ${msg}`);
    return toolError('QULIB_PROVENANCE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_score_provenance',
  {
    description:
      'Grade release evidence provenance deterministically and compute the Witnessed-State-Ratio (WSR). ' +
      'Classifies each evidence item as witnessed (tool/CI/artifact trail), claimed (unverified/assertion), or stale (TTL expired). ' +
      'Returns WSR = W/(W+C+S), per-item grades (high/mid/low/none), witness-coverage gaps by change type, ' +
      'and shipGate (ship | no-ship) when WSR falls below threshold. No LLM — fully deterministic.',
    inputSchema: ScoreProvenanceInputSchema,
  },
  handleScoreProvenance
);

function validateAbsoluteGapAnalysisPath(path: string): string {
  const norm = normalize(path.trim());
  if (!isAbsolute(norm)) {
    throw new Error('from and to must be absolute paths');
  }
  return resolve(norm);
}

export async function handleQulibDiff(input: {
  from: string;
  to: string;
  labelFrom?: string;
  labelTo?: string;
}): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const fromPath = validateAbsoluteGapAnalysisPath(input.from);
    const toPath = validateAbsoluteGapAnalysisPath(input.to);
    const allowedRoots = parseAllowedReportRootsEnv();
    log.info(`qulib_diff from=${fromPath} to=${toPath}`);
    const fromGap = await loadGapAnalysisFile(fromPath, process.cwd(), {
      allowedRoots,
      maxBytes: 10 * 1024 * 1024,
      label: 'from report.json',
    });
    const toGap = await loadGapAnalysisFile(toPath, process.cwd(), {
      allowedRoots,
      maxBytes: 10 * 1024 * 1024,
      label: 'to report.json',
    });
    const result: AnalyzeDiffResult = analyzeRunDiff(fromGap, toGap, {
      fromLabel: input.labelFrom,
      toLabel: input.labelTo,
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('from and to must be absolute paths')) {
      return toolError('QULIB_DIFF_INVALID_INPUT', 'from and to must be absolute paths');
    }
    log.error(`qulib_diff failed: ${msg}`);
    return toolError('QULIB_DIFF_FAILED', msg, safeErrorDetail(err));
  }
}

const QulibDiffInputSchema = z.object({
  from: z
    .string()
    .describe('Absolute path to the baseline qulib report.json (the "before" analyze output)'),
  to: z
    .string()
    .describe('Absolute path to the current qulib report.json (the "after" analyze output)'),
  labelFrom: z
    .string()
    .optional()
    .describe('Optional human label for the baseline report (default: the from path)'),
  labelTo: z
    .string()
    .optional()
    .describe('Optional human label for the current report (default: the to path)'),
});

mcpServer.registerTool(
  'qulib_diff',
  {
    description:
      'Structured diff between two analyze outputs — added findings, resolved findings, severity changes, confidence delta, and semantic accessibility-tree attribution (separating selector/copy drift with self-healing selector patches from true structural removals).',
    inputSchema: QulibDiffInputSchema,
  },
  handleQulibDiff
);

const MapBlastRadiusInputSchema = z.object({
  repoPath: z
    .string()
    .describe('Absolute path to the local git repository checkout'),
  diffRef: z
    .string()
    .optional()
    .describe('Git ref or range to diff against (default: "HEAD", e.g. "origin/main" or "HEAD~1")'),
});

mcpServer.registerTool(
  'qulib_map_blast_radius',
  {
    description:
      'Map a git diff through the repository reverse-import graph in <200ms to pinpoint exact affected UI routes, affected API endpoints, untested changed routes, and global-impact triggers (middleware, root layout, schema, dependencies) — so coding agents know exactly which URLs to crawl or scaffold.',
    inputSchema: MapBlastRadiusInputSchema,
  },
  async ({ repoPath, diffRef }) => {
    try {
      const abs = validateAbsoluteRepoPath(repoPath);
      const ref = diffRef ?? 'HEAD';
      log.info(`qulib_map_blast_radius repoPath=${abs} diffRef=${ref}`);
      const blastRadius = await computeBlastRadius(abs, { diffRef: ref, budgets: PINNED_REPO_SCAN });
      return {
        content: [{ type: 'text', text: JSON.stringify(blastRadius, null, 2) }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('repoPath must') || msg.includes('Invalid diffRef')) {
        return toolError('QULIB_INPUT_INVALID', msg, undefined);
      }
      log.error(`qulib_map_blast_radius failed: ${msg}`);
      return toolError('QULIB_BLAST_RADIUS_FAILED', msg, safeErrorDetail(err));
    }
  }
);

// ---------------------------------------------------------------------------
// qulib_detect_prompt_leakage — scan a page surface for exposed AI system prompts
// ---------------------------------------------------------------------------

const DetectPromptLeakageInputSchema = z.object({
  path: z.string().describe('The URL path being scanned (used as the gap path label, e.g. "/api/chat")'),
  bodySnippet: z
    .string()
    .max(8000)
    .optional()
    .describe(
      'Up to 8000 characters of raw HTML body from the page. Include inline scripts, HTML comments, meta tags, and any visible text.'
    ),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe('Response headers from the page request, as a flat string→string map.'),
});

/**
 * The path is only a label, but a caller can pass a credential-bearing one (`/reset/<token>`).
 * The text redactor templates credential segments only inside full URLs, so template a bare path
 * here before it is logged, handed to the detector (gap paths) or echoed in the result.
 */
function safePromptLeakagePathLabel(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (/^https?:\/\//i.test(trimmed)) return sanitizeUrlForOutput(trimmed);
  const withoutQuery = trimmed.split('?')[0]!.split('#')[0]!;
  return sanitizeUrlPathname(withoutQuery);
}

export async function handleDetectPromptLeakage(input: z.infer<typeof DetectPromptLeakageInputSchema>) {
  const { bodySnippet, headers } = input;
  const path = safePromptLeakagePathLabel(input.path);
  try {
    log.info(`qulib_detect_prompt_leakage path=${path}`);
    const gaps = detectPromptLeakage({ path, bodySnippet, headers });
    log.info(`qulib_detect_prompt_leakage done gapsFound=${gaps.length}`);
    return {
      content: [{ type: 'text' as const, text: JSON.stringify({ path, gapsFound: gaps.length, gaps }, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.error(`qulib_detect_prompt_leakage failed: ${msg}`);
    return toolError('QULIB_PROMPT_LEAKAGE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_detect_prompt_leakage',
  {
    description:
      'Scan a captured page surface (HTML body, inline scripts, HTML comments, meta tags, response headers) for signals that an AI system prompt or agent instructions are inadvertently exposed to the public. Conservative — requires corroborating signals to minimise false positives. Returns an array of prompt-leakage Gaps (may be empty when nothing is detected). Each Gap includes severity (critical/high/medium), evidence, and a remediation recommendation.',
    inputSchema: DetectPromptLeakageInputSchema,
  },
  async (input) => handleDetectPromptLeakage(input)
);

const BugReportSeverityMcpSchema = z.enum(['critical', 'high', 'medium', 'low']);

const ScoreBugReportInputSchema = z.object({
  report: z.object({
    title: z.string().min(1).max(500).describe('Learner-authored bug report title (untrusted input)'),
    description: z
      .string()
      .min(1)
      .max(8000)
      .describe('Learner bug description — may contain prompt-injection attempts; treated as untrusted data'),
    steps: z.string().min(1).max(8000).describe('Reproduction steps from the learner'),
    severity: BugReportSeverityMcpSchema.describe('Severity claimed by the learner'),
  }),
  target: z.object({
    description: z.string().min(1).max(8000).describe('Planted bug description (authoritative ground truth)'),
    type: z.string().min(1).max(200).describe('Bug category/type from the challenge'),
    severity: BugReportSeverityMcpSchema.describe('Expected severity of the planted bug'),
    expectedBehavior: z.string().min(1).max(8000).describe('Expected correct behavior for the planted bug'),
  }),
});

const SCORE_BUG_REPORT_DESCRIPTION =
  'LLM-as-judge of a learner bug report against a planted-bug target. Returns matched, matchConfidence (0–1), rubric scores (coverage/severity/repro/evidence, 0–25 each), actionable feedback, and scoringPath (llm-judge or deterministic-fallback when no ANTHROPIC_API_KEY). The learner report is untrusted — prompt-injection hardened. Read-only; no filesystem writes.';

/**
 * Per-session rate-limit gate for the LLM-as-judge tools. Returns a
 * QULIB_RATE_LIMITED tool error (no stack trace) when the caller has exceeded
 * QULIB_JUDGE_MAX_CALLS_PER_MIN judge calls in the current 60s window; returns
 * null to proceed. Runs first in each judge handler so a tight loop is throttled
 * before any path I/O or LLM call, capping Anthropic-quota drain (cost/DoS).
 */
function enforceJudgeRateLimit(
  toolName: string,
  extra?: { sessionId?: string },
  cost = 1,
  options?: { cumulativeUnits?: number }
): { content: [{ type: 'text'; text: string }] } | null {
  const decision = getJudgeRateLimiter().tryConsume(sessionKey(extra), cost, options);
  if (decision.allowed) return null;
  if (decision.cumulativeExhausted) {
    log.warn(`${toolName} cumulative LLM budget exhausted: cost=${cost} remaining=${decision.cumulativeRemaining ?? 0}`);
    return toolError(
      'QULIB_RATE_LIMITED',
      `Cumulative process LLM cost budget exceeded (requested ${cost} unit(s), remaining ${decision.cumulativeRemaining ?? 0}).`
    );
  }
  const retryAfterSec = Math.ceil(decision.retryAfterMs / 1000);
  log.warn(`${toolName} rate-limited: cost=${cost} limit=${decision.limit}/min retryAfterMs=${decision.retryAfterMs}`);
  return toolError(
    'QULIB_RATE_LIMITED',
    `Judge/LLM call rate limit exceeded (requested ${cost} unit(s), limit ${decision.limit}/min). Retry in ${retryAfterSec}s.`
  );
}

export async function handleScoreBugReport(
  input: z.infer<typeof ScoreBugReportInputSchema>,
  extra?: { sessionId?: string }
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  const hostMaxOutputTokens = resolveHostMaxOutputTokensPerCall();
  const judgeMaxTokens = Math.min(1024, hostMaxOutputTokens);
  const usingAnthropic = willInvokeLlm({ enabled: true, requireApiKey: true });
  if (usingAnthropic) {
    const modelCheck = resolveAndValidateMcpAnthropicModel(undefined, BUG_REPORT_JUDGE_MODEL);
    if (!modelCheck.ok) return modelCheck.error;
  }
  const costUnits = usingAnthropic
    ? computeLlmCostUnits({
        calls: 1,
        maxOutputTokens: judgeMaxTokens,
        provider: 'anthropic',
        model: BUG_REPORT_JUDGE_MODEL,
      })
    : 1;
  const limited = enforceJudgeRateLimit('qulib_score_bug_report', extra, costUnits);
  if (limited) return limited;
  const releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
  if (!releaseConcurrency) {
    return toolError(
      'QULIB_RATE_LIMITED',
      'Maximum concurrent cloud LLM operations reached. Retry shortly.'
    );
  }
  try {
    log.info('qulib_score_bug_report scoring learner report');
    const result = await scoreBugReport(input, { maxOutputTokens: judgeMaxTokens });
    log.info(
      `qulib_score_bug_report done matched=${result.matched} confidence=${result.matchConfidence} path=${result.scoringPath}`
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('String must contain') || msg.includes('Too big') || msg.includes('Too small')) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_score_bug_report failed: ${msg}`);
    return toolError('QULIB_BUG_REPORT_SCORE_FAILED', msg, safeErrorDetail(err));
  } finally {
    releaseConcurrency();
  }
}

// Training/eval-only tool: hidden from the default OSS MCP surface unless
// QULIB_ENABLE_EVAL_TOOLS=1 so agent context windows stay focused on release confidence.
if (process.env.QULIB_ENABLE_EVAL_TOOLS === '1') {
  mcpServer.registerTool(
    'qulib_score_bug_report',
    {
      description: SCORE_BUG_REPORT_DESCRIPTION,
      inputSchema: ScoreBugReportInputSchema,
    },
    handleScoreBugReport
  );
}

const ScoreDecisionsInputSchema = z.object({
  forksPath: z
    .string()
    .describe('Absolute path to a JSONL file of decision forks on the MCP host filesystem'),
  enableLlmJudge: z
    .boolean()
    .optional()
    .describe(
      'When true and ANTHROPIC_API_KEY is set, refine scores with the pinned LLM judge. Default false uses deterministic rubric only.'
    ),
});

const SCORE_DECISIONS_DESCRIPTION =
  'Score whether an autonomous agent made the senior-correct call at pivotal decision forks (gate block/pass, stop/continue, escalate/proceed). Reads a JSONL forks file; returns per-fork decisionQuality (0–1), seniorCorrect, rationale, and aggregate means. Fork log text is untrusted — prompt-injection hardened when LLM refinement is enabled. forksPath is traversal-validated within QULIB_FORKS_ALLOWED_ROOT (default: process cwd). Read-only; no writes.';

const MAX_MCP_DECISION_LLM_FORKS = 100;

function resolveMatchingMcpAllowedRoot(absPath: string): { root: string; resolvedForksPath: string } | undefined {
  if (process.env.QULIB_FORKS_ALLOWED_ROOT?.trim()) {
    return undefined;
  }
  const allowedRoots = parseAllowedFilesystemRootsEnv();
  if (!allowedRoots || allowedRoots.length === 0) return undefined;
  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(absPath);
  } catch {
    canonicalTarget = resolve(absPath);
  }
  for (const root of allowedRoots) {
    const rawRoot = resolve(root);
    if (absPath === rawRoot || absPath.startsWith(rawRoot + sep)) {
      return { root: rawRoot, resolvedForksPath: absPath };
    }
    try {
      const canonicalRoot = realpathSync(rawRoot);
      if (canonicalTarget === canonicalRoot || canonicalTarget.startsWith(canonicalRoot + sep)) {
        return { root: canonicalRoot, resolvedForksPath: canonicalTarget };
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

export async function handleScoreDecisions(
  input: z.infer<typeof ScoreDecisionsInputSchema>,
  extra?: { sessionId?: string }
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  // Request throttle only: the cumulative LLM budget is charged below, once the path is valid
  // and LLM refinement is confirmed, so invalid or deterministic calls cannot drain it.
  const limited = enforceJudgeRateLimit('qulib_score_decisions', extra, 1, { cumulativeUnits: 0 });
  if (limited) return limited;

  const entitlementCtx = resolveEntitlementContext();
  let entitlementNotice: ReturnType<typeof buildEntitlementNotice> | undefined;
  let enableLlmJudge = input.enableLlmJudge;
  if (enableLlmJudge === true && !tierAllows(entitlementCtx.tier, 'score_decisions_deep')) {
    entitlementNotice = buildEntitlementNotice(entitlementCtx, 'score_decisions_deep');
    enableLlmJudge = false;
    log.warn(`qulib_score_decisions entitlement-shallow tier=${entitlementCtx.tier}`);
  }

  if (enableLlmJudge === true && !isOperatorNoEgressEnforced()) {
    const modelCheck = resolveAndValidateMcpAnthropicModel(undefined, BUG_REPORT_JUDGE_MODEL);
    if (!modelCheck.ok) return modelCheck.error;
  }

  let releaseConcurrency: (() => void) | null = null;
  try {
    const norm = normalize(input.forksPath.trim());
    if (!isAbsolute(norm)) {
      throw new Error('forksPath must be an absolute path on the MCP host');
    }
    const absForks = resolve(norm);
    assertWithinConfiguredMcpRoots(absForks, 'forksPath');

    const mcpMatch = resolveMatchingMcpAllowedRoot(absForks);
    const effectiveForksPath = mcpMatch?.resolvedForksPath ?? absForks;
    const mcpRootOverride = mcpMatch?.root;
    const forks = await loadDecisionForks(effectiveForksPath, mcpRootOverride);

    const hostMaxOutputTokens = resolveHostMaxOutputTokensPerCall();
    const judgeMaxTokens = Math.min(1024, hostMaxOutputTokens);

    if (
      willInvokeLlm({
        enabled: enableLlmJudge === true,
        requireApiKey: false,
      })
    ) {
      const modelCheck = resolveAndValidateMcpAnthropicModel(undefined, BUG_REPORT_JUDGE_MODEL);
      if (!modelCheck.ok) return modelCheck.error;
      if (forks.length > MAX_MCP_DECISION_LLM_FORKS) {
        throw new Error(
          `forks file exceeds maximum LLM-judged fork count (${MAX_MCP_DECISION_LLM_FORKS}); split the file or run deterministic scoring.`
        );
      }
      const totalUnits = computeLlmCostUnits({
        calls: Math.max(1, forks.length),
        maxOutputTokens: judgeMaxTokens,
        provider: 'anthropic',
        model: modelCheck.model,
      });
      const extraUnits = Math.max(0, totalUnits - 1);
      const batchLimited = enforceJudgeRateLimit('qulib_score_decisions', extra, Math.max(1, extraUnits), {
        cumulativeUnits: totalUnits,
      });
      if (batchLimited) return batchLimited;
      releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
      if (!releaseConcurrency) {
        return toolError(
          'QULIB_RATE_LIMITED',
          'Maximum concurrent LLM operations reached. Retry shortly.'
        );
      }
    }

    log.info(`qulib_score_decisions forksPath=${effectiveForksPath} enableLlmJudge=${enableLlmJudge ?? false}`);
    const result = await scoreDecisions(
      {
        forksPath: effectiveForksPath,
        enableLlmJudge,
      },
      {
        allowedRoot: mcpRootOverride,
        forks,
        maxLlmForks: MAX_MCP_DECISION_LLM_FORKS,
        maxOutputTokens: judgeMaxTokens,
      }
    );
    log.info(
      `qulib_score_decisions done count=${result.aggregate.count} mean=${result.aggregate.meanDecisionQuality}`
    );
    const payload = entitlementNotice ? { entitlement: entitlementNotice, ...result } : result;
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('forksPath must') ||
      msg.includes('QULIB_MCP_ALLOWED_ROOTS') ||
      msg.includes('allowed root') ||
      msg.includes('traversal') ||
      msg.includes('not valid JSON') ||
      msg.includes('exceeds maximum') ||
      msg.includes('does not exist or is not accessible') ||
      msg.includes('Security violation:')
    ) {
      // Known user-input errors: return the message only, never a stack trace
      // (a Node stack discloses the server's absolute filesystem paths).
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_score_decisions failed: ${msg}`);
    return toolError('QULIB_DECISION_SCORE_FAILED', msg, safeErrorDetail(err));
  } finally {
    releaseConcurrency?.();
  }
}

mcpServer.registerTool(
  'qulib_score_decisions',
  {
    description: SCORE_DECISIONS_DESCRIPTION,
    inputSchema: ScoreDecisionsInputSchema,
  },
  handleScoreDecisions
);

// No non-prefixed `score_decisions` alias: this is a brand-new tool with no
// prior integrations to keep compatible, and an unprefixed name is ambiguous
// and widens the attack surface. The canonical name is qulib_score_decisions.

// ---------------------------------------------------------------------------
// qulib_validate_spec — spec-grounded conformance check
// ---------------------------------------------------------------------------

const SpecRequirementMcpSchema = z.object({
  id: z.string().min(1).describe('Stable requirement id, e.g. "req-1"'),
  text: z.string().min(1).max(2000).describe('The requirement text (untrusted; max 2000 chars)'),
});

export const ValidateSpecInputSchema = z.object({
  requirements: z
    .array(SpecRequirementMcpSchema)
    .min(1)
    .max(100)
    .describe('List of requirements to grade (1–100). Each has an id and text.'),
  observed: z.object({
    url: CredentialFreeHttpUrlSchema.optional().describe('URL of the app that was observed (informational)'),
    summary: z
      .string()
      .min(1)
      .max(20000)
      .describe('Observed app behavior summary — output from analyze_app, manual description, or any text evidence of what the app does. Untrusted; max 20000 chars.'),
  }),
  enableLlmJudge: z
    .boolean()
    .optional()
    .describe(
      'When true and ANTHROPIC_API_KEY is set (or llmProvider="ollama"), grade each requirement with the LLM judge. ' +
      'Default false: all requirements return conforms=unknown and verdict=insufficient-evidence ' +
      '(honesty — never fabricates without the judge).'
    ),
  noEgress: z.boolean().optional().describe('Enforce local-only execution (pair with llmProvider="ollama"; monotonic with host QULIB_NO_EGRESS).'),
  llmProvider: z.enum(['anthropic', 'ollama']).optional().describe('Optional LLM judge provider (anthropic | ollama).'),
  llmModel: z.string().max(256).optional().describe('Optional LLM judge model override (e.g. qwen3.5:9b).'),
  llmBaseUrl: LoopbackHttpUrlSchema.optional().describe('Optional loopback base URL for local Ollama judge.'),
});

const VALIDATE_SPEC_DESCRIPTION =
  'Grade whether a deployed app\'s OBSERVED behavior conforms to a SUPPLIED spec (PRD / requirements). ' +
  'Not "does it crash" — "does it match intent." ' +
  'For each requirement, returns conforms (yes/no/unknown), confidence (0–1), rationale, and scoringPath. ' +
  'Aggregates into a verdict (conforms / partial / violates / insufficient-evidence) and conformanceRate. ' +
  'Without ANTHROPIC_API_KEY or enableLlmJudge=true, all requirements return unknown (honest: no fabricated verdicts). ' +
  'Requirement text and observed summary are UNTRUSTED — prompt-injection hardened. Read-only; no network egress beyond the pinned judge.';

export async function handleValidateSpec(
  input: z.infer<typeof ValidateSpecInputSchema>,
  extra?: { sessionId?: string }
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  if (input.observed.url) {
    try {
      assertCredentialFreeCliUrl(input.observed.url, 'observed.url');
    } catch (err) {
      return toolError(
        'QULIB_INPUT_INVALID',
        err instanceof Error ? err.message : 'Credential-bearing URL is not permitted.',
        undefined
      );
    }
  }
  if (input.noEgress === false && isOperatorNoEgressEnforced()) {
    return toolError(
      'QULIB_POLICY_VIOLATION',
      'Host operator policy QULIB_NO_EGRESS is active; per-request noEgress=false is not permitted.',
      undefined
    );
  }
  const entitlementCtx = resolveEntitlementContext();
  let entitlementNotice: ReturnType<typeof buildEntitlementNotice> | undefined;
  let effectiveInput = input;
  if (input.enableLlmJudge === true && !tierAllows(entitlementCtx.tier, 'validate_spec_deep')) {
    entitlementNotice = buildEntitlementNotice(entitlementCtx, 'validate_spec_deep');
    effectiveInput = { ...input, enableLlmJudge: false };
    log.warn(`qulib_validate_spec entitlement-shallow tier=${entitlementCtx.tier}`);
  }

  const effectiveProvider = input.llmProvider ?? 'anthropic';
  const hostMaxOutputTokens = resolveHostMaxOutputTokensPerCall();
  const judgeMaxTokens = Math.min(512, hostMaxOutputTokens);
  if (
    effectiveProvider === 'anthropic' &&
    (input.llmModel ||
      (effectiveInput.enableLlmJudge === true &&
        !isOperatorNoEgressEnforced() &&
        effectiveInput.noEgress !== true))
  ) {
    const modelCheck = resolveAndValidateMcpAnthropicModel(input.llmModel, BUG_REPORT_JUDGE_MODEL);
    if (!modelCheck.ok) return modelCheck.error;
  }

  let releaseConcurrency: (() => void) | null = null;
  if (
    willInvokeLlm({
      enabled: effectiveInput.enableLlmJudge === true,
      noEgress: effectiveInput.noEgress,
      llmProvider: effectiveInput.llmProvider,
      requireApiKey: false,
    })
  ) {
    const projectedCalls = Math.max(1, effectiveInput.requirements.length);
    const projectedUnits = computeLlmCostUnits({
      calls: projectedCalls,
      maxOutputTokens: judgeMaxTokens,
      provider: effectiveProvider,
      model: effectiveInput.llmModel ?? BUG_REPORT_JUDGE_MODEL,
    });
    const limited = enforceJudgeRateLimit('qulib_validate_spec', extra, projectedUnits);
    if (limited) return limited;
    releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
    if (!releaseConcurrency) {
      return toolError(
        'QULIB_RATE_LIMITED',
        'Maximum concurrent LLM operations reached. Retry shortly.'
      );
    }
  }

  try {
    log.info(
      `qulib_validate_spec requirements=${effectiveInput.requirements.length} enableLlmJudge=${effectiveInput.enableLlmJudge ?? false}`
    );
    const result = await validateSpecConformance(effectiveInput, {
      llmProvider: effectiveInput.llmProvider,
      llmModel: effectiveInput.llmModel,
      llmBaseUrl: effectiveInput.llmBaseUrl,
      noEgress: effectiveInput.noEgress,
      maxOutputTokens: judgeMaxTokens,
    });
    log.info(
      `qulib_validate_spec done verdict=${result.verdict} conformanceRate=${result.conformanceRate} unmet=${result.unmet.length}`
    );
    const payload = entitlementNotice ? { entitlement: entitlementNotice, ...result } : result;
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Classify input validation errors — never leak a stack trace.
    if (
      msg.includes('String must contain') ||
      msg.includes('Array must contain') ||
      msg.includes('Expected') ||
      msg.includes('Invalid input') ||
      msg.includes('Required')
    ) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    // Log the stack to stderr for server-side diagnosis, but never return it
    // in the client-visible detail (it discloses server filesystem paths).
    log.error(`qulib_validate_spec failed: ${err instanceof Error ? err.stack : msg}`);
    return toolError('QULIB_VALIDATE_SPEC_FAILED', msg, undefined);
  } finally {
    releaseConcurrency?.();
  }
}

mcpServer.registerTool(
  'qulib_validate_spec',
  {
    description: VALIDATE_SPEC_DESCRIPTION,
    inputSchema: ValidateSpecInputSchema,
  },
  handleValidateSpec
);

// ---------------------------------------------------------------------------
// Product & FE/BE Engineering Standards Manifest tools (0.16 — local OSS, deterministic, zero-LLM)
// ---------------------------------------------------------------------------

export const InferProductManifestInputSchema = z.object({
  repoPath: z
    .string()
    .min(1)
    .describe('Absolute path to the repository on the MCP host filesystem'),
  productName: z
    .string()
    .min(1)
    .max(160)
    .optional()
    .describe('Optional override for the inferred product name'),
  stagingUrl: CredentialFreeHttpUrlSchema.optional().describe(
    'Optional credential-free staging HTTP(S) URL to include in manifest environments'
  ),
  productionUrl: CredentialFreeHttpUrlSchema.optional().describe(
    'Optional credential-free production HTTP(S) URL to include in manifest environments'
  ),
});

const INFER_PRODUCT_MANIFEST_DESCRIPTION =
  'Deterministically infer a secret-free Qulib Product & FE/BE Engineering Standards Manifest (qulib.manifest.json) from a local repository. Reuses repo scanning, framework detection, API surface discovery, CI probes, and sanitized AGENTS.md/CLAUDE.md/CONTRIBUTING.md rules. Zero LLM calls, zero network egress, read-only.';

export async function handleInferProductManifest(
  input: z.infer<typeof InferProductManifestInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const absRepoPath = validateAbsoluteRepoPath(input.repoPath);
    if (input.stagingUrl) {
      assertCredentialFreeCliUrl(input.stagingUrl, 'stagingUrl');
    }
    if (input.productionUrl) {
      assertCredentialFreeCliUrl(input.productionUrl, 'productionUrl');
    }
    log.info(`qulib_infer_product_manifest repoPath=${absRepoPath}`);
    const manifest = await inferProductManifestFromRepo({
      repoPath: absRepoPath,
      ...(input.productName ? { productName: input.productName } : {}),
      ...(input.stagingUrl ? { stagingUrl: input.stagingUrl } : {}),
      ...(input.productionUrl ? { productionUrl: input.productionUrl } : {}),
    });
    log.info(
      `qulib_infer_product_manifest done product=${manifest.product.name} runner=${manifest.standards.fe.runner}`
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(manifest, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      msg.includes('repoPath must') ||
      msg.includes('QULIB_MCP_ALLOWED_ROOTS') ||
      msg.includes('Security policy:') ||
      msg.includes('Security violation:') ||
      msg.includes('does not exist') ||
      msg.includes('is not a directory') ||
      err instanceof z.ZodError
    ) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_infer_product_manifest failed: ${msg}`);
    return toolError('QULIB_MANIFEST_INFER_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_infer_product_manifest',
  {
    description: INFER_PRODUCT_MANIFEST_DESCRIPTION,
    inputSchema: InferProductManifestInputSchema,
  },
  handleInferProductManifest
);

export const CompileStandardsCapsuleInputSchema = z.object({
  manifest: QulibProductManifestSchema.describe(
    'Validated secret-free QulibProductManifest object (schemaVersion: "1.0")'
  ),
  maxBytes: z
    .number()
    .int()
    .min(256)
    .max(16384)
    .optional()
    .describe('Maximum UTF-8 byte length for the compiled Markdown capsule (default 4096, range 256–16384)'),
});

const COMPILE_STANDARDS_CAPSULE_DESCRIPTION =
  'Deterministically compile a secret-free QulibProductManifest into a compact <=4 KB Markdown Standards Capsule ({ markdown, byteLength, sha256 }) ready for injection into local or frontier coding/triage workers. Zero LLM calls, zero network egress.';

export async function handleCompileStandardsCapsule(
  input: z.infer<typeof CompileStandardsCapsuleInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsedInput = CompileStandardsCapsuleInputSchema.parse(input);
    const result = compileStandardsCapsule(parsedInput.manifest, {
      ...(parsedInput.maxBytes !== undefined ? { maxBytes: parsedInput.maxBytes } : {}),
    });
    log.info(
      `qulib_compile_standards_capsule done product=${parsedInput.manifest.product.name} byteLength=${result.byteLength}`
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof z.ZodError || msg.includes('maxBytes') || msg.includes('Secret-free')) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_compile_standards_capsule failed: ${msg}`);
    return toolError('QULIB_STANDARDS_CAPSULE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_compile_standards_capsule',
  {
    description: COMPILE_STANDARDS_CAPSULE_DESCRIPTION,
    inputSchema: CompileStandardsCapsuleInputSchema,
  },
  handleCompileStandardsCapsule
);

export const ValidateStandardsConformanceInputSchema = z.object({
  manifest: QulibProductManifestSchema.describe(
    'Validated secret-free QulibProductManifest object (schemaVersion: "1.0")'
  ),
  artifact: z
    .object({
      kind: z
        .enum(ARTIFACT_KINDS)
        .describe('Artifact kind to validate (gherkin_feature | test_code | code_patch | commit_message | branch_name | bug_ticket)'),
      content: z
        .string()
        .max(262144)
        .describe('Artifact text content to lint deterministically (max 256 KiB)'),
      fileName: z
        .string()
        .max(260)
        .optional()
        .describe('Optional artifact filename used for context-aware checks (e.g. checkout.spec.ts)'),
    })
    .strict(),
});

const VALIDATE_STANDARDS_CONFORMANCE_DESCRIPTION =
  'Deterministically lint an artifact (gherkin_feature, test_code, code_patch, commit_message, branch_name, or bug_ticket) against a QulibProductManifest. Flags raw selectors or hardcoded URLs in specs, hardcoded numeric waits, secret leaks, commit/branch naming mismatches, and ticket/diff policy violations. Zero LLM calls, zero network egress.';

export async function handleValidateStandardsConformance(
  input: z.infer<typeof ValidateStandardsConformanceInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsedInput = ValidateStandardsConformanceInputSchema.parse(input);
    const result = validateArtifactAgainstStandards(parsedInput.manifest, parsedInput.artifact);
    log.info(
      `qulib_validate_standards_conformance done kind=${parsedInput.artifact.kind} ok=${result.ok} violations=${result.violations.length}`
    );
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof z.ZodError || msg.includes('Secret-free')) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_validate_standards_conformance failed: ${msg}`);
    return toolError('QULIB_STANDARDS_VALIDATE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_validate_standards_conformance',
  {
    description: VALIDATE_STANDARDS_CONFORMANCE_DESCRIPTION,
    inputSchema: ValidateStandardsConformanceInputSchema,
  },
  handleValidateStandardsConformance
);

// ---------------------------------------------------------------------------
// E2E Automation Architecture, Archetypes, Benchmark, Evolution, Judge & Learning tools (0.16)
// ---------------------------------------------------------------------------

const FeatureDocumentMcpSchema = z
  .object({
    path: z.string().min(1).max(260).describe('Relative feature path (e.g. FE/documents/upload.feature)'),
    content: z.string().max(262144).describe('Gherkin feature file content (max 256 KiB)'),
  })
  .strict();

const CrawledUiSnapshotMcpSchema = z
  .object({
    path: z.string().min(1).max(512),
    title: z.string().max(512).optional(),
    bodyText: z.string().max(16384).optional(),
    htmlSnippet: z.string().max(16384).optional(),
    buttons: z.array(z.string().max(200)).max(100).optional(),
    inputs: z.array(z.string().max(200)).max(100).optional(),
    fileAccepts: z.array(z.string().max(200)).max(32).optional(),
    canvasCount: z.number().int().min(0).max(100).optional(),
    imgCount: z.number().int().min(0).max(500).optional(),
    hasThumbnails: z.boolean().optional(),
    hasZoomControls: z.boolean().optional(),
    hasAnnotationTools: z.boolean().optional(),
    hasStampModal: z.boolean().optional(),
    hasSearchInput: z.boolean().optional(),
    hasSortControl: z.boolean().optional(),
    hasFilterDrawer: z.boolean().optional(),
    mediaStreamsDetected: z.boolean().optional(),
    hasDownloadAll: z.boolean().optional(),
    apiEndpoints: z.array(z.string().max(300)).max(100).optional(),
  })
  .strict();

export const ArchitectSuiteTopologyInputSchema = z.object({
  manifest: QulibProductManifestSchema.describe(
    'Validated secret-free QulibProductManifest (kept in private .qulib/ or ~/.qulib/ storage, not public repos)'
  ),
  repoPath: z
    .string()
    .min(1)
    .optional()
    .describe('Optional absolute repository path on the MCP host to scan routes & API surface'),
  crawledSnapshots: z
    .array(CrawledUiSnapshotMcpSchema)
    .max(50)
    .optional()
    .describe('Optional crawled UI snapshots for automatic archetype-aware topology expansion'),
});

export async function handleArchitectSuiteTopology(
  input: z.infer<typeof ArchitectSuiteTopologyInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = ArchitectSuiteTopologyInputSchema.parse(input);
    let repoScan;
    let apiSurface;
    if (parsed.repoPath) {
      const absRepo = validateAbsoluteRepoPath(parsed.repoPath);
      repoScan = await scanRepo(absRepo, PINNED_REPO_SCAN);
      apiSurface = await discoverApiSurfaceWithRepo(absRepo, repoScan, {
        enableTier3: false,
        budgets: PINNED_REPO_SCAN,
      });
    }
    const crawledArchetypes = parsed.crawledSnapshots
      ? detectUiArchetypesAndPitfalls(parsed.crawledSnapshots).detected
      : undefined;

    const result = architectProductSuiteTopology({
      manifest: parsed.manifest,
      repoScan,
      apiSurface,
      crawledArchetypes,
    });
    log.info(
      `qulib_architect_suite_topology done product=${result.productName} layers=${result.activeLayers.join(',')}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof z.ZodError ||
      msg.includes('repoPath must') ||
      msg.includes('QULIB_MCP_ALLOWED_ROOTS') ||
      msg.includes('Security violation:')
    ) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_architect_suite_topology failed: ${msg}`);
    return toolError('QULIB_SUITE_ARCHITECT_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_architect_suite_topology',
  {
    description:
      'Deterministically design the exact QA suite directory & feature-file hierarchy (FE/, BE/, MIDDLEWARE/, ETL/, WEBHOOKS/, JOBS/, MOBILE/, DB/, INTEGRATIONS/) emitting only layers the product needs, plus canonical starter stanzas and persona DataTables. Zero LLM calls, zero network egress.',
    inputSchema: ArchitectSuiteTopologyInputSchema,
  },
  handleArchitectSuiteTopology
);

export const DetectUiArchetypesInputSchema = z.object({
  snapshots: z
    .array(CrawledUiSnapshotMcpSchema)
    .min(1)
    .max(50)
    .describe('Crawled UI route snapshots to analyze for high-pitfall SaaS UI archetypes'),
});

export async function handleDetectUiArchetypes(
  input: z.infer<typeof DetectUiArchetypesInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = DetectUiArchetypesInputSchema.parse(input);
    const result = detectUiArchetypesAndPitfalls(parsed.snapshots);
    log.info(
      `qulib_detect_ui_archetypes done snapshots=${result.snapshotsAnalyzed} detected=${result.detected.length}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof z.ZodError) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_detect_ui_archetypes failed: ${msg}`);
    return toolError('QULIB_ARCHETYPES_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_detect_ui_archetypes',
  {
    description:
      'Detect high-pitfall UI archetypes (multi-format file upload & conversion ETL, document viewport renderer, canvas annotation & stamping, search/sort/filter lists, WebRTC pre-join & post-session portals) from crawled UI snapshots and emit pitfall-aware FE/BE/ETL Gherkin scenarios. Zero LLM calls.',
    inputSchema: DetectUiArchetypesInputSchema,
  },
  handleDetectUiArchetypes
);

export const RouteOrConsolidateScenarioInputSchema = z.object({
  mode: z
    .enum(['route', 'consolidate'])
    .describe('"route" normalizes & anti-duplicates one scenario against existingFeatures; "consolidate" refines the entire feature suite.'),
  manifest: QulibProductManifestSchema,
  existingFeatures: z.array(FeatureDocumentMcpSchema).max(200),
  rawInput: z
    .object({
      title: z.string().max(240).optional(),
      description: z.string().max(4000).optional(),
      gherkin: z.string().max(65536).optional(),
      steps: z.array(z.string().max(400)).max(50).optional(),
      layerHint: SpecLayerSchema.optional(),
      domainHint: z.string().max(80).optional(),
      priorityHint: PriorityLevelSchema.optional(),
      sliceHint: z.enum(['smoke', 'sanity']).optional(),
      traceabilityId: z.string().max(80).optional(),
    })
    .strict()
    .optional()
    .describe('Required when mode="route"'),
});

export async function handleRouteOrConsolidateScenario(
  input: z.infer<typeof RouteOrConsolidateScenarioInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = RouteOrConsolidateScenarioInputSchema.parse(input);
    if (parsed.mode === 'route') {
      if (!parsed.rawInput) {
        return toolError('QULIB_INPUT_INVALID', 'rawInput is required when mode="route".', undefined);
      }
      const res = routeAndNormalizeScenario({
        rawInput: parsed.rawInput,
        existingFeatures: parsed.existingFeatures,
        manifest: parsed.manifest,
      });
      log.info(
        `qulib_route_or_consolidate_scenario mode=route decision=${res.decision} layer=${res.targetLayer}`
      );
      return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
    }

    const res = consolidateFeatureSuite({
      features: parsed.existingFeatures,
      manifest: parsed.manifest,
    });
    log.info(
      `qulib_route_or_consolidate_scenario mode=consolidate templates=${res.beforeMetrics.uniqueStepTemplates}->${res.afterMetrics.uniqueStepTemplates}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof z.ZodError || msg.includes('Secret-free')) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_route_or_consolidate_scenario failed: ${msg}`);
    return toolError('QULIB_SUITE_ROUTE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_route_or_consolidate_scenario',
  {
    description:
      'Route & normalize a candidate scenario against an existing Gherkin suite (already_covered / update_existing_scenario / append_to_existing_feature / create_new_feature) onto canonical stanzas + DataTables + domainGlossary with zero CSS selectors, or consolidate an entire feature suite. Zero LLM calls.',
    inputSchema: RouteOrConsolidateScenarioInputSchema,
  },
  handleRouteOrConsolidateScenario
);

export const BenchmarkAndRefineSuiteInputSchema = z.object({
  manifest: QulibProductManifestSchema,
  existingFeatures: z.array(FeatureDocumentMcpSchema).max(200),
  repoPath: z
    .string()
    .min(1)
    .optional()
    .describe('Optional absolute repo path on the MCP host for route & API discovery'),
  crawledSnapshots: z.array(CrawledUiSnapshotMcpSchema).max(50).optional(),
});

export async function handleBenchmarkAndRefineSuite(
  input: z.infer<typeof BenchmarkAndRefineSuiteInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = BenchmarkAndRefineSuiteInputSchema.parse(input);
    let repoScan;
    let apiSurface;
    if (parsed.repoPath) {
      const absRepo = validateAbsoluteRepoPath(parsed.repoPath);
      repoScan = await scanRepo(absRepo, PINNED_REPO_SCAN);
      apiSurface = await discoverApiSurfaceWithRepo(absRepo, repoScan, {
        enableTier3: false,
        budgets: PINNED_REPO_SCAN,
      });
    }
    const result = benchmarkAndRefineSuite({
      existingFeatures: parsed.existingFeatures,
      manifest: parsed.manifest,
      repoScan,
      apiSurface,
      crawledSnapshots: parsed.crawledSnapshots,
    });
    log.info(
      `qulib_benchmark_and_refine_suite done passedAllGates=${result.passedAllGates} score=${result.before.suiteMaturityScore}->${result.after.suiteMaturityScore}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof z.ZodError ||
      msg.includes('repoPath must') ||
      msg.includes('QULIB_MCP_ALLOWED_ROOTS') ||
      msg.includes('Security violation:')
    ) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_benchmark_and_refine_suite failed: ${msg}`);
    return toolError('QULIB_SUITE_BENCHMARK_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_benchmark_and_refine_suite',
  {
    description:
      'Run the deterministic 4-Gate Suite Refinement & Unbuilt-Coverage Benchmark (Gate 1 stanza consolidation, Gate 2 lean tags & @smoke slice cap, Gate 3 unbuilt layer & UI archetype gap expansion, Gate 4 monotonic suiteMaturityScore improvement). Zero LLM calls.',
    inputSchema: BenchmarkAndRefineSuiteInputSchema,
  },
  handleBenchmarkAndRefineSuite
);

const TicketDiffEventMcpSchema = z
  .object({
    kind: z.literal('ticket_diff'),
    ticketId: z.string().min(1).max(80),
    changedPaths: z.array(z.string().min(1).max(260)).max(200),
    changedEndpoints: z.array(z.string().min(1).max(260)).max(100).optional(),
    title: z.string().max(240).optional(),
    summary: z.string().max(2000).optional(),
  })
  .strict();

const VerifiedBugEventMcpSchema = z
  .object({
    kind: z.literal('verified_bug'),
    bugId: z.string().min(1).max(80),
    title: z.string().min(1).max(240),
    summary: z.string().min(1).max(2000),
    severity: z.enum(['critical', 'high', 'medium', 'low']),
    layer: SpecLayerSchema.optional(),
    affectedPath: z.string().max(260).optional(),
    domain: z.string().max(80).optional(),
    recurringCount: z.number().int().min(1).max(1000).optional(),
    scenarioIdHint: z.string().max(120).optional(),
    isBlankViewportRender: z.boolean().optional(),
  })
  .strict();

export const EvolveSuiteTagsInputSchema = z.object({
  manifest: QulibProductManifestSchema,
  existingFeatures: z.array(FeatureDocumentMcpSchema).max(200),
  event: z.discriminatedUnion('kind', [TicketDiffEventMcpSchema, VerifiedBugEventMcpSchema]),
});

export async function handleEvolveSuiteTags(
  input: z.infer<typeof EvolveSuiteTagsInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = EvolveSuiteTagsInputSchema.parse(input);
    const result = evolveSuiteFromTicketOrBug({
      event: parsed.event,
      existingFeatures: parsed.existingFeatures,
      manifest: parsed.manifest,
    });
    log.info(
      `qulib_evolve_suite_tags done kind=${result.eventKind} added=${result.addedScenarios.length} smokePromoted=${result.promotedToSmoke.length}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof z.ZodError || msg.includes('Secret-free')) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_evolve_suite_tags failed: ${msg}`);
    return toolError('QULIB_SUITE_EVOLVE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_evolve_suite_tags',
  {
    description:
      'Evolve Smoke/Sanity/Regression slices and @p0-@p3 priority tags from a ticket_diff or verified_bug event: selects impacted scenarios into @sanity, composes missing regression guards (including blank-viewport PNG render checks), promotes priority, and rebalances @smoke under smokeMaxScenarios.',
    inputSchema: EvolveSuiteTagsInputSchema,
  },
  handleEvolveSuiteTags
);

const ViewportCanvasSampleMcpSchema = z
  .object({
    selector: z.string().max(200).optional(),
    role: z.enum(['base_document', 'annotation_overlay', 'thumbnail', 'generic']).optional(),
    width: z.number().min(0).max(20000),
    height: z.number().min(0).max(20000),
    whitePixelRatio: z.number().min(0).max(1),
    luminanceVariance: z.number().min(0).max(1),
    uniformPixelRatio: z.number().min(0).max(1).optional(),
  })
  .strict();

const ViewportImageSampleMcpSchema = z
  .object({
    src: z.string().max(512).optional(),
    alt: z.string().max(256).optional(),
    complete: z.boolean(),
    naturalWidth: z.number().int().min(0).max(50000),
    naturalHeight: z.number().int().min(0).max(50000),
    isThumbnail: z.boolean().optional(),
  })
  .strict();

const FailedMediaRequestMcpSchema = z
  .object({
    url: z.string().max(512),
    status: z.number().int().min(0).max(599).optional(),
    failureReason: z.string().max(256).optional(),
    resourceType: z.string().max(64).optional(),
  })
  .strict();

const ViewportMetricsMcpSchema = z
  .object({
    url: z.string().max(512).optional(),
    canvases: z.array(ViewportCanvasSampleMcpSchema).max(50),
    images: z.array(ViewportImageSampleMcpSchema).max(100).optional(),
    failedMediaRequests: z.array(FailedMediaRequestMcpSchema).max(50).optional(),
    hasGreenSuccessToast: z.boolean().optional(),
    httpStatus: z.number().int().min(0).max(599).optional(),
  })
  .strict();

const PostRunObservationMcpSchema = z
  .object({
    scenarioId: z.string().min(1).max(120),
    scenarioTitle: z.string().max(240).optional(),
    runnerReportedStatus: z.enum(['passed', 'failed', 'timed_out']),
    httpResponses: z
      .array(
        z.object({
          url: z.string().max(512),
          status: z.number().int().min(100).max(599),
          method: z.string().max(16).optional(),
        })
      )
      .max(200)
      .optional(),
    consoleErrors: z.array(z.string().max(500)).max(100).optional(),
    uiToasts: z.array(z.string().max(200)).max(20).optional(),
    viewportMetrics: ViewportMetricsMcpSchema.optional(),
    failureMessage: z.string().max(2000).optional(),
    selectorDriftDetected: z.boolean().optional(),
    apiErrorCount: z.number().int().min(0).max(1000).optional(),
    expectedHttpStatuses: z
      .array(z.number().int().min(100).max(599))
      .max(20)
      .optional()
      .describe('HTTP statuses the scenario intends to observe (e.g. [403] for a negative authorization test)'),
  })
  .strict();

export const EvaluatePostRunJudgeInputSchema = z.object({
  observation: PostRunObservationMcpSchema.describe(
    'Post-run scenario observation (or failingRun target when remediatedRun is supplied)'
  ),
  remediatedRun: z
    .object({
      target: PostRunObservationMcpSchema,
      siblings: z.array(PostRunObservationMcpSchema).max(50).optional(),
    })
    .strict()
    .optional()
    .describe('Optional remediated run bundle to prove Red->Green remediation with zero sibling regressions'),
  failingSiblings: z.array(PostRunObservationMcpSchema).max(50).optional(),
});

export async function handleEvaluatePostRunJudge(
  input: z.infer<typeof EvaluatePostRunJudgeInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = EvaluatePostRunJudgeInputSchema.parse(input);
    if (parsed.remediatedRun) {
      const proof = verifyRedToGreenRemediation({
        failingRun: {
          target: parsed.observation,
          siblings: parsed.failingSiblings,
        },
        remediatedRun: parsed.remediatedRun,
        targetScenarioId: parsed.observation.scenarioId,
      });
      log.info(
        `qulib_evaluate_post_run_judge red-green target=${proof.targetScenarioId} proven=${proof.proven} shipGate=${proof.shipGate}`
      );
      return { content: [{ type: 'text', text: JSON.stringify(proof, null, 2) }] };
    }

    const verdict = evaluatePostRunVerdict(parsed.observation);
    log.info(
      `qulib_evaluate_post_run_judge target=${verdict.scenarioId} verdict=${verdict.verdict} shipGate=${verdict.shipGate}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(verdict, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof z.ZodError) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_evaluate_post_run_judge failed: ${msg}`);
    return toolError('QULIB_JUDGE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_evaluate_post_run_judge',
  {
    description:
      'Deterministic Post-Run Judge + Blank-Viewport Render Oracle + optional Red->Green Remediation Proof Gate. Catches silent visual render failures (blank base canvas >=99.8% white or luminance variance < epsilon, annotation ink drawn on a blank base, img.naturalWidth === 0, failed blob/CORS media) even when HTTP 200 and green toasts fire.',
    inputSchema: EvaluatePostRunJudgeInputSchema,
  },
  handleEvaluatePostRunJudge
);

export const RecordCorrectionInputSchema = z.object({
  category: CorrectionCategorySchema,
  mistake: z.string().min(1).max(400),
  correction: z.string().min(1).max(500),
  ruleDirective: z.string().min(1).max(240),
  severity: CorrectionSeveritySchema.optional(),
  productName: z.string().min(1).max(160).optional(),
  layer: SpecLayerSchema.optional(),
  archetype: z.string().min(1).max(80).optional(),
  ledgerPath: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe(
      'Optional absolute path to a private local JSONL ledger (default: ~/.qulib/learning/corrections.jsonl; never commit client ledgers to public GitHub). Must be inside ~/.qulib/learning/, or inside QULIB_MCP_ALLOWED_ROOTS when the host configures it; symlinks and files holding anything other than ledger records are refused.'
    ),
});

export async function handleRecordCorrection(
  input: z.infer<typeof RecordCorrectionInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = RecordCorrectionInputSchema.parse(input);
    let resolvedLedger: string | undefined;
    if (parsed.ledgerPath) {
      const norm = normalize(parsed.ledgerPath.trim());
      if (!isAbsolute(norm) || norm.includes('..')) {
        return toolError(
          'QULIB_INPUT_INVALID',
          'ledgerPath must be an absolute path without traversal segments.',
          undefined
        );
      }
      // Location confinement (default ledger directory, or QULIB_MCP_ALLOWED_ROOTS when set),
      // symlink refusal and the non-ledger-content check all live in appendCorrectionRecord.
      resolvedLedger = resolve(norm);
    }

    const validRecord = AppendCorrectionInputSchema.parse({
      category: parsed.category,
      mistake: parsed.mistake,
      correction: parsed.correction,
      ruleDirective: parsed.ruleDirective,
      ...(parsed.severity ? { severity: parsed.severity } : {}),
      ...(parsed.productName ? { productName: parsed.productName } : {}),
      ...(parsed.layer ? { layer: parsed.layer } : {}),
      ...(parsed.archetype ? { archetype: parsed.archetype } : {}),
    });

    const result = await appendCorrectionRecord(validRecord, {
      ...(resolvedLedger ? { ledgerPath: resolvedLedger } : {}),
    });
    log.info(
      `qulib_record_correction done id=${result.record.id} occurrences=${result.record.occurrences}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof z.ZodError ||
      msg.includes('Secret-free') ||
      msg.includes('QULIB_MCP_ALLOWED_ROOTS') ||
      msg.includes('Security violation:')
    ) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_record_correction failed: ${msg}`);
    return toolError('QULIB_LEARN_RECORD_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_record_correction',
  {
    description:
      'Record a secret-free QA mistake and imperative correction directive into a private local JSONL ledger (defaults to ~/.qulib/learning/corrections.jsonl with 0600 permissions; deduplicates matching rules and increments occurrences). Zero LLM calls.',
    inputSchema: RecordCorrectionInputSchema,
  },
  handleRecordCorrection
);

export const CompileTurnPromptInputSchema = z.object({
  turnType: TurnTypeSchema,
  manifest: QulibProductManifestSchema,
  corrections: z.array(CorrectionRecordSchema).max(200).optional(),
  ledgerPath: z
    .string()
    .min(1)
    .max(512)
    .optional()
    .describe(
      'Optional absolute path to a private JSONL correction ledger to read when corrections[] is omitted. Must be inside ~/.qulib/learning/, or inside QULIB_MCP_ALLOWED_ROOTS when the host configures it.'
    ),
  targetLayer: SpecLayerSchema.optional(),
  taskContext: z.string().max(8192).optional(),
  maxCapsuleBytes: z.number().int().min(256).max(16384).optional(),
  maxCorrectionsBytes: z.number().int().min(MIN_MAX_CORRECTIONS_BYTES).max(4096).optional(),
});

export async function handleCompileTurnPrompt(
  input: z.infer<typeof CompileTurnPromptInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = CompileTurnPromptInputSchema.parse(input);
    let corrections = parsed.corrections;
    if (!corrections && parsed.ledgerPath) {
      const norm = normalize(parsed.ledgerPath.trim());
      if (!isAbsolute(norm) || norm.includes('..')) {
        return toolError(
          'QULIB_INPUT_INVALID',
          'ledgerPath must be an absolute path without traversal segments.',
          undefined
        );
      }
      // readCorrectionLedger confines the path exactly as appendCorrectionRecord does.
      const resolvedLedger = resolve(norm);
      corrections = await readCorrectionLedger({
        ledgerPath: resolvedLedger,
        productName: parsed.manifest.product.name,
      });
    }

    const compiled = compileEvolvableTurnPrompt({
      turnType: parsed.turnType,
      manifest: parsed.manifest,
      corrections: corrections ?? [],
      ...(parsed.targetLayer ? { targetLayer: parsed.targetLayer } : {}),
      ...(parsed.taskContext ? { taskContext: parsed.taskContext } : {}),
      ...(parsed.maxCapsuleBytes !== undefined ? { maxCapsuleBytes: parsed.maxCapsuleBytes } : {}),
      ...(parsed.maxCorrectionsBytes !== undefined
        ? { maxCorrectionsBytes: parsed.maxCorrectionsBytes }
        : {}),
    });
    log.info(
      `qulib_compile_turn_prompt done turn=${compiled.turnType} totalBytes=${compiled.totalByteLength} correctionsIncluded=${compiled.layers.learnedCorrections.includedCount}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(compiled, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof z.ZodError ||
      msg.includes('Secret-free') ||
      msg.includes('maxBytes') ||
      msg.includes('maxCorrectionsBytes') ||
      msg.includes('QULIB_MCP_ALLOWED_ROOTS') ||
      msg.includes('Security violation:')
    ) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_compile_turn_prompt failed: ${msg}`);
    return toolError('QULIB_COMPILE_PROMPT_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_compile_turn_prompt',
  {
    description:
      'Compile a deterministic 3-layer Evolvable Turn Prompt combining Layer 1 (Turn Rubric), Layer 2 (<=4 KB Standards Capsule), and Layer 3 (<=1 KB Top-K Learned Corrections from private mistake memory). Zero LLM calls, zero network egress.',
    inputSchema: CompileTurnPromptInputSchema,
  },
  handleCompileTurnPrompt
);

export const CompileCypressProfileInputSchema = z.object({
  manifest: QulibProductManifestSchema.describe('Validated secret-free QulibProductManifest'),
  crawledSnapshots: z.array(CrawledUiSnapshotMcpSchema).max(50).optional(),
  enableMediaStreamFlags: z.boolean().optional(),
});

export async function handleCompileCypressProfile(
  input: z.infer<typeof CompileCypressProfileInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = CompileCypressProfileInputSchema.parse(input);
    const crawledArchetypes = parsed.crawledSnapshots
      ? detectUiArchetypesAndPitfalls(parsed.crawledSnapshots).detected
      : undefined;
    const profile = compileCypressCapabilityProfile(parsed.manifest, {
      crawledArchetypes,
      enableMediaStreamFlags: parsed.enableMediaStreamFlags,
    });
    log.info(
      `qulib_compile_cypress_profile done runner=${profile.runner} cyOrigin=${profile.sessionAndOrigin.requiresCyOrigin}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(profile, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof z.ZodError || msg.includes('Secret-free')) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_compile_cypress_profile failed: ${msg}`);
    return toolError('QULIB_CYPRESS_PROFILE_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_compile_cypress_profile',
  {
    description:
      'Compile a Principal-QE Cypress Capability Profile tailored to a QulibProductManifest (cy.session + cy.origin OIDC/B2C, cy.intercept + cy.wait("@alias") contract & 503/delay stubbing, cy.request/cy.task seeding, selector priority + POM, cy.selectFile + cy.readFile magic bytes, dual-canvas getImageData, cy.clock/cy.tick, and before:browser:launch fake-media args). Zero LLM calls.',
    inputSchema: CompileCypressProfileInputSchema,
  },
  handleCompileCypressProfile
);

export const DiscoverSuiteInputSchema = z.object({
  url: CredentialFreeHttpUrlSchema.describe('Target HTTP(S) URL to crawl (credential-free)'),
  manifest: QulibProductManifestSchema.optional().describe(
    'Optional validated QulibProductManifest (inferred from repoPath or defaulted when omitted)'
  ),
  existingFeatures: z
    .array(FeatureDocumentMcpSchema)
    .max(200)
    .optional()
    .describe('Optional existing .feature documents to refine and deduplicate against'),
  auth: z
    .discriminatedUnion('type', [FormLoginMcpAuthSchema, StorageStateMcpAuthSchema])
    .optional()
    .describe(
      'Optional MCP-safe authentication (storage-state session handle under ~/.qulib/sessions, or form-login credentialsHandle when host QULIB_MCP_ALLOW_FORM_LOGIN=1).'
    ),
  repoPath: z
    .string()
    .min(1)
    .optional()
    .describe('Optional absolute repository path on the MCP host for route & API discovery'),
  maxPages: z.number().int().min(1).max(50).optional(),
  timeoutMs: z.number().int().positive().max(120000).optional(),
  enableFakeMediaStream: z
    .boolean()
    .optional()
    .describe(
      'When true, enables headless fake camera/microphone Chromium flags so WebRTC pre-join lobbies crawl cleanly.'
    ),
});

export async function handleDiscoverSuite(
  input: z.infer<typeof DiscoverSuiteInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = DiscoverSuiteInputSchema.parse(input);

    if (
      parsed.auth?.type === 'form-login' &&
      process.env.QULIB_MCP_ALLOW_FORM_LOGIN !== '1' &&
      process.env.QULIB_MCP_ALLOW_MUTATIONS !== '1' &&
      process.env.QULIB_MCP_ALLOW_NON_READONLY !== '1'
    ) {
      return toolError(
        'QULIB_POLICY_VIOLATION',
        'MCP form-login performs an unsafe credential POST and is disabled by default in read-only mode. Use pre-captured storage-state auth (`qulib auth init`) or set host QULIB_MCP_ALLOW_FORM_LOGIN=1 (or QULIB_MCP_ALLOW_MUTATIONS=1).',
        undefined
      );
    }

    try {
      assertCredentialFreeCliUrl(parsed.url, 'url');
      if (parsed.auth?.type === 'form-login') {
        assertCredentialFreeCliUrl(parsed.auth.loginUrl, 'auth.loginUrl');
      }
    } catch (err) {
      return toolError(
        'QULIB_INPUT_INVALID',
        err instanceof Error ? err.message : 'Credential-bearing URL is not permitted.',
        undefined
      );
    }

    const targetOrigin = assertHttpUrl(parsed.url, 'url').origin;
    const hostAllowedAuthOrigins = parseHostAllowedAuthOriginsEnv();
    let verifiedAuthOrigins: string[] | undefined;

    if (parsed.auth?.type === 'form-login') {
      const hostChecked = intersectFormLoginAuthOrigins({
        targetOrigin,
        loginUrl: parsed.auth.loginUrl,
        requested: parsed.auth.allowedAuthOrigins,
        hostAllowed: hostAllowedAuthOrigins,
      });
      if (!hostChecked.ok) {
        return toolError('QULIB_POLICY_VIOLATION', hostChecked.message, undefined);
      }
      verifiedAuthOrigins = hostChecked.origins;
    } else if (parsed.auth?.type === 'storage-state') {
      if (parsed.auth.allowedOrigins && parsed.auth.allowedOrigins.length > 0) {
        const subset: string[] = [];
        for (const rawOrigin of parsed.auth.allowedOrigins) {
          const orig = assertHttpUrl(rawOrigin, 'auth.allowedOrigins').origin;
          if (orig !== targetOrigin && !hostAllowedAuthOrigins.has(orig)) {
            return toolError(
              'QULIB_POLICY_VIOLATION',
              `Requested storage-state origin "${orig}" is not in host-owned QULIB_MCP_ALLOWED_AUTH_ORIGINS; untrusted MCP input cannot expand approved session origins.`,
              undefined
            );
          }
          subset.push(orig);
        }
        verifiedAuthOrigins = [...new Set(subset)];
      }
    }

    let authConfig: AuthConfig | undefined;
    if (parsed.auth?.type === 'form-login') {
      // Origin binding is decided by intersectFormLoginAuthOrigins below (target, login and
      // requested origins must all be bound), so every refusal is one typed policy error.
      const resolvedCreds = await resolveMcpCredentialsHandle(parsed.auth.credentialsHandle, {
        credentialsDir: defaultMcpCredentialsRoot(),
        usernameOverride: parsed.auth.username,
      });
      const bound = intersectFormLoginAuthOrigins({
        targetOrigin,
        loginUrl: parsed.auth.loginUrl,
        requested: parsed.auth.allowedAuthOrigins,
        hostAllowed: hostAllowedAuthOrigins,
        handleBound: new Set(resolvedCreds.allowedOrigins),
      });
      if (!bound.ok) {
        return toolError('QULIB_POLICY_VIOLATION', bound.message, undefined);
      }
      const boundedOrigins = bound.origins;
      authConfig = {
        type: 'form-login',
        loginUrl: parsed.auth.loginUrl,
        ...(boundedOrigins.length > 0 ? { allowedAuthOrigins: boundedOrigins } : {}),
        ...(parsed.auth.allowInitialIdpRedirect === true && boundedOrigins.length > 0
          ? { allowInitialIdpRedirect: true }
          : {}),
        credentials: {
          username: resolvedCreds.username,
          password: resolvedCreds.password,
        },
        selectors: {
          ...(parsed.auth.usernameSelector ? { username: parsed.auth.usernameSelector } : {}),
          ...(parsed.auth.passwordSelector ? { password: parsed.auth.passwordSelector } : {}),
          ...(parsed.auth.submitSelector ? { submit: parsed.auth.submitSelector } : {}),
        },
        successIndicator: parsed.auth.successUrlContains
          ? { urlContains: parsed.auth.successUrlContains }
          : {},
      };
    } else if (parsed.auth?.type === 'storage-state') {
      authConfig = {
        type: 'storage-state',
        path: parsed.auth.path,
        allowedRootDir: defaultMcpStorageStateRoot(),
        requireOwnerOnly: true,
        strictAllEntriesApproved: true,
        requireExactCookieHosts: true,
        ...(verifiedAuthOrigins ? { allowedOrigins: verifiedAuthOrigins } : {}),
      };
    }

    let repoScan;
    let apiSurface;
    let effectiveManifest = parsed.manifest;
    if (parsed.repoPath) {
      const absRepo = validateAbsoluteRepoPath(parsed.repoPath);
      repoScan = await scanRepo(absRepo, PINNED_REPO_SCAN);
      apiSurface = await discoverApiSurfaceWithRepo(absRepo, repoScan, {
        enableTier3: false,
        budgets: PINNED_REPO_SCAN,
      });
      if (!effectiveManifest) {
        effectiveManifest = await inferProductManifestFromRepo({ repoPath: absRepo });
      }
    }

    const result = await discoverAuthenticatedSuite({
      url: parsed.url,
      manifest: effectiveManifest,
      existingFeatures: parsed.existingFeatures ?? [],
      auth: authConfig,
      maxPages: parsed.maxPages,
      timeoutMs: parsed.timeoutMs,
      enableFakeMediaStream: parsed.enableFakeMediaStream === true,
      readOnlyMode: true,
      networkPolicy: buildMcpBrowserNetworkPolicy(),
      repoScan,
      apiSurface,
    });

    log.info(
      `qulib_discover_suite done routes=${result.routeInventory.routes.length} archetypes=${result.detectedArchetypes.length} score=${result.before.suiteMaturityScore}->${result.after.suiteMaturityScore}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      err instanceof z.ZodError ||
      msg.includes('Secret-free') ||
      msg.includes('repoPath must') ||
      msg.includes('QULIB_MCP_ALLOWED_ROOTS')
    ) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    if (
      msg.includes('Network policy violation') ||
      msg.includes('Security violation:') ||
      msg.includes('Refusing credential')
    ) {
      return toolError('QULIB_POLICY_VIOLATION', msg, undefined);
    }
    log.error(`qulib_discover_suite failed: ${msg}`);
    return toolError('QULIB_SUITE_DISCOVER_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_discover_suite',
  {
    description:
      'Authenticated post-login QA suite discovery & 4-gate refinement pipeline (noEgress: true, zero LLM calls): authenticates via pre-captured storage-state or opaque credentialsHandle, crawls routes via PlaywrightExplorer capturing live UI archetype & XHR API signals, runs detectUiArchetypesAndPitfalls + benchmarkAndRefineSuite, and returns refined & generated .feature specs.',
    inputSchema: DiscoverSuiteInputSchema,
  },
  handleDiscoverSuite
);

export const CompileExecutableSpecsInputSchema = z.object({
  manifest: QulibProductManifestSchema.describe('Validated secret-free QulibProductManifest'),
  features: z
    .array(FeatureDocumentMcpSchema)
    .min(1)
    .max(200)
    .describe('Gherkin FeatureDocument[] array to compile into ready-to-run executable test artifacts'),
  targetRunner: z
    .enum(['cypress-cucumber', 'playwright'])
    .optional()
    .describe('Target runner ("cypress-cucumber" | "playwright"; defaults from manifest.standards.fe.runner)'),
});

export async function handleCompileExecutableSpecs(
  input: z.infer<typeof CompileExecutableSpecsInputSchema>
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  try {
    const parsed = CompileExecutableSpecsInputSchema.parse(input);
    const result = compileExecutableSpecBundle({
      manifest: parsed.manifest,
      features: parsed.features,
      ...(parsed.targetRunner ? { targetRunner: parsed.targetRunner } : {}),
    });
    log.info(
      `qulib_compile_executable_specs done runner=${result.targetRunner} files=${result.files.length} violations=${result.violationCount}`
    );
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof z.ZodError || msg.includes('Secret-free')) {
      return toolError('QULIB_INPUT_INVALID', msg, undefined);
    }
    log.error(`qulib_compile_executable_specs failed: ${msg}`);
    return toolError('QULIB_COMPILE_SPECS_FAILED', msg, safeErrorDetail(err));
  }
}

mcpServer.registerTool(
  'qulib_compile_executable_specs',
  {
    description:
      'Deterministic Build->Ready Executable Spec Compiler: compiles FeatureDocument[] + QulibProductManifest into ready-to-run A+ Principal-QE cypress-cucumber or playwright test files (Page Objects, cy.session/cy.origin or storageState auth helpers, cy.intercept/waitForResponse waits, and dual-canvas 2D getImageData blank-viewport pixel-luminance oracles), self-verified with 0 standards violations. Zero LLM calls.',
    inputSchema: CompileExecutableSpecsInputSchema,
  },
  handleCompileExecutableSpecs
);

async function startMcpServer(): Promise<void> {
  // Local OSS stdio contract: unlock all tools by default unless running in hosted
  // gateway mode (QULIB_HOSTED_MODE=1) or when an explicit TAP_TIER is set.
  if (!process.env[TAP_TIER_ENV] && process.env.QULIB_HOSTED_MODE !== '1') {
    process.env[TAP_TIER_ENV] = 'enterprise';
  }
  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (isDirectExecution) {
  await startMcpServer();
}
