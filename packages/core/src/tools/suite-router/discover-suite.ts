import type { AuthConfig, HarnessConfig } from '../../schemas/config.schema.js';
import {
  QulibProductManifestSchema,
  createDefaultProductManifest,
  type QulibProductManifest,
} from '../../schemas/product-manifest.schema.js';
import type { RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
import type { RouteInventory } from '../../schemas/route-inventory.schema.js';
import {
  assertAllowedBrowserTargetUrl,
  type BrowserNetworkPolicy,
} from '../../security/network-policy.js';
import { runWithSecretTaint } from '../../security/secret-taint.js';
import { assertCredentialFreeCliUrl } from '../../security/url-safety.js';
import { PlaywrightExplorer } from '../explorers/playwright.js';
import type { ApiSurface, DiscoveredEndpoint } from '../repo/api-surface.js';
import {
  benchmarkAndRefineSuite,
  type BenchmarkGatesResult,
  type BenchmarkSnapshotMetrics,
} from './benchmark-suite.js';
import type { FeatureDocument } from './gherkin-utils.js';
import {
  detectUiArchetypesAndPitfalls,
  routeInventoryToUiSnapshots,
  type CrawledUiSnapshot,
  type DetectedUiArchetype,
} from './ui-archetypes.js';

export interface DiscoverAuthenticatedSuiteInput {
  url: string;
  manifest?: QulibProductManifest;
  existingFeatures?: readonly FeatureDocument[];
  auth?: AuthConfig;
  maxPages?: number;
  timeoutMs?: number;
  enableFakeMediaStream?: boolean;
  readOnlyMode?: boolean;
  checkLayoutGeometry?: boolean;
  exploreStatefulUi?: boolean;
  networkPolicy?: BrowserNetworkPolicy;
  repoScan?: RepoAnalysis;
  apiSurface?: ApiSurface;
}

export interface DiscoverAuthenticatedSuiteResult {
  routeInventory: RouteInventory;
  uiSnapshots: CrawledUiSnapshot[];
  detectedArchetypes: DetectedUiArchetype[];
  discoveredApiEndpoints: string[];
  refinedFeatures: FeatureDocument[];
  generatedFeatures: FeatureDocument[];
  gates: BenchmarkGatesResult;
  before: BenchmarkSnapshotMetrics;
  after: BenchmarkSnapshotMetrics;
  passedAllGates: boolean;
  summaryMarkdown: string;
}

function parseMethodAndPath(entry: string): {
  method: DiscoveredEndpoint['method'];
  path: string;
} | null {
  const trimmed = entry.trim();
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx <= 0) return null;
  const rawMethod = trimmed.slice(0, spaceIdx).toUpperCase();
  const path = trimmed.slice(spaceIdx + 1).trim();
  if (!path.startsWith('/')) return null;

  const method: DiscoveredEndpoint['method'] =
    rawMethod === 'GET' ||
    rawMethod === 'POST' ||
    rawMethod === 'PUT' ||
    rawMethod === 'DELETE' ||
    rawMethod === 'PATCH'
      ? rawMethod
      : 'unknown';
  return { method, path };
}

function mergeObservedEndpointsIntoApiSurface(
  discoveredApiEndpoints: readonly string[],
  existingSurface?: ApiSurface
): ApiSurface | undefined {
  if (discoveredApiEndpoints.length === 0) {
    return existingSurface;
  }

  const seen = new Set<string>();
  const endpoints: DiscoveredEndpoint[] = [];

  for (const ep of existingSurface?.endpoints ?? []) {
    const key = `${ep.method} ${ep.path}`;
    if (!seen.has(key)) {
      seen.add(key);
      endpoints.push(ep);
    }
  }

  for (const raw of discoveredApiEndpoints) {
    const parsed = parseMethodAndPath(raw);
    if (!parsed) continue;
    const key = `${parsed.method} ${parsed.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    endpoints.push({
      method: parsed.method,
      path: parsed.path,
      sourceFile: 'live-crawl-xhr',
      sourceTier: 'heuristic',
      confidence: 'high',
    });
  }

  if (endpoints.length === 0) return existingSurface;

  return {
    discoveredAt: existingSurface?.discoveredAt ?? new Date().toISOString(),
    repoPath: existingSurface?.repoPath ?? 'live-crawl',
    endpoints,
    openApiSpecsFound: existingSurface?.openApiSpecsFound ?? 0,
    tier3Enabled: existingSurface?.tier3Enabled ?? false,
  };
}

/**
 * Unified authenticated post-login suite discovery & 4-gate refinement pipeline:
 * 1. Authenticates via `createAuthenticatedContext` (`form-login` incl. 2-step/SSO/B2C or `storage-state`),
 * 2. Crawls up to `maxPages` via `PlaywrightExplorer` (`noEgress: true`, `enableLlmScenarios: false`),
 * 3. Converts crawled routes + live DOM `uiSignals` into `CrawledUiSnapshot[]`,
 * 4. Runs `detectUiArchetypesAndPitfalls` + `benchmarkAndRefineSuite`, and
 * 5. Returns `{ routeInventory, uiSnapshots, detectedArchetypes, discoveredApiEndpoints, refinedFeatures, generatedFeatures, gates, before, after }`.
 */
export async function discoverAuthenticatedSuite(
  input: DiscoverAuthenticatedSuiteInput
): Promise<DiscoverAuthenticatedSuiteResult> {
  return runWithSecretTaint(async () => {
    assertCredentialFreeCliUrl(input.url, 'url');
    await assertAllowedBrowserTargetUrl(input.url, input.networkPolicy, 'url');

  const manifest = input.manifest
    ? QulibProductManifestSchema.parse(input.manifest)
    : createDefaultProductManifest();

  const maxPages = Math.max(1, Math.min(50, Math.floor(input.maxPages ?? 15)));
  const timeoutMs = Math.max(2000, Math.min(120_000, Math.floor(input.timeoutMs ?? 30_000)));

  const harnessConfig: HarnessConfig = {
    maxPagesToScan: maxPages,
    maxDepth: 3,
    minPagesForConfidence: 1,
    timeoutMs,
    retryCount: 0,
    llmTokenBudget: 1024,
    testGenerationLimit: 10,
    enableLlmScenarios: false,
    noEgress: true,
    readOnlyMode: input.readOnlyMode ?? true,
    requireHumanReview: false,
    failOnConsoleError: false,
    explorer: 'playwright',
    defaultAdapter: 'playwright',
    adapters: ['playwright'],
    checkLayoutGeometry: input.checkLayoutGeometry ?? false,
    exploreStatefulUi: input.exploreStatefulUi ?? true,
    enableFakeMediaStream: input.enableFakeMediaStream === true,
    ...(input.auth ? { auth: input.auth } : {}),
    ...(input.networkPolicy ? { networkPolicy: input.networkPolicy } : {}),
  };

  const explorer = new PlaywrightExplorer();
  const routeInventory = await explorer.explore(input.url, harnessConfig);
  const uiSnapshots = routeInventoryToUiSnapshots(routeInventory);

  const discoveredApiEndpoints = [
    ...new Set(uiSnapshots.flatMap((s) => s.apiEndpoints ?? [])),
  ].sort();

  const effectiveManifest: QulibProductManifest =
    discoveredApiEndpoints.length > 0 && !manifest.product.surfaces.includes('api')
      ? {
          ...manifest,
          product: {
            ...manifest.product,
            surfaces: [...manifest.product.surfaces, 'api'],
          },
        }
      : manifest;

  const detectedArchetypes = detectUiArchetypesAndPitfalls(uiSnapshots).detected;
  const mergedApiSurface = mergeObservedEndpointsIntoApiSurface(
    discoveredApiEndpoints,
    input.apiSurface
  );

  const benchmark = benchmarkAndRefineSuite({
    existingFeatures: input.existingFeatures ?? [],
    manifest: effectiveManifest,
    repoScan: input.repoScan,
    apiSurface: mergedApiSurface,
    crawledArchetypes: detectedArchetypes,
  });

  return {
    routeInventory,
    uiSnapshots,
    detectedArchetypes,
    discoveredApiEndpoints,
    refinedFeatures: benchmark.refinedFeatures,
    generatedFeatures: benchmark.generatedFeatures,
    gates: benchmark.gates,
    before: benchmark.before,
    after: benchmark.after,
    passedAllGates: benchmark.passedAllGates,
    summaryMarkdown: benchmark.summaryMarkdown,
  };
  });
}
