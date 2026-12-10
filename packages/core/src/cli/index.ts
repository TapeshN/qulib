#!/usr/bin/env node
import { Command } from 'commander';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';

const requirePkg = createRequire(import.meta.url);
const pkg = requirePkg('../../package.json') as { version: string };
import { HarnessConfigSchema, type HarnessConfig } from '../schemas/config.schema.js';

/**
 * Built-in fallback used when no --config is passed AND the default qulib.config.ts
 * is absent from the working directory. Mirrors the values in packages/core/qulib.config.ts
 * so `npx @qulib/core analyze --url ... --ephemeral` works in any directory.
 *
 * An EXPLICIT --config pointing at a missing file is always a hard error.
 * This constant lives in the CLI layer — schemas remain additive-only and required
 * fields are NOT converted to defaulted ones.
 */
export const DEFAULT_HARNESS_CONFIG: HarnessConfig = {
  maxPagesToScan: 20,
  maxDepth: 3,
  minPagesForConfidence: 3,
  timeoutMs: 30000,
  retryCount: 2,
  llmTokenBudget: 4000,
  testGenerationLimit: 10,
  enableLlmScenarios: true,
  readOnlyMode: true,
  requireHumanReview: true,
  failOnConsoleError: false,
  explorer: 'playwright',
  defaultAdapter: 'playwright',
  adapters: ['playwright'],
};
import { analyzeApp } from '../analyze.js';
import { toAgentSummary } from '../agent-summary.js';
import { detectAuth } from '../tools/auth/detect.js';
import { exploreAuth } from '../tools/auth/explore.js';
import {
  assertExactlyOneCredentialSource,
  loadOwnerOnlyCredentialsFile,
  resolveAuthLoginConfig,
} from './auth-login-resolve.js';
import { runAutomatedAuthLogin } from './auth-login-run.js';
import { registerScaffoldCommand } from './scaffold-run.js';
import { registerScoreAutomationCommand } from './score-automation-run.js';
import { registerConfidenceCommand } from './confidence-run.js';
import { registerBaselineCommand } from './baseline-run.js';
import { registerAnalyzeDiffCommand } from './analyze-diff-run.js';
import { registerSpecValidateCommand } from './spec-validate-run.js';
import { registerScoreDecisionsCommand } from './score-decisions-run.js';
import { registerScoreBugReportCommand } from './score-bug-report-run.js';
import { registerGenerateCypressCommand } from './generate-cypress-run.js';
import { registerJourneyHealthCommand } from './journey-health-run.js';
import { registerBlastRadiusCommand } from './blast-radius-run.js';
import { computeBlastRadius } from '../tools/repo/blast-radius.js';

const program = new Command();
const AnalyzeUrlSchema = z.string().url();
type AnalyzeMode = 'url-only' | 'url-repo';

const FormLoginCliSchema = z.object({
  loginUrl: z.string().url(),
  username: z.string().min(1),
  password: z.string(),
  usernameSelector: z.string().min(1),
  passwordSelector: z.string().min(1),
  submitSelector: z.string().min(1),
});

/**
 * Load a harness config from a file path.
 *
 * When `explicit` is false (the user did not pass --config) and the file does
 * not exist, this returns DEFAULT_HARNESS_CONFIG silently rather than crashing.
 * An explicit --config that points at a missing file is always a hard error.
 */
async function loadConfigFile(relativePath: string, explicit: boolean): Promise<HarnessConfig> {
  const configPath = resolve(process.cwd(), relativePath);

  // Implicit default + file absent → use built-in fallback, no crash.
  if (!explicit) {
    const { existsSync } = await import('node:fs');
    if (!existsSync(configPath)) {
      console.error(
        '[qulib] No qulib.config.ts found in the working directory; using built-in default config. ' +
          'Pass --config <file> to supply your own.'
      );
      return DEFAULT_HARNESS_CONFIG;
    }
  }

  const href = pathToFileURL(configPath).href;
  let configModule: { default?: unknown };
  try {
    configModule = await import(href);
  } catch (err) {
    // Plain node (the published CLI) cannot import a .ts config directly.
    if (
      !configPath.endsWith('.ts') ||
      (err as NodeJS.ErrnoException).code !== 'ERR_UNKNOWN_FILE_EXTENSION'
    ) {
      throw err;
    }
    configModule = await importTsConfigViaTsx(configPath, href);
  }
  return HarnessConfigSchema.parse(configModule.default);
}

async function importTsConfigViaTsx(
  configPath: string,
  href: string
): Promise<{ default?: unknown }> {
  let tsImport: typeof import('tsx/esm/api').tsImport;
  try {
    ({ tsImport } = await import('tsx/esm/api'));
  } catch {
    throw new Error(
      `"${configPath}" is a TypeScript config, which this Node runtime cannot import directly. ` +
        'Install tsx (npm i -D tsx) or point --config at a .js or .mjs config file.'
    );
  }
  return tsImport(href, import.meta.url);
}

function redactConfigForLog(config: HarnessConfig): Record<string, unknown> {
  const base = { ...config } as Record<string, unknown>;
  if (config.auth?.type === 'form-login') {
    base.auth = {
      ...config.auth,
      credentials: {
        username: '***',
        password: '***',
      },
    };
  }
  if (config.auth?.type === 'storage-state') {
    base.auth = { type: 'storage-state', path: '<provided>' };
  }
  return base;
}

async function mergeAuthFromCli(
  config: HarnessConfig,
  options: {
    authStorageState?: string;
    allowedOrigins?: string[];
    authFormLogin?: boolean;
    loginUrl?: string;
    username?: string;
    authCredentialsFile?: string;
    usernameSelector?: string;
    passwordSelector?: string;
    submitSelector?: string;
  }
): Promise<HarnessConfig> {
  if (options.authStorageState && options.authFormLogin) {
    throw new Error('Use either --auth-storage-state or --auth-form-login, not both.');
  }
  if (options.authStorageState) {
    return {
      ...config,
      auth: {
        type: 'storage-state',
        path: options.authStorageState,
        ...(options.allowedOrigins && options.allowedOrigins.length > 0
          ? { allowedOrigins: options.allowedOrigins }
          : {}),
      },
    };
  }
  if (options.authFormLogin) {
    const credFile = options.authCredentialsFile ?? process.env.QULIB_AUTH_CREDENTIALS_FILE;
    let resolvedUsername = options.username ?? process.env.QULIB_AUTH_USERNAME;
    let resolvedPassword = process.env.QULIB_AUTH_PASSWORD;

    if (credFile && credFile.trim()) {
      const credsFromFile = await loadOwnerOnlyCredentialsFile(credFile);
      resolvedUsername = resolvedUsername ?? credsFromFile.username ?? credsFromFile.email;
      resolvedPassword = credsFromFile.password ?? resolvedPassword;
    }

    if (!resolvedPassword) {
      throw new Error(
        'Form login requires credentials supplied outside process argv: pass --auth-credentials-file <owner-only-0600-json-path> ' +
          '(or set QULIB_AUTH_CREDENTIALS_FILE / QULIB_AUTH_PASSWORD).'
      );
    }

    const parsed = FormLoginCliSchema.parse({
      loginUrl: options.loginUrl,
      username: resolvedUsername,
      password: resolvedPassword,
      usernameSelector: options.usernameSelector,
      passwordSelector: options.passwordSelector,
      submitSelector: options.submitSelector,
    });
    return {
      ...config,
      auth: {
        type: 'form-login',
        loginUrl: parsed.loginUrl,
        credentials: { username: parsed.username, password: parsed.password },
        selectors: {
          username: parsed.usernameSelector,
          password: parsed.passwordSelector,
          submit: parsed.submitSelector,
        },
        successIndicator: {},
      },
    };
  }
  return config;
}

async function runAnalyze(options: {
  url: string;
  repo?: string;
  configFile?: string;
  ephemeral?: boolean;
  agentSummary?: boolean;
  skipAuthDetection?: boolean;
  authStorageState?: string;
  allowedOrigins?: string[];
  authFormLogin?: boolean;
  loginUrl?: string;
  username?: string;
  authCredentialsFile?: string;
  usernameSelector?: string;
  passwordSelector?: string;
  submitSelector?: string;
  readOnly?: boolean;
  noEgress?: boolean;
  llmProvider?: 'anthropic' | 'ollama';
  llmModel?: string;
  llmBaseUrl?: string;
  diff?: string;
}): Promise<void> {
  if (options.ephemeral && options.agentSummary) {
    throw new Error('Use either --agent-summary or --ephemeral, not both — pick one stdout output mode.');
  }
  const validatedUrl = AnalyzeUrlSchema.parse(options.url);
  const mode: AnalyzeMode = options.repo ? 'url-repo' : 'url-only';
  // configFile is undefined when --config was not explicitly passed (Commander
  // no longer sets a default on the flag so we can distinguish the two cases).
  const configFileExplicit = options.configFile !== undefined;
  const baseConfig = await loadConfigFile(options.configFile ?? 'qulib.config.ts', configFileExplicit);
  const authMerged = await mergeAuthFromCli(baseConfig, options);
  let priorityPaths: string[] | undefined;
  if (options.repo && options.diff) {
    const br = await computeBlastRadius(resolve(process.cwd(), options.repo), {
      diffRef: options.diff,
    });
    if (br.affectedRoutes.length > 0) {
      priorityPaths = br.affectedRoutes;
    }
  }
  const config: HarnessConfig = {
    ...authMerged,
    ...(options.readOnly === false ? { readOnlyMode: false } : {}),
    ...(options.noEgress ? { noEgress: true } : {}),
    ...(options.llmProvider ? { llmProvider: options.llmProvider } : {}),
    ...(options.llmModel ? { llmModel: options.llmModel } : {}),
    ...(options.llmBaseUrl ? { llmBaseUrl: options.llmBaseUrl } : {}),
    ...(priorityPaths ? { priorityPaths } : {}),
  };
  const ephemeral = options.ephemeral ?? false;
  const agentSummary = options.agentSummary ?? false;
  const writeArtifacts = !ephemeral && !agentSummary;

  if (ephemeral) {
    console.error('[qulib] Ephemeral mode: no disk writes; full result JSON on stdout');
  } else if (agentSummary) {
    console.error('[qulib] Agent-summary mode: no disk writes; agent gate JSON on stdout');
  } else {
    console.log('[qulib] Detected mode:', mode);
    console.log('[qulib] Active config:', redactConfigForLog(config));
  }

  const result = await analyzeApp({
    url: validatedUrl,
    repoPath: options.repo,
    config,
    writeArtifacts,
    skipAuthDetection: options.skipAuthDetection,
  });

  if (agentSummary) {
    console.log(JSON.stringify(toAgentSummary(result), null, 2));
    return;
  }
  if (ephemeral) {
    console.log(
      JSON.stringify(
        {
          status: result.status,
          coverageScore: result.coverageScore,
          releaseConfidence: result.releaseConfidence,
          gaps: result.gaps,
          gapAnalysis: result.gapAnalysis,
          discoveredRoutes: result.routeInventory,
          publicSurface: result.publicSurface,
          repoInventory: result.repoInventory,
          decisionLog: result.decisionLog,
          ...(result.detectedAuth !== undefined && { detectedAuth: result.detectedAuth }),
        },
        null,
        2
      )
    );
  }
}

program
  .name('qulib')
  .description('Qulib — QA harness')
  .version(pkg.version);

// Q2 (CLIs + evals): each new CLI surface owns its own file and self-registers
// here, so the scaffold and score-automation commands never edit index.ts
// concurrently. Implemented in scaffold-run.ts / score-automation-run.ts.
registerScaffoldCommand(program);
registerScoreAutomationCommand(program);
registerConfidenceCommand(program);
registerBaselineCommand(program);
registerAnalyzeDiffCommand(program);
registerSpecValidateCommand(program);
registerScoreDecisionsCommand(program);
registerScoreBugReportCommand(program);
registerGenerateCypressCommand(program);
registerJourneyHealthCommand(program);
registerBlastRadiusCommand(program);

program
  .command('clean')
  .description('Remove all generated reports and scan state')
  .action(async () => {
    const fs = await import('node:fs/promises');
    const targets = ['output', '.scan-state'];
    for (const target of targets) {
      try {
        await fs.rm(target, { recursive: true, force: true });
        console.log(`[qulib] removed ${target}/`);
      } catch (err) {
        console.error(`[qulib] failed to remove ${target}/: ${String(err)}`);
      }
    }
    await fs.mkdir('output', { recursive: true });
    await fs.writeFile(
      'output/.gitkeep',
      'This folder is generated by `qulib analyze`. It contains report.json, report.md,\nand a `generated/` subfolder with test scaffolds. Run `qulib clean` to reset.\n',
      'utf8'
    );
    await fs.mkdir('.scan-state', { recursive: true });
    await fs.writeFile('.scan-state/.gitkeep', '', 'utf8');
    console.log('[qulib] clean complete');
  });

const costCmd = program.command('cost').description('Cost intelligence helpers');
costCmd
  .command('doctor')
  .description('Print Cost Intelligence from output/report.json (run analyze without --ephemeral first)')
  .option('--report <file>', 'Path to report.json relative to cwd', 'output/report.json')
  .action(async (opts: { report: string }) => {
    const { runCostDoctor } = await import('./cost-doctor.js');
    await runCostDoctor(opts.report);
  });

program
  .command('analyze')
  .description('Analyze an app for quality gaps')
  .requiredOption('--url <url>', 'Base URL of the app to analyze')
  .option('--repo <path>', 'Path to the app repo')
  .option('--prd <path>', 'Path to a PRD markdown file')
  .option('--config <file>', 'Path to config file (relative to cwd; defaults to qulib.config.ts if present, otherwise built-in defaults are used)')
  .option(
    '--adapter <type>',
    'Override default test adapter (playwright, cypress-e2e, cypress-component, api)',
    'playwright'
  )
  .option('--ephemeral', 'Do not write to disk — return full report as JSON on stdout (use for MCP/CI)', false)
  .option('--agent-summary', 'Do not write to disk — return the compact agent-summary gate JSON on stdout (pass/warn/fail with honesty notes). Mutually exclusive with --ephemeral.', false)
  .option('--skip-auth-detection', 'Crawl the public surface even if auth is detected (useful for sites with sign-in CTAs on public pages)', false)
  .option(
    '--auth-storage-state <path>',
    'Path to a storage state JSON file (use after `qulib auth init`)'
  )
  .option(
    '--allowed-origins <origins>',
    'Comma-separated additional approved HTTP(S) origins permitted inside --auth-storage-state (e.g. https://sso.example.com)'
  )
  .option('--auth-form-login', 'Use form-login; requires --login-url, --auth-credentials-file, and selectors', false)
  .option('--login-url <url>', 'Form login page URL (required with --auth-form-login)')
  .option('--username <user>', 'Optional form login username override (when not inside --auth-credentials-file)')
  .option(
    '--auth-credentials-file <path>',
    'Path to owner-only (chmod 600) JSON file {"username":"...","password":"..."} (keeps secrets out of shell history and process argv)'
  )
  .option('--username-selector <sel>', 'Selector for username field')
  .option('--password-selector <sel>', 'Selector for password field')
  .option('--submit-selector <sel>', 'Selector for submit control')
  .option('--no-read-only', 'Allow non-GET/HEAD/OPTIONS requests during exploration (for trusted GraphQL/POST-hydrated SPAs)')
  .option('--no-egress', 'Enforce local-only execution (blocks cloud LLM calls and non-loopback LLM endpoints)')
  .option('--llm-provider <provider>', 'LLM provider for scenario generation (anthropic | ollama)')
  .option('--llm-model <model>', 'Override LLM model identifier (e.g. qwen3.5:9b)')
  .option('--llm-base-url <url>', 'Loopback base URL for local Ollama provider (default http://127.0.0.1:11434)')
  .option('--diff <gitRef>', 'Prioritize crawling routes affected by a git diff ref (requires --repo)')
  .action(async (options) => {
    const authFormLogin = Boolean(options.authFormLogin);
    const loginUrl = options.loginUrl as string | undefined;
    if (!authFormLogin && loginUrl !== undefined) {
      throw new Error('--login-url is only valid with --auth-form-login');
    }
    if (authFormLogin && loginUrl === undefined) {
      throw new Error('--auth-form-login requires --login-url');
    }
    if (options.llmProvider && options.llmProvider !== 'anthropic' && options.llmProvider !== 'ollama') {
      throw new Error(`--llm-provider must be 'anthropic' or 'ollama' (got "${String(options.llmProvider)}")`);
    }
    // Note: Commander parses `--no-egress` as `options.egress === false` unless registered separately.
    const noEgressFlag = options.egress === false || options.noEgress === true;
    const allowedOrigins = typeof options.allowedOrigins === 'string'
      ? options.allowedOrigins.split(',').map((s: string) => s.trim()).filter(Boolean)
      : undefined;
    await runAnalyze({
      url: options.url,
      repo: options.repo,
      configFile: options.config,
      ephemeral: options.ephemeral,
      agentSummary: options.agentSummary,
      skipAuthDetection: Boolean(options.skipAuthDetection),
      authStorageState: options.authStorageState,
      allowedOrigins,
      authFormLogin,
      loginUrl,
      username: options.username,
      authCredentialsFile: options.authCredentialsFile,
      usernameSelector: options.usernameSelector,
      passwordSelector: options.passwordSelector,
      submitSelector: options.submitSelector,
      readOnly: options.readOnly as boolean | undefined,
      noEgress: noEgressFlag,
      llmProvider: options.llmProvider as 'anthropic' | 'ollama' | undefined,
      llmModel: options.llmModel as string | undefined,
      llmBaseUrl: options.llmBaseUrl as string | undefined,
      diff: options.diff as string | undefined,
    });
  });

program
  .command('explore-auth')
  .description('Explore all sign-in paths (OAuth, forms, magic link) for agent-driven setup before analyze')
  .requiredOption('--url <url>', 'URL of the app or login page')
  .option('--timeout <ms>', 'Navigation timeout in ms', '20000')
  .action(async (options) => {
    const result = await exploreAuth(options.url, parseInt(options.timeout, 10));
    console.log(JSON.stringify(result, null, 2));
  });

program
  .command('detect-auth')
  .description('Detect the authentication pattern used by a deployed web app')
  .requiredOption('--url <url>', 'URL of the app or login page')
  .option('--timeout <ms>', 'Page load timeout in ms', '15000')
  .action(async (options) => {
    const result = await detectAuth(options.url, parseInt(options.timeout, 10));
    console.log(JSON.stringify(result, null, 2));
  });

const authCmd = program.command('auth').description('Authentication helpers for scans');
const providersCmd = authCmd
  .command('providers')
  .description('User-local OAuth/SSO button patterns (~/.qulib/providers.json)');
providersCmd
  .command('list')
  .description('List user-local providers registered on this machine')
  .action(async () => {
    const { listUserProviders } = await import('../tools/auth/custom-providers.js');
    const providers = listUserProviders();
    console.log(JSON.stringify(providers, null, 2));
  });
providersCmd
  .command('add')
  .description('Register a custom provider pattern (case-insensitive regex source)')
  .requiredOption('--id <id>', 'Stable id (kebab-case), e.g. nq-login')
  .requiredOption('--label <label>', 'Human-readable label')
  .requiredOption('--pattern <regex>', 'Regex source, e.g. nq login')
  .action(async (opts: { id: string; label: string; pattern: string }) => {
    try {
      new RegExp(opts.pattern, 'i');
    } catch {
      throw new Error(`Invalid regex pattern: ${opts.pattern}`);
    }
    const { addUserProvider } = await import('../tools/auth/custom-providers.js');
    addUserProvider({ id: opts.id, label: opts.label, pattern: opts.pattern });
    console.log(`[qulib] Added provider "${opts.label}" (id: ${opts.id}) to ~/.qulib/providers.json`);
  });
providersCmd
  .command('remove')
  .description('Remove a user-local provider by id')
  .requiredOption('--id <id>', 'Provider id to remove')
  .action(async (opts: { id: string }) => {
    const { removeUserProvider } = await import('../tools/auth/custom-providers.js');
    const removed = removeUserProvider(opts.id);
    console.log(removed ? `[qulib] Removed "${opts.id}"` : `[qulib] No provider with id "${opts.id}" found`);
  });

authCmd
  .command('init')
  .description('Open a browser, let the user log in manually, save the storage state to a file for reuse')
  .requiredOption('--base-url <url>', 'The base URL of the app to log into')
  .option('--out <path>', 'Output file path for the storage state JSON', './qulib-storage-state.json')
  .option('--timeout <ms>', 'Maximum time to wait for the user to finish logging in (default 5 min)', '300000')
  .option('--allowed-origins <origins>', 'Optional comma-separated extra origins to retain in storage state')
  .action(async (options) => {
    const { assertHttpUrl, sanitizeUrlForOutput } = await import('../security/url-safety.js');
    const { filterAndSaveStorageState } = await import('../security/storage-state-guard.js');
    const targetParsed = assertHttpUrl(options.baseUrl, '--base-url');
    const extraOrigins =
      typeof options.allowedOrigins === 'string' && options.allowedOrigins.trim().length > 0
        ? options.allowedOrigins
            .split(',')
            .map((s: string) => s.trim())
            .filter(Boolean)
        : undefined;
    const approvedOriginSet = new Set<string>([targetParsed.origin]);
    if (extraOrigins) {
      for (const extra of extraOrigins) {
        approvedOriginSet.add(assertHttpUrl(extra, '--allowed-origins').origin);
      }
    }

    const { chromium } = await import('@playwright/test');
    const browser = await chromium.launch({ headless: false });
    const context = await browser.newContext();
    const page = await context.newPage();

    const timeoutMs = parseInt(options.timeout, 10);
    const safeBase = sanitizeUrlForOutput(options.baseUrl);
    console.log(`\n[qulib] Opening ${safeBase}`);
    console.log('[qulib] Log in normally in the browser window that just opened.');
    console.log('[qulib] After you reach a logged-in state, return to this terminal and press ENTER.');
    console.log(`[qulib] You have ${timeoutMs / 1000}s before timeout.\n`);

    try {
      await page.goto(options.baseUrl);

      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Timed out waiting for user')),
          timeoutMs
        );
        process.stdin.once('data', () => {
          clearTimeout(timer);
          resolve();
        });
        process.stdin.resume();
      });

      let finalOrigin = '<unknown>';
      try {
        finalOrigin = new URL(page.url()).origin;
      } catch {
        /* stays <unknown> */
      }
      if (!approvedOriginSet.has(finalOrigin)) {
        throw new Error(
          `Refusing to export storage state: browser ended on unapproved origin "${finalOrigin}" ` +
            `(approved: ${[...approvedOriginSet].join(', ')}). Complete login back to ${targetParsed.origin} or pass --allowed-origins.`
        );
      }

      const rawState = await context.storageState();
      const saved = await filterAndSaveStorageState(rawState, {
        outPath: options.out,
        targetUrl: options.baseUrl,
        allowedOrigins: extraOrigins,
      });

      console.log(`\n[qulib] Saved origin-filtered owner-only (0600) storage state to ${saved.savedPath}`);
      console.log('[qulib] To use it, pass to qulib like:');
      console.log(`        qulib analyze --url ${safeBase} --auth-storage-state ${saved.savedPath}`);
      console.log(`[qulib] Or in MCP, save under ~/.qulib/sessions and pass auth: { type: 'storage-state', path: '<session-name>' }`);
    } finally {
      await browser.close();
    }
    process.exit(0);
  });

authCmd
  .command('login')
  .description(
    'Detect form-login on the URL, fill credentials, and save the storage state automatically (uses selectors from detect-auth)'
  )
  .requiredOption('--base-url <url>', 'The base URL of the app to log into')
  .option('--auth-path <id>', 'Specific authOption id to use (e.g. "nq-login") when multiple form-login paths exist')
  .option(
    '--credentials-file <path>',
    'Path to an owner-only (chmod 600) JSON file with the credentials object (or set QULIB_AUTH_CREDENTIALS_FILE)'
  )
  .option('--out <path>', 'Output file path for the storage state JSON', './qulib-storage-state.json')
  .option(
    '--success-url-contains <substring>',
    'Substring that must appear in the URL after login (stronger success detection). If omitted, success is inferred from navigation or hidden password fields.'
  )
  .option('--timeout <ms>', 'Max time in ms to wait for navigation / success heuristics', '30000')
  .option('--headed', 'Run Chromium headed for debugging', false)
  .action(
    async (options: {
      baseUrl: string;
      authPath?: string;
      credentialsFile?: string;
      out: string;
      successUrlContains?: string;
      timeout: string;
      headed?: boolean;
    }) => {
      const effectiveCredFile = options.credentialsFile ?? process.env.QULIB_AUTH_CREDENTIALS_FILE;
      assertExactlyOneCredentialSource(undefined, effectiveCredFile);
      const credentials = await loadOwnerOnlyCredentialsFile(effectiveCredFile!);

      const timeoutMs = parseInt(options.timeout, 10);
      const detection = await detectAuth(options.baseUrl, timeoutMs);
      const { path } = resolveAuthLoginConfig({
        baseUrl: options.baseUrl,
        authOptions: detection.authOptions,
        credentials,
        authPathId: options.authPath,
      });

      const loginUrl = detection.loginUrl ?? options.baseUrl;
      await runAutomatedAuthLogin({
        loginUrl,
        path,
        credentials,
        outPath: options.out,
        headed: Boolean(options.headed),
        timeoutMs,
        successUrlContains: options.successUrlContains,
        baseUrlHint: options.baseUrl,
      });
      process.exit(0);
    }
  );

program.parseAsync().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error('[qulib] Failed:', message);
  process.exit(1);
});
