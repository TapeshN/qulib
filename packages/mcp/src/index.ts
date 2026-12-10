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
  analyzeRunDiff,
  loadGapAnalysisFile,
  detectPromptLeakage,
  scoreBugReport,
  scoreDecisions,
  loadDecisionForks,
  validateSpecConformance,
  computeBlastRadius,
  HttpUrlSchema,
  isLoopbackUrl,
  sanitizeUrlForOutput,
  defaultMcpStorageStateRoot,
  isOperatorNoEgressEnforced,
  buildMcpBrowserNetworkPolicy,
  parseAllowedFilesystemRootsEnv,
} from '@qulib/core';
import type {
  AnalyzeDiffResult,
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
import { safeErrorDetail, toolError } from './tool-error.js';
import { getJudgeRateLimiter, sessionKey } from './rate-limit.js';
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

// NOTE: MCP `auth` shape intentionally flattens the core `AuthConfigSchema` so an LLM
// can populate it without nested objects. We translate it back into core's nested
// `AuthConfig` (with `credentials: { username, password }` and `selectors: { ... }`)
// before passing it to `analyzeApp` below. If core's `AuthConfigSchema` changes, mirror
// the change here. Drift is allowed because the surfaces serve different consumers
// (LLM tool input vs internal harness contract), but the translation must stay 1:1.
const FormLoginMcpAuthSchema = z.object({
  type: z.literal('form-login'),
  loginUrl: HttpUrlSchema,
  allowedAuthOrigins: z
    .array(HttpUrlSchema)
    .max(20)
    .optional()
    .describe('Explicitly approved separate identity-provider origins allowed to receive form credentials.'),
  username: z.string().max(512),
  password: z.string().max(1024),
  usernameSelector: z.string().max(512),
  passwordSelector: z.string().max(512),
  submitSelector: z.string().max(512),
  successUrlContains: z.string().max(512).optional(),
});

const StorageStateMcpAuthSchema = z.object({
  type: z.literal('storage-state'),
  path: z
    .string()
    .min(1)
    .max(512)
    .describe(
      'Session handle or relative filename inside the authorized MCP session root (~/.qulib/sessions or QULIB_MCP_STORAGE_STATE_DIR).'
    ),
  allowedOrigins: z.array(HttpUrlSchema).max(20).optional(),
});

const LoopbackHttpUrlSchema = HttpUrlSchema.refine((u) => isLoopbackUrl(u), {
  message: 'llmBaseUrl must be a loopback HTTP(S) URL (127.0.0.1, localhost, or ::1)',
});

const AnalyzeInputSchema = z.object({
  url: HttpUrlSchema,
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

function assertWithinConfiguredMcpRoots(absPath: string, label: string): void {
  const allowedRoots = parseAllowedFilesystemRootsEnv();
  if (!allowedRoots || allowedRoots.length === 0) return;

  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(absPath);
  } catch {
    canonicalTarget = resolve(absPath);
  }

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
      return;
    }
  }
  throw new Error(`${label} must reside within configured QULIB_MCP_ALLOWED_ROOTS`);
}

function validateAbsoluteRepoPath(repoPath: string): string {
  const norm = normalize(repoPath.trim());
  if (!norm || norm === '.' || norm.includes('..')) {
    throw new Error('repoPath must be absolute and must not contain path traversal segments');
  }
  if (!isAbsolute(norm)) {
    throw new Error('repoPath must be an absolute path on the MCP host');
  }
  const abs = resolve(norm);
  assertWithinConfiguredMcpRoots(abs, 'repoPath');
  return abs;
}

function willInvokeCloudLlm(opts: {
  enabled: boolean;
  noEgress?: boolean;
  llmProvider?: string;
  requireApiKey?: boolean;
}): boolean {
  if (!opts.enabled) return false;
  if (isOperatorNoEgressEnforced() || opts.noEgress === true) return false;
  if (opts.llmProvider === 'ollama') return false;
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
  url: HttpUrlSchema.describe('Full HTTP(S) URL of the deployed app or login page'),
  timeoutMs: z.number().int().positive().max(120000).optional().describe('Navigation timeout in milliseconds (default 20000, max 120000)'),
});

const DetectAuthToolInputSchema = z.object({
  url: HttpUrlSchema.describe('Full HTTP(S) URL of the deployed app or login page'),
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
  'Use this BEFORE analyze_app when scanning unfamiliar apps. Returns all detected sign-in paths with per-path requirements describing what credentials or actions the agent must collect from the user before calling analyze_app. Combines built-in OAuth/SSO labels, user-local patterns from ~/.qulib/providers.json, and heuristic unknown buttons.';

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

    if (
      willInvokeCloudLlm({
        enabled: input.enableLlmScenarios !== false,
        noEgress: input.noEgress,
        llmProvider: input.llmProvider,
      })
    ) {
      const limited = enforceJudgeRateLimit('qulib_analyze_app', extra, 1);
      if (limited) return limited;
      releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
      if (!releaseConcurrency) {
        return toolError(
          'QULIB_RATE_LIMITED',
          'Maximum concurrent cloud LLM operations reached. Retry shortly.'
        );
      }
    }

    const successIndicator =
      input.auth?.type === 'form-login' &&
      input.auth.successUrlContains !== undefined &&
      input.auth.successUrlContains !== ''
        ? { urlContains: input.auth.successUrlContains }
        : {};

    const authConfig =
      input.auth?.type === 'form-login'
        ? {
            type: 'form-login' as const,
            loginUrl: input.auth.loginUrl,
            ...(input.auth.allowedAuthOrigins && { allowedAuthOrigins: input.auth.allowedAuthOrigins }),
            credentials: { username: input.auth.username, password: input.auth.password },
            selectors: {
              username: input.auth.usernameSelector,
              password: input.auth.passwordSelector,
              submit: input.auth.submitSelector,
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
              ...(input.auth.allowedOrigins && { allowedOrigins: input.auth.allowedOrigins }),
            }
          : undefined;

    const harnessConfig: HarnessConfig = {
      maxPagesToScan: input.maxPagesToScan ?? 10,
      maxDepth: 3,
      minPagesForConfidence: 3,
      timeoutMs: input.timeoutMs ?? 30000,
      retryCount: 0,
      llmTokenBudget: input.llmTokenBudget ?? input.llmMaxOutputTokensPerCall ?? 4096,
      llmMaxOutputTokensPerCall: input.llmMaxOutputTokensPerCall,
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
      const repo = await scanRepo(abs);
      const maturity = computeAutomationMaturity(repo);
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

const ScaffoldTestsInputSchema = z.object({
  url: HttpUrlSchema.describe('HTTP(S) URL of the deployed web app to scaffold tests for'),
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

  let releaseConcurrency: (() => void) | null = null;
  if (!journeyScenarios && willInvokeCloudLlm({ enabled: true })) {
    const limited = enforceJudgeRateLimit('qulib_scaffold_tests', extra, 1);
    if (limited) return limited;
    releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
    if (!releaseConcurrency) {
      return toolError(
        'QULIB_RATE_LIMITED',
        'Maximum concurrent cloud LLM operations reached. Retry shortly.'
      );
    }
  }

  try {
    const recipesLog = recipes && recipes.length > 0 ? ` recipes=[${recipes.join(',')}]` : '';
    const journeysLog = journeyScenarios ? ` journeys=${journeyScenarios.scenarios.length}` : '';
    log.info(`qulib_scaffold_tests url=${sanitizeUrlForOutput(url)} framework=${framework ?? 'cypress-e2e'} maxPagesToScan=${maxPagesToScan ?? 10}${recipesLog}${journeysLog}`);
    const result = await scaffoldTests(url, {
      framework: framework ?? 'cypress-e2e',
      maxPagesToScan: maxPagesToScan ?? 10,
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

mcpServer.registerTool(
  'qulib_score_api',
  {
    description:
      'Discover API endpoints in a repository and score their test coverage. Returns an api-test-coverage dimension score (0–100) with per-endpoint contextual evidence — which endpoints are covered by tests and which are not. Discovery is evidence-only: Tier1=OpenAPI/Swagger specs, Tier2=framework routes (Next.js App-Router route.ts exports, Pages API routes, Express, Fastify, Hono, NestJS decorators), Tier3=heuristic opt-in (tRPC). Never fabricates endpoints. Returns "not_applicable" when no API endpoints are found.',
    inputSchema: ScoreApiInputSchema,
  },
  async ({ repoPath, enableTier3, includeEndpointDetail }) => {
    try {
      const abs = validateAbsoluteRepoPath(repoPath);
      log.info(`qulib_score_api repoPath=${abs} enableTier3=${enableTier3 ?? false}`);

      const repo = await scanRepo(abs);
      const apiSurfaceResult = await discoverApiSurfaceWithRepo(abs, repo, {
        enableTier3: enableTier3 ?? false,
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
);

// ---------------------------------------------------------------------------
// qulib_score_confidence — P3 Release Confidence Aggregator
// Composes existing collectors (analyze_app, qulib_score_automation,
// qulib_score_api) into one fused Release Confidence verdict. Honors the
// tool-explosion guardrail by composing, not fanning out (index.ts lines 4–10).
// ---------------------------------------------------------------------------

const ScoreConfidenceInputSchema = z.object({
  url: HttpUrlSchema.optional().describe('HTTP(S) URL of the deployed app to analyze (runs analyze_app if provided)'),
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
      ref: z.string().optional(),
      tenantId: z.string().optional(),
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
    .optional()
    .describe('Change types in this release — drives witness-coverage gap analysis'),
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
      const safeUrlRef = url ? sanitizeUrlForOutput(url) : undefined;
      const subjectRef = subject?.ref ?? safeUrlRef ?? repoPath ?? 'unknown';
      const subjectKind = subject?.kind ?? (url && repoPath ? 'release' : url ? 'app' : 'repo');
      const tenantId = subject?.tenantId ?? 'default';
      const confidenceSubject = { kind: subjectKind, ref: subjectRef, tenantId };

      // Collect evidence from whichever collectors apply.
      let analyzeResult: Awaited<ReturnType<typeof analyzeApp>> | undefined;
      let maturityResult: Awaited<ReturnType<typeof computeAutomationMaturity>> | undefined;
      let apiCoverageResult: Awaited<ReturnType<typeof computeApiCoverage>> | undefined;
      let blastRadiusResult: BlastRadiusResult | undefined;

      if (repoPath) {
        const abs = validateAbsoluteRepoPath(repoPath);
        log.info(`qulib_score_confidence: running qulib_score_automation + qulib_score_api repoPath=${abs}`);
        const repo = await scanRepo(abs);
        maturityResult = computeAutomationMaturity(repo);
        const apiSurface = await discoverApiSurfaceWithRepo(abs, repo, { enableTier3: false });
        apiCoverageResult = computeApiCoverage(repo, apiSurface);
        if (diffRef) {
          blastRadiusResult = await computeBlastRadius(abs, {
            diffRef,
            repoAnalysis: repo,
            apiSurface,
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
      });

      // Run the pure scorer.
      const rc = computeReleaseConfidence(confidenceInput);

      // Build the response payload (Release Confidence view is always included).
      const payload: Record<string, unknown> = { releaseConfidence: rc };

      if (includeViews?.replay) {
        const { buildReplay } = await import('@qulib/core');
        payload['replay'] = buildReplay(confidenceInput, rc);
      }

      if (includeViews?.provenance) {
        payload['provenance'] = computeProvenanceScore(
          {
            subject: confidenceSubject,
            evidence: confidenceInput.evidence,
            policy: provenancePolicy as Parameters<typeof computeProvenanceScore>[0]['policy'],
            changeTypes,
          },
          rc.computedAt,
          { requireReceipts: true }
        );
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

const ScoreProvenanceInputSchema = z.object({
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
        evidence: z.array(z.string()),
        recommendations: z.array(z.string()).optional(),
        reason: z.string().optional(),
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
    .describe('Evidence bundle to grade — same shape as Release Confidence evidence items'),
  subject: z
    .object({
      kind: z.enum(['release', 'pr', 'deploy', 'app', 'repo']).default('release'),
      ref: z.string(),
      tenantId: z.string().optional(),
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
    .optional()
    .describe('Change types in this release for witness-coverage taxonomy'),
  policy: z
    .object({
      wsrShipThreshold: z.number().min(0).max(1).optional(),
      staleAfterSeconds: z.number().positive().optional(),
      freshThresholdSeconds: z.number().positive().optional(),
    })
    .optional()
    .describe('Provenance rubric policy (WSR ship threshold, TTL decay windows)'),
});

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
  async ({ evidence, subject, changeTypes, policy }) => {
    try {
      const normalizedEvidence = evidence.map((item) => ({
        ...item,
        applicability: item.applicability ?? ('applicable' as const),
        blocking: item.blocking ?? false,
        recommendations: item.recommendations ?? [],
      }));

      const ps = computeProvenanceScore(
        {
          subject: {
            kind: subject.kind,
            ref: subject.ref,
            tenantId: subject.tenantId ?? 'default',
          },
          evidence: normalizedEvidence,
          changeTypes,
          policy: policy as Parameters<typeof computeProvenanceScore>[0]['policy'],
        },
        undefined,
        { requireReceipts: true }
      );

      log.info(
        `qulib_score_provenance done wsr=${ps.wsr ?? 'null'} shipGate=${ps.shipGate} ` +
          `witnessed=${ps.witnessedMass.toFixed(3)} claimed=${ps.claimedMass.toFixed(3)} stale=${ps.staleMass.toFixed(3)}`
      );

      return {
        content: [{ type: 'text', text: JSON.stringify({ provenance: ps }, null, 2) }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`qulib_score_provenance failed: ${msg}`);
      return toolError('QULIB_PROVENANCE_FAILED', msg, safeErrorDetail(err));
    }
  }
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
    const allowedRoots = parseAllowedFilesystemRootsEnv();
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
      const blastRadius = await computeBlastRadius(abs, { diffRef: ref });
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

mcpServer.registerTool(
  'qulib_detect_prompt_leakage',
  {
    description:
      'Scan a captured page surface (HTML body, inline scripts, HTML comments, meta tags, response headers) for signals that an AI system prompt or agent instructions are inadvertently exposed to the public. Conservative — requires corroborating signals to minimise false positives. Returns an array of prompt-leakage Gaps (may be empty when nothing is detected). Each Gap includes severity (critical/high/medium), evidence, and a remediation recommendation.',
    inputSchema: DetectPromptLeakageInputSchema,
  },
  async ({ path, bodySnippet, headers }) => {
    try {
      log.info(`qulib_detect_prompt_leakage path=${path}`);
      const gaps = detectPromptLeakage({ path, bodySnippet, headers });
      log.info(`qulib_detect_prompt_leakage done gapsFound=${gaps.length}`);
      return {
        content: [{ type: 'text', text: JSON.stringify({ path, gapsFound: gaps.length, gaps }, null, 2) }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`qulib_detect_prompt_leakage failed: ${msg}`);
      return toolError('QULIB_PROMPT_LEAKAGE_FAILED', msg, safeErrorDetail(err));
    }
  }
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
  cost = 1
): { content: [{ type: 'text'; text: string }] } | null {
  const decision = getJudgeRateLimiter().tryConsume(sessionKey(extra), cost);
  if (decision.allowed) return null;
  const retryAfterSec = Math.ceil(decision.retryAfterMs / 1000);
  log.warn(`${toolName} rate-limited: cost=${cost} limit=${decision.limit}/min retryAfterMs=${decision.retryAfterMs}`);
  return toolError(
    'QULIB_RATE_LIMITED',
    `Judge/LLM call rate limit exceeded (requested ${cost} call(s), limit ${decision.limit}/min). Retry in ${retryAfterSec}s.`
  );
}

export async function handleScoreBugReport(
  input: z.infer<typeof ScoreBugReportInputSchema>,
  extra?: { sessionId?: string }
): Promise<{ content: [{ type: 'text'; text: string }] }> {
  const limited = enforceJudgeRateLimit('qulib_score_bug_report', extra, 1);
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
    const result = await scoreBugReport(input);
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
  const limited = enforceJudgeRateLimit('qulib_score_decisions', extra, 1);
  if (limited) return limited;

  const entitlementCtx = resolveEntitlementContext();
  let entitlementNotice: ReturnType<typeof buildEntitlementNotice> | undefined;
  let enableLlmJudge = input.enableLlmJudge;
  if (enableLlmJudge === true && !tierAllows(entitlementCtx.tier, 'score_decisions_deep')) {
    entitlementNotice = buildEntitlementNotice(entitlementCtx, 'score_decisions_deep');
    enableLlmJudge = false;
    log.warn(`qulib_score_decisions entitlement-shallow tier=${entitlementCtx.tier}`);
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

    if (
      willInvokeCloudLlm({
        enabled: enableLlmJudge === true,
        requireApiKey: false,
      })
    ) {
      if (forks.length > MAX_MCP_DECISION_LLM_FORKS) {
        throw new Error(
          `forks file exceeds maximum LLM-judged fork count (${MAX_MCP_DECISION_LLM_FORKS}); split the file or run deterministic scoring.`
        );
      }
      const extraCalls = Math.max(0, forks.length - 1);
      if (extraCalls > 0) {
        const batchLimited = enforceJudgeRateLimit('qulib_score_decisions', extra, extraCalls);
        if (batchLimited) return batchLimited;
      }
      releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
      if (!releaseConcurrency) {
        return toolError(
          'QULIB_RATE_LIMITED',
          'Maximum concurrent cloud LLM operations reached. Retry shortly.'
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

const ValidateSpecInputSchema = z.object({
  requirements: z
    .array(SpecRequirementMcpSchema)
    .min(1)
    .max(100)
    .describe('List of requirements to grade (1–100). Each has an id and text.'),
  observed: z.object({
    url: z.string().optional().describe('URL of the app that was observed (informational)'),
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

  let releaseConcurrency: (() => void) | null = null;
  if (
    willInvokeCloudLlm({
      enabled: effectiveInput.enableLlmJudge === true,
      noEgress: effectiveInput.noEgress,
      llmProvider: effectiveInput.llmProvider,
      requireApiKey: false,
    })
  ) {
    const projectedCalls = Math.max(1, effectiveInput.requirements.length);
    const limited = enforceJudgeRateLimit('qulib_validate_spec', extra, projectedCalls);
    if (limited) return limited;
    releaseConcurrency = getJudgeRateLimiter().tryAcquireConcurrency();
    if (!releaseConcurrency) {
      return toolError(
        'QULIB_RATE_LIMITED',
        'Maximum concurrent cloud LLM operations reached. Retry shortly.'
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
