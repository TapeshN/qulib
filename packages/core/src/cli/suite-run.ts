/**
 * `qulib suite` — QA Suite Topology Architect, Anti-Duplication Router,
 * Consolidation, Tag Evolution (`Smoke · Sanity · Regression`), and 4-Gate Benchmark.
 *
 * Data-protection default: manifests and client feature suites should reside in
 * local/private workspace directories (e.g. `.qulib/` or `~/.qulib/`), never
 * committed to public repositories.
 */
import { realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Command } from 'commander';
import type { AuthConfig } from '../schemas/config.schema.js';
import {
  QulibProductManifestSchema,
  SpecLayerSchema,
  createDefaultProductManifest,
  type QulibProductManifest,
  type SpecLayer,
} from '../schemas/product-manifest.schema.js';
import { readBoundedRegularFile } from '../security/bounded-read.js';
import { safeWriteFileWithinRoot } from '../security/safe-write.js';
import { assertCredentialFreeCliUrl, assertHttpUrl } from '../security/url-safety.js';
import { inferProductManifestFromRepo } from '../tools/manifest/infer.js';
import { discoverApiSurfaceWithRepo } from '../tools/repo/api-surface.js';
import { RepoScanBudgetTracker } from '../tools/repo/bounded-fs.js';
import { scanRepo } from '../tools/repo/scan.js';
import {
  architectProductSuiteTopology,
  benchmarkAndRefineSuite,
  compileExecutableSpecBundle,
  consolidateFeatureSuite,
  detectUiArchetypesAndPitfalls,
  discoverAuthenticatedSuite,
  evolveSuiteFromTicketOrBug,
  routeAndNormalizeScenario,
  type CrawledUiSnapshot,
  type ExecutableTargetRunner,
  type FeatureDocument,
  type SuiteEvolutionEvent,
} from '../tools/suite-router/index.js';

const MAX_FEATURE_FILE_BYTES = 512 * 1024;
const MAX_FEATURE_FILES = 250;

function toPosix(p: string): string {
  return p.split('\\').join('/');
}

async function loadManifestOrInfer(options: {
  manifestPath?: string;
  repoPath?: string;
  cwd: string;
}): Promise<QulibProductManifest> {
  if (options.manifestPath?.trim()) {
    const abs = isAbsolute(options.manifestPath.trim())
      ? resolve(options.manifestPath.trim())
      : resolve(options.cwd, options.manifestPath.trim());
    const raw = await readBoundedRegularFile(abs, {
      maxBytes: 1024 * 1024,
      label: 'manifest file',
    });
    return QulibProductManifestSchema.parse(JSON.parse(raw));
  }
  if (options.repoPath?.trim()) {
    const absRepo = isAbsolute(options.repoPath.trim())
      ? resolve(options.repoPath.trim())
      : resolve(options.cwd, options.repoPath.trim());
    return inferProductManifestFromRepo({ repoPath: absRepo });
  }
  return createDefaultProductManifest();
}

export async function loadFeatureDirectory(
  suiteDir: string,
  cwd: string = process.cwd()
): Promise<FeatureDocument[]> {
  const absDir = isAbsolute(suiteDir) ? resolve(suiteDir) : resolve(cwd, suiteDir);
  const canonicalDir = await realpath(absDir);
  const tracker = new RepoScanBudgetTracker(canonicalDir, {
    maxFilesPerGlob: MAX_FEATURE_FILES,
    maxTotalFilesRead: MAX_FEATURE_FILES,
    maxFileBytes: MAX_FEATURE_FILE_BYTES,
  });
  const files = (
    await tracker.boundedGlob(['**/*.feature'], {
      ignore: ['**/node_modules/**', '**/dist/**', '**/.git/**'],
    })
  ).sort();

  const docs: FeatureDocument[] = [];
  for (const absFile of files) {
    const content = await tracker.readBoundedTextFile(absFile);
    if (content === null) continue;
    docs.push({
      path: toPosix(relative(canonicalDir, absFile)),
      content,
    });
  }
  return docs;
}

export async function runSuiteArchitect(
  options: { manifest?: string; repo?: string; snapshots?: string; json?: boolean; cwd?: string },
  out: (line: string) => void = (line) => console.log(line)
) {
  const cwd = options.cwd ?? process.cwd();
  const manifest = await loadManifestOrInfer({
    manifestPath: options.manifest,
    repoPath: options.repo,
    cwd,
  });

  let repoScan;
  let apiSurface;
  if (options.repo?.trim()) {
    const absRepo = isAbsolute(options.repo.trim())
      ? resolve(options.repo.trim())
      : resolve(cwd, options.repo.trim());
    repoScan = await scanRepo(absRepo);
    apiSurface = await discoverApiSurfaceWithRepo(absRepo, repoScan, { enableTier3: false });
  }

  let crawledArchetypes;
  if (options.snapshots?.trim()) {
    const snapAbs = isAbsolute(options.snapshots.trim())
      ? resolve(options.snapshots.trim())
      : resolve(cwd, options.snapshots.trim());
    const rawSnap = await readBoundedRegularFile(snapAbs, {
      maxBytes: 2 * 1024 * 1024,
      label: 'snapshots file',
    });
    const parsedSnap = JSON.parse(rawSnap) as CrawledUiSnapshot[];
    crawledArchetypes = detectUiArchetypesAndPitfalls(parsedSnap).detected;
  }

  const architecture = architectProductSuiteTopology({
    manifest,
    repoScan,
    apiSurface,
    crawledArchetypes,
  });

  if (options.json) {
    out(JSON.stringify(architecture, null, 2));
  } else {
    out(
      `[qulib] Suite Topology Architecture for "${architecture.productName}"\n` +
        `  active layers: ${architecture.activeLayers.join(', ')}\n` +
        `  directories:   ${architecture.directories.join(', ')}\n` +
        `  feature plan (${architecture.featurePlan.length}):\n` +
        architecture.featurePlan.map((f) => `    • ${f.path} — ${f.rationale}`).join('\n')
    );
  }
  return architecture;
}

export async function runSuiteRoute(
  options: {
    manifest?: string;
    suite: string;
    input: string;
    layer?: string;
    domain?: string;
    json?: boolean;
    cwd?: string;
  },
  out: (line: string) => void = (line) => console.log(line)
) {
  const cwd = options.cwd ?? process.cwd();
  const manifest = await loadManifestOrInfer({ manifestPath: options.manifest, cwd });
  const existingFeatures = await loadFeatureDirectory(options.suite, cwd);
  const inputAbs = isAbsolute(options.input) ? resolve(options.input) : resolve(cwd, options.input);
  const rawContent = await readBoundedRegularFile(inputAbs, {
    maxBytes: MAX_FEATURE_FILE_BYTES,
    label: 'scenario input file',
  });

  const layerHint: SpecLayer | undefined = options.layer
    ? SpecLayerSchema.parse(options.layer.toLowerCase())
    : undefined;

  const result = routeAndNormalizeScenario({
    rawInput: {
      gherkin: rawContent,
      ...(layerHint ? { layerHint } : {}),
      ...(options.domain ? { domainHint: options.domain } : {}),
    },
    existingFeatures,
    manifest,
  });

  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `[qulib] Suite Router Decision: ${result.decision}\n` +
        `  layer:   ${result.targetLayer}\n` +
        `  target:  ${result.targetFeaturePath}\n` +
        `  overlap: ${(result.overlapScore * 100).toFixed(0)}%\n` +
        `  tags:    ${result.recommendedTags.join(' ')}\n` +
        `  reason:  ${result.rationale}`
    );
  }
  return result;
}

export async function runSuiteConsolidate(
  options: { manifest?: string; suite: string; json?: boolean; cwd?: string },
  out: (line: string) => void = (line) => console.log(line)
) {
  const cwd = options.cwd ?? process.cwd();
  const manifest = await loadManifestOrInfer({ manifestPath: options.manifest, cwd });
  const features = await loadFeatureDirectory(options.suite, cwd);
  const result = consolidateFeatureSuite({ features, manifest });

  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `[qulib] Suite Consolidation complete\n` +
        `  step templates: ${result.beforeMetrics.uniqueStepTemplates} -> ${result.afterMetrics.uniqueStepTemplates}\n` +
        `  merged dupes:   ${result.mergedDuplicates.length}\n` +
        `  trimmed tags:   ${result.trimmedTagsCount}\n` +
        `  assertions:     ${result.allAssertionsPreserved ? '100% preserved' : 'CHECK'}`
    );
  }
  return result;
}

export async function runSuiteEvolve(
  options: { manifest?: string; suite: string; event: string; json?: boolean; cwd?: string },
  out: (line: string) => void = (line) => console.log(line)
) {
  const cwd = options.cwd ?? process.cwd();
  const manifest = await loadManifestOrInfer({ manifestPath: options.manifest, cwd });
  const existingFeatures = await loadFeatureDirectory(options.suite, cwd);
  const eventAbs = isAbsolute(options.event) ? resolve(options.event) : resolve(cwd, options.event);
  const rawEvent = await readBoundedRegularFile(eventAbs, {
    maxBytes: MAX_FEATURE_FILE_BYTES,
    label: 'evolution event JSON',
  });
  const event = JSON.parse(rawEvent) as SuiteEvolutionEvent;
  const result = evolveSuiteFromTicketOrBug({ event, existingFeatures, manifest });

  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `[qulib] Suite Tag Evolution (${result.eventKind})\n` +
        `  added scenarios:    ${result.addedScenarios.length}\n` +
        `  tagged @sanity:     ${result.taggedForSanity.length}\n` +
        `  promoted @smoke:    ${result.promotedToSmoke.length}\n` +
        `  demoted @smoke:     ${result.demotedFromSmoke.length}\n` +
        result.changelog.map((c) => `  • ${c}`).join('\n')
    );
  }
  return result;
}

export async function runSuiteBenchmark(
  options: {
    suite: string;
    repo?: string;
    manifest?: string;
    snapshots?: string;
    json?: boolean;
    cwd?: string;
  },
  out: (line: string) => void = (line) => console.log(line)
) {
  const cwd = options.cwd ?? process.cwd();
  const manifest = await loadManifestOrInfer({
    manifestPath: options.manifest,
    repoPath: options.repo,
    cwd,
  });
  const existingFeatures = await loadFeatureDirectory(options.suite, cwd);

  let repoScan;
  let apiSurface;
  if (options.repo?.trim()) {
    const absRepo = isAbsolute(options.repo.trim())
      ? resolve(options.repo.trim())
      : resolve(cwd, options.repo.trim());
    repoScan = await scanRepo(absRepo);
    apiSurface = await discoverApiSurfaceWithRepo(absRepo, repoScan, { enableTier3: false });
  }

  let crawledSnapshots: CrawledUiSnapshot[] | undefined;
  if (options.snapshots?.trim()) {
    const snapAbs = isAbsolute(options.snapshots.trim())
      ? resolve(options.snapshots.trim())
      : resolve(cwd, options.snapshots.trim());
    const rawSnap = await readBoundedRegularFile(snapAbs, {
      maxBytes: 2 * 1024 * 1024,
      label: 'snapshots JSON',
    });
    crawledSnapshots = JSON.parse(rawSnap) as CrawledUiSnapshot[];
  }

  const result = benchmarkAndRefineSuite({
    existingFeatures,
    manifest,
    repoScan,
    apiSurface,
    crawledSnapshots,
  });

  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(result.summaryMarkdown);
  }
  return result;
}

export async function runSuiteDiscover(
  options: {
    url: string;
    suite?: string;
    repo?: string;
    manifest?: string;
    authStorageState?: string;
    allowedOrigins?: string;
    maxPages?: number;
    fakeMedia?: boolean;
    outDir?: string;
    json?: boolean;
    cwd?: string;
  },
  out: (line: string) => void = (line) => console.log(line)
) {
  const cwd = options.cwd ?? process.cwd();
  assertCredentialFreeCliUrl(options.url, '--url');

  const manifest = await loadManifestOrInfer({
    manifestPath: options.manifest,
    repoPath: options.repo,
    cwd,
  });

  const existingFeatures = options.suite?.trim()
    ? await loadFeatureDirectory(options.suite.trim(), cwd)
    : [];

  let repoScan;
  let apiSurface;
  if (options.repo?.trim()) {
    const absRepo = isAbsolute(options.repo.trim())
      ? resolve(options.repo.trim())
      : resolve(cwd, options.repo.trim());
    repoScan = await scanRepo(absRepo);
    apiSurface = await discoverApiSurfaceWithRepo(absRepo, repoScan, { enableTier3: false });
  }

  let auth: AuthConfig | undefined;
  if (options.authStorageState?.trim()) {
    const extraOrigins = options.allowedOrigins
      ? options.allowedOrigins
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .map((u) => assertHttpUrl(u, '--allowed-origins').origin)
      : undefined;
    auth = {
      type: 'storage-state',
      path: options.authStorageState.trim(),
      ...(extraOrigins && extraOrigins.length > 0 ? { allowedOrigins: extraOrigins } : {}),
    };
  }

  const result = await discoverAuthenticatedSuite({
    url: options.url,
    manifest,
    existingFeatures,
    auth,
    maxPages: options.maxPages,
    enableFakeMediaStream: Boolean(options.fakeMedia),
    repoScan,
    apiSurface,
  });

  if (options.outDir?.trim()) {
    const outRoot = isAbsolute(options.outDir.trim())
      ? resolve(options.outDir.trim())
      : resolve(cwd, options.outDir.trim());
    // No recursive mkdir here: safeWriteFileWithinRoot creates the root one lstat-checked
    // component at a time, so a planted symlink in --out cannot create a directory elsewhere.
    for (const feat of result.refinedFeatures) {
      await safeWriteFileWithinRoot(outRoot, feat.path, feat.content, {
        mode: 0o600,
        dirMode: 0o700,
      });
    }
  }

  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `[qulib] Suite Discovery complete (${result.routeInventory.routes.length} route(s), ${result.detectedArchetypes.length} UI archetype(s), ${result.discoveredApiEndpoints.length} API endpoint(s))\n` +
        result.summaryMarkdown
    );
  }
  return result;
}

export async function runSuiteCompile(
  options: {
    suite: string;
    manifest?: string;
    repo?: string;
    runner?: string;
    outDir?: string;
    json?: boolean;
    cwd?: string;
  },
  out: (line: string) => void = (line) => console.log(line)
) {
  const cwd = options.cwd ?? process.cwd();
  const manifest = await loadManifestOrInfer({
    manifestPath: options.manifest,
    repoPath: options.repo,
    cwd,
  });
  const features = await loadFeatureDirectory(options.suite, cwd);

  let targetRunner: ExecutableTargetRunner | undefined;
  if (options.runner?.trim()) {
    const raw = options.runner.trim().toLowerCase();
    if (raw !== 'cypress-cucumber' && raw !== 'playwright') {
      throw new Error(`Invalid --runner "${options.runner}": expected "cypress-cucumber" or "playwright".`);
    }
    targetRunner = raw;
  }

  const result = compileExecutableSpecBundle({
    manifest,
    features,
    ...(targetRunner ? { targetRunner } : {}),
  });

  if (options.outDir?.trim()) {
    const outRoot = isAbsolute(options.outDir.trim())
      ? resolve(options.outDir.trim())
      : resolve(cwd, options.outDir.trim());
    // No recursive mkdir here: safeWriteFileWithinRoot creates the root one lstat-checked
    // component at a time, so a planted symlink in --out cannot create a directory elsewhere.
    for (const file of result.files) {
      await safeWriteFileWithinRoot(outRoot, file.relativePath, file.content, {
        mode: 0o600,
        dirMode: 0o700,
      });
    }
  }

  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `[qulib] Compiled Executable Spec Bundle (${result.targetRunner})\n` +
        `  files emitted:      ${result.files.length}\n` +
        `  features:           ${result.summary.featureCount} (${result.summary.scenarioCount} scenarios)\n` +
        `  page objects:       ${result.summary.pageObjectCount}\n` +
        `  steps / specs:      ${result.summary.stepDefinitionCount}\n` +
        `  viewport oracles:   ${result.summary.viewportOracleAssertionsEmitted}\n` +
        `  standards verified: ${result.conformanceVerified ? 'PASS (0 violations)' : 'FAIL'}`
    );
  }
  return result;
}

export function registerSuiteCommand(program: Command): void {
  const suite = program
    .command('suite')
    .description(
      'Autonomous QA Suite Topology Architect, Anti-Duplication Router, Consolidation, Tag Evolution, and 4-Gate Benchmark (keep client suites and manifests in local/private gitignored storage).'
    );

  suite
    .command('architect')
    .description('Design the minimal product-specific feature-file topology (FE/BE/MIDDLEWARE/ETL/...)')
    .option('--manifest <path>', 'Path to local private manifest (e.g. .qulib/qulib.manifest.json)')
    .option('--repo <dir>', 'Optional repository directory to scan routes and API surface')
    .option('--snapshots <file>', 'Optional JSON file of crawled UI snapshots for archetype detection')
    .option('--json', 'Emit JSON output to stdout', false)
    .action(async (opts: { manifest?: string; repo?: string; snapshots?: string; json?: boolean }) => {
      await runSuiteArchitect({ ...opts, json: Boolean(opts.json) });
    });

  suite
    .command('route')
    .description('Route and normalize a candidate scenario against an existing suite to prevent duplication')
    .requiredOption('--suite <dir>', 'Directory containing existing .feature files')
    .requiredOption('--input <file>', 'File containing candidate Gherkin or scenario description')
    .option('--manifest <path>', 'Path to local private manifest JSON')
    .option('--layer <layer>', 'Optional explicit target layer hint')
    .option('--domain <domain>', 'Optional domain slug hint')
    .option('--json', 'Emit JSON output to stdout', false)
    .action(
      async (opts: {
        suite: string;
        input: string;
        manifest?: string;
        layer?: string;
        domain?: string;
        json?: boolean;
      }) => {
        await runSuiteRoute({ ...opts, json: Boolean(opts.json) });
      }
    );

  suite
    .command('consolidate')
    .description('Collapse drifted step variants, deduplicate scenarios, and calibrate lean tags')
    .requiredOption('--suite <dir>', 'Directory containing existing .feature files')
    .option('--manifest <path>', 'Path to local private manifest JSON')
    .option('--json', 'Emit JSON output to stdout', false)
    .action(async (opts: { suite: string; manifest?: string; json?: boolean }) => {
      await runSuiteConsolidate({ ...opts, json: Boolean(opts.json) });
    });

  suite
    .command('evolve')
    .description('Evolve @smoke/@sanity slices and @p0-@p3 tags from a ticket_diff or verified_bug JSON event')
    .requiredOption('--suite <dir>', 'Directory containing existing .feature files')
    .requiredOption('--event <file>', 'Path to ticket_diff or verified_bug JSON event')
    .option('--manifest <path>', 'Path to local private manifest JSON')
    .option('--json', 'Emit JSON output to stdout', false)
    .action(async (opts: { suite: string; event: string; manifest?: string; json?: boolean }) => {
      await runSuiteEvolve({ ...opts, json: Boolean(opts.json) });
    });

  suite
    .command('benchmark')
    .description('Run the 4-Gate Suite Refinement & Unbuilt-Coverage Benchmark (exits non-zero if any gate fails)')
    .requiredOption('--suite <dir>', 'Directory containing existing .feature files')
    .option('--repo <dir>', 'Optional repository directory for route/API discovery')
    .option('--manifest <path>', 'Path to local private manifest JSON')
    .option('--snapshots <file>', 'Optional JSON file of crawled UI snapshots')
    .option('--json', 'Emit full benchmark JSON to stdout', false)
    .action(
      async (opts: {
        suite: string;
        repo?: string;
        manifest?: string;
        snapshots?: string;
        json?: boolean;
      }) => {
        const res = await runSuiteBenchmark({ ...opts, json: Boolean(opts.json) });
        if (!res.passedAllGates) {
          process.exitCode = 1;
        }
      }
    );

  suite
    .command('discover')
    .description(
      'Crawl a live or authenticated app (noEgress: true), extract UI archetype signals, and run the 4-gate suite refinement benchmark'
    )
    .requiredOption('--url <url>', 'Target HTTP(S) application URL (credential-free)')
    .option('--suite <dir>', 'Optional existing .feature suite directory to refine')
    .option('--repo <dir>', 'Optional repository directory for route/API discovery')
    .option('--manifest <path>', 'Path to local private manifest (e.g. .qulib/qulib.manifest.json)')
    .option('--auth-storage-state <path>', 'Optional owner-only (0600) Playwright storageState.json file')
    .option('--allowed-origins <urls>', 'Comma-separated approved extra IdP origins for multi-origin storageState')
    .option('--max-pages <n>', 'Maximum routes to crawl (1..50, default 15)', '15')
    .option('--fake-media', 'Enable headless fake camera/microphone Chromium flags for WebRTC lobbies', false)
    .option('--out <dir>', 'Optional private output directory to write refined/generated .feature files (e.g. .qulib/suite)')
    .option('--json', 'Emit JSON output to stdout', false)
    .action(
      async (opts: {
        url: string;
        suite?: string;
        repo?: string;
        manifest?: string;
        authStorageState?: string;
        allowedOrigins?: string;
        maxPages?: string;
        fakeMedia?: boolean;
        out?: string;
        json?: boolean;
      }) => {
        await runSuiteDiscover({
          url: opts.url,
          suite: opts.suite,
          repo: opts.repo,
          manifest: opts.manifest,
          authStorageState: opts.authStorageState,
          allowedOrigins: opts.allowedOrigins,
          maxPages: opts.maxPages ? Number(opts.maxPages) : undefined,
          fakeMedia: Boolean(opts.fakeMedia),
          outDir: opts.out,
          json: Boolean(opts.json),
        });
      }
    );

  suite
    .command('compile')
    .description(
      ' Deterministically compile a .feature suite + manifest into ready-to-run cypress-cucumber or playwright specs (0 standards violations)'.trim()
    )
    .requiredOption('--suite <dir>', 'Directory containing .feature files')
    .option('--manifest <path>', 'Path to local private manifest JSON')
    .option('--repo <dir>', 'Optional repository directory to infer manifest when --manifest is omitted')
    .option('--runner <runner>', 'Target test runner ("cypress-cucumber" | "playwright")')
    .option('--out <dir>', 'Optional private output directory to write compiled spec files (e.g. .qulib/compiled)')
    .option('--json', 'Emit compiled bundle JSON to stdout', false)
    .action(
      async (opts: {
        suite: string;
        manifest?: string;
        repo?: string;
        runner?: string;
        out?: string;
        json?: boolean;
      }) => {
        await runSuiteCompile({
          suite: opts.suite,
          manifest: opts.manifest,
          repo: opts.repo,
          runner: opts.runner,
          outDir: opts.out,
          json: Boolean(opts.json),
        });
      }
    );
}
