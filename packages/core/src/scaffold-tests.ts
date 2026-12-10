import { randomUUID } from 'node:crypto';
import { analyzeApp } from './analyze.js';
import { createAdapter } from './adapters/adapter-factory.js';
import { validateGeneratedTests, type SpecValidationReport } from './adapters/validate-specs.js';
import { expandRecipes } from './recipes/index.js';
import { NeutralScenarioSchema, type NeutralScenario, type GeneratedTest } from './schemas/gap-analysis.schema.js';
import type { Route } from './schemas/route-inventory.schema.js';
import type { AdapterType } from './schemas/config.schema.js';
import type { AnalyzeProgressSink } from './harness/progress-log.js';
import type { TelemetrySink } from './telemetry/telemetry.interface.js';
import type { RecipeId, RecipeConfig } from './schemas/recipe.schema.js';
import { assertHttpUrl, sanitizeUrlForOutput } from './security/url-safety.js';
import type { BrowserNetworkPolicy } from './security/network-policy.js';

export const MAX_SCAFFOLD_SCENARIOS = 60;
export const MAX_SCAFFOLD_GENERATED_CODE_BYTES = 512 * 1024;

export interface ScaffoldOptions {
  framework?: Extract<AdapterType, 'cypress-e2e' | 'playwright'>;
  maxPagesToScan?: number;
  scenarios?: NeutralScenario[];
  progressLog?: AnalyzeProgressSink;
  telemetry?: TelemetrySink;
  /**
   * Optional list of recipe ids to expand into additional scenarios.
   * Recipe scenarios are APPENDED to any scenarios derived from analysis or
   * supplied via `scenarios` — they never replace existing content.
   * Example: ['auth', 'a11y'] appends login-flow + a11y scenarios.
   */
  recipes?: RecipeId[];
  /**
   * Per-recipe configuration overrides (selectors, routes, impact thresholds).
   * Only consulted when `recipes` is non-empty.
   */
  recipeConfig?: RecipeConfig;
  /**
   * Optional SSRF / destination allowlist enforced when `scaffoldTests` crawls `url`.
   */
  networkPolicy?: BrowserNetworkPolicy;
  /**
   * Abort non-GET/HEAD/OPTIONS requests during live crawl (default true).
   */
  readOnlyMode?: boolean;
  /**
   * Optional per-call max output token cap forwarded to internal `analyzeApp` crawl.
   */
  llmMaxOutputTokensPerCall?: number;
  /**
   * Optional LLM provider forwarded to internal `analyzeApp` crawl.
   */
  llmProvider?: 'anthropic' | 'ollama';
  /**
   * Optional LLM model override forwarded to internal `analyzeApp` crawl.
   */
  llmModel?: string;
}

export interface ProjectConfig {
  configFile: { filename: string; code: string };
  packageJson: { devDependencies: Record<string, string>; scripts: Record<string, string> };
  supportFiles: Array<{ filename: string; code: string }>;
}

export interface ScaffoldResult {
  url: string;
  framework: Extract<AdapterType, 'cypress-e2e' | 'playwright'>;
  generatedTests: GeneratedTest[];
  scenarios: NeutralScenario[];
  projectConfig: ProjectConfig;
  /**
   * Dry-run validation of every generated spec: each spec is transpiled through
   * the TypeScript compiler and any parse/compile error is surfaced here. This
   * is the witness that the scaffold did not emit broken code — `ok: false`
   * means at least one generated spec will not parse. Always populated.
   */
  specValidation: SpecValidationReport;
}

function buildCypressProjectConfig(url: string): ProjectConfig {
  return {
    configFile: {
      filename: 'cypress.config.ts',
      code: [
        `import { defineConfig } from 'cypress';`,
        ``,
        `export default defineConfig({`,
        `  e2e: {`,
        `    baseUrl: ${JSON.stringify(url)},`,
        `    viewportWidth: 1280,`,
        `    viewportHeight: 720,`,
        `    defaultCommandTimeout: 10000,`,
        `    pageLoadTimeout: 30000,`,
        `    video: false,`,
        `    screenshotOnRunFailure: true,`,
        `    screenshotsFolder: 'results/screenshots',`,
        `    specPattern: 'cypress/e2e/**/*.cy.ts',`,
        `    supportFile: 'cypress/support/e2e.ts',`,
        `  },`,
        `});`,
        ``,
      ].join('\n'),
    },
    packageJson: {
      devDependencies: {
        cypress: '^13.0.0',
        typescript: '^5.4.0',
      },
      scripts: {
        test: 'cypress run',
        'test:headed': 'cypress open',
        'test:ci': 'cypress run --reporter json --reporter-options output=results/cypress-results.json',
      },
    },
    supportFiles: [
      {
        filename: 'cypress/support/e2e.ts',
        code: [
          `Cypress.on('uncaught:exception', () => false);`,
          ``,
        ].join('\n'),
      },
    ],
  };
}

function buildPlaywrightProjectConfig(url: string): ProjectConfig {
  return {
    configFile: {
      filename: 'playwright.config.ts',
      code: [
        `import { defineConfig, devices } from '@playwright/test';`,
        ``,
        `export default defineConfig({`,
        `  use: { baseURL: ${JSON.stringify(url)} },`,
        `  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],`,
        `});`,
        ``,
      ].join('\n'),
    },
    packageJson: {
      devDependencies: {
        '@playwright/test': '^1.65.2',
        typescript: '^5.4.0',
      },
      scripts: {
        test: 'playwright test',
        'test:headed': 'playwright test --headed',
        'test:ci': 'playwright test --reporter=json',
      },
    },
    supportFiles: [],
  };
}

export function buildDiscoveredRouteSmokeScenarios(
  routes: Array<Pick<Route, 'path' | 'statusCode' | 'pageTitle' | 'semanticElements'>>,
  framework: Extract<AdapterType, 'cypress-e2e' | 'playwright'>
): NeutralScenario[] {
  const seenPaths = new Set<string>();
  const out: NeutralScenario[] = [];

  for (const route of routes) {
    if (out.length >= 10) break;
    const status = route.statusCode ?? 0;
    if (status < 200 || status >= 400) continue;
    if (!route.path.startsWith('/') || seenPaths.has(route.path)) continue;
    seenPaths.add(route.path);

    const hasMainLandmark = Boolean(route.semanticElements?.some((el) => el.tag === 'main'));
    const primarySelector = hasMainLandmark ? 'main' : 'body';
    const titleSuffix = route.pageTitle ? ` (${route.pageTitle})` : '';

    out.push(
      NeutralScenarioSchema.parse({
        id: randomUUID(),
        title: `Route smoke — ${route.path}`,
        description: `Verify discovered route ${route.path}${titleSuffix} renders cleanly`,
        targetPath: route.path,
        steps: [
          {
            action: 'navigate',
            target: route.path,
            description: `Navigate to ${route.path}`,
          },
          {
            action: 'assert-visible',
            target: primarySelector,
            description: `Assert ${primarySelector} landmark is visible on ${route.path}`,
          },
        ],
        tags: ['route-smoke'],
        recommendations: [
          {
            adapter: framework,
            reason: 'Derived from healthy crawled route inventory',
            confidence: 'high',
          },
        ],
        sourceGapIds: [],
      })
    );
  }

  return out;
}

export async function scaffoldTests(
  url: string,
  options: ScaffoldOptions = {}
): Promise<ScaffoldResult> {
  assertHttpUrl(url, 'url');
  const safeUrl = sanitizeUrlForOutput(url);
  const framework = options.framework ?? 'cypress-e2e';

  let scenarios: NeutralScenario[];

  // `options.scenarios !== undefined` (not `.length > 0`) is the "did the
  // caller supply scenarios" signal: a caller that explicitly passes
  // scenarios — including an empty array, e.g. every journeys[] entry got
  // rejected as zero-step, see journey-input.ts — is opting OUT of crawling
  // the URL. Falling back to a live crawl just because the supplied array
  // happens to be empty would silently violate that "journeys supplied ⇒
  // never crawl" contract.
  if (options.scenarios !== undefined) {
    scenarios = options.scenarios;
  } else {
    const result = await analyzeApp({
      url,
      config: {
        maxPagesToScan: options.maxPagesToScan ?? 10,
        maxDepth: 3,
        minPagesForConfidence: 3,
        timeoutMs: 30000,
        retryCount: 0,
        llmTokenBudget: options.llmMaxOutputTokensPerCall ?? 4096,
        llmMaxOutputTokensPerCall: options.llmMaxOutputTokensPerCall ?? 4096,
        testGenerationLimit: 10,
        enableLlmScenarios: true,
        readOnlyMode: options.readOnlyMode ?? true,
        requireHumanReview: false,
        failOnConsoleError: false,
        explorer: 'playwright',
        defaultAdapter: framework,
        adapters: [framework],
        ...(options.networkPolicy ? { networkPolicy: options.networkPolicy } : {}),
        ...(options.llmProvider ? { llmProvider: options.llmProvider } : {}),
        ...(options.llmModel ? { llmModel: options.llmModel } : {}),
      },
      progressLog: options.progressLog,
      telemetry: options.telemetry,
    });
    const fallbackRoutes =
      result.routeInventory.routes.length > 0
        ? result.routeInventory.routes
        : (result.publicSurface?.pages ?? []);
    scenarios =
      result.gapAnalysis.scenarios.length > 0
        ? result.gapAnalysis.scenarios
        : result.status !== 'blocked'
          ? buildDiscoveredRouteSmokeScenarios(fallbackRoutes, framework)
          : [];
  }

  // Expand any requested recipes and append their scenarios (additive — never replace).
  const recipeScenarios = expandRecipes(options.recipes, options.recipeConfig ?? {});
  const allScenarios = recipeScenarios.length > 0
    ? [...scenarios, ...recipeScenarios]
    : scenarios;

  if (allScenarios.length > MAX_SCAFFOLD_SCENARIOS) {
    throw new Error(
      `Scaffold scenario budget exceeded (${allScenarios.length} > ${MAX_SCAFFOLD_SCENARIOS} max scenarios). Split journeys into smaller batches.`
    );
  }

  const adapter = createAdapter(framework);
  const generatedTests = adapter.renderAll(allScenarios);

  const totalGeneratedBytes = generatedTests.reduce(
    (sum, spec) => sum + Buffer.byteLength(spec.code, 'utf8'),
    0
  );
  if (totalGeneratedBytes > MAX_SCAFFOLD_GENERATED_CODE_BYTES) {
    throw new Error(
      `Scaffold generated code budget exceeded (${totalGeneratedBytes} bytes > ${MAX_SCAFFOLD_GENERATED_CODE_BYTES} byte limit).`
    );
  }

  const projectConfig =
    framework === 'cypress-e2e'
      ? buildCypressProjectConfig(safeUrl)
      : buildPlaywrightProjectConfig(safeUrl);

  // Dry-run every generated spec through the TS compiler so a parse/compile
  // failure is caught here, not when a developer first runs the suite.
  const specValidation = validateGeneratedTests(generatedTests);

  return { url: safeUrl, framework, generatedTests, scenarios: allScenarios, projectConfig, specValidation };
}
