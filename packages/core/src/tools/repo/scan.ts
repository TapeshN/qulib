/**
 * @module tools/repo/scan
 * @packageBoundary @qulib/core (candidate: @qulib/analyzer)
 *
 * This module performs static analysis of a repository's file structure.
 * It is currently embedded in @qulib/core because repo scanning is part of
 * the observe phase and @qulib/core is the only consumer.
 *
 * Extraction to @qulib/analyzer is appropriate when:
 *   1. A consumer needs repo analysis without URL crawling
 *   2. The module grows to include PRD/issue-tracker/wiki ingestion
 *   3. A standalone CLI command `qulib analyze-repo` is needed
 *
 * Before extraction: ensure RepoAnalysis schema is re-exported from @qulib/analyzer
 * and @qulib/core depends on @qulib/analyzer (not the reverse).
 */

import { relative, basename } from 'node:path';
import { RepoAnalysisSchema, type RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
import { detectFramework } from './detect-framework.js';
import { computeAutomationMaturity } from '../scoring/automation-maturity.js';
import { RepoScanBudgetTracker, type RepoScanBudgetOptions } from './bounded-fs.js';

const MAX_REPO_ROUTES = 2000;
const MAX_REPO_TEST_FILES = 2000;
const MAX_COVERED_PATHS_PER_TEST = 200;
const MAX_MISSING_TEST_IDS = 1000;

const IGNORE_PATTERNS = ['**/node_modules/**', '**/.next/**', '**/dist/**', '**/build/**'];

function toPosix(path: string): string {
  return path.split('\\').join('/');
}

function normalizeRoutePath(path: string): string {
  const segments = path
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean)
    // Strip Next.js route groups `(marketing)` and parallel route slots `@modal`
    .filter((s) => !(s.startsWith('(') && s.endsWith(')')) && !s.startsWith('@'));
  if (segments.length === 0) return '/';
  return `/${segments.join('/')}`;
}

function detectTestType(filePath: string, content: string): RepoAnalysis['testFiles'][number]['type'] {
  const normalizedPath = toPosix(filePath);
  if (normalizedPath.includes('cypress/e2e')) return 'cypress-e2e';
  if (normalizedPath.includes('cypress/component')) return 'cypress-component';
  if (
    (normalizedPath.includes('playwright') || normalizedPath.includes('e2e')) &&
    normalizedPath.endsWith('.spec.ts')
  ) {
    return 'playwright';
  }
  if (/\bfrom\s+['"]vitest['"]|\brequire\(['"]vitest['"]\)/.test(content)) return 'vitest';
  if (/\bfrom\s+['"]jest['"]|\brequire\(['"]jest['"]\)/.test(content)) return 'jest';
  return 'other';
}

function extractCoveredPaths(content: string): string[] {
  const out = new Set<string>();
  for (const m of content.matchAll(/['"`](\/[a-zA-Z0-9\/_\-\[\]]+)['"`]/g)) {
    if (m[1]) out.add(m[1]);
    if (out.size >= MAX_COVERED_PATHS_PER_TEST) break;
  }
  return [...out];
}

export async function scanRepo(repoPath: string, budgetOverrides?: RepoScanBudgetOptions): Promise<RepoAnalysis> {
  const tracker = new RepoScanBudgetTracker(repoPath, budgetOverrides);
  const routes: RepoAnalysis['routes'] = [];

  const appRouterFiles = await tracker.boundedGlob(
    [
      'app/**/page.{tsx,ts,jsx,js}',
      'src/app/**/page.{tsx,ts,jsx,js}',
      'apps/*/app/**/page.{tsx,ts,jsx,js}',
      'apps/*/src/app/**/page.{tsx,ts,jsx,js}',
    ],
    { ignore: IGNORE_PATTERNS }
  );
  for (const file of appRouterFiles) {
    if (routes.length >= MAX_REPO_ROUTES) {
      tracker.markTruncated(1, 'maxRepoRoutes', `Repository route cap (${MAX_REPO_ROUTES}) reached; remaining routes omitted.`);
      break;
    }
    const rel = toPosix(relative(repoPath, file));
    const routeSegment = rel
      .replace(/^(?:apps\/[^/]+\/)?(?:src\/)?app\/?/, '')
      .replace(/(?:^|\/)page\.(?:tsx|ts|jsx|js)$/, '');
    const routePath = normalizeRoutePath(routeSegment);
    routes.push({ path: routePath, file: rel, method: 'GET' });
  }

  const pagesRouterFiles = await tracker.boundedGlob(
    [
      'pages/**/*.{tsx,ts,jsx,js}',
      'src/pages/**/*.{tsx,ts,jsx,js}',
      'apps/*/pages/**/*.{tsx,ts,jsx,js}',
      'apps/*/src/pages/**/*.{tsx,ts,jsx,js}',
    ],
    { ignore: [...IGNORE_PATTERNS, '**/pages/api/**', '**/src/pages/api/**'] }
  );
  for (const file of pagesRouterFiles) {
    if (routes.length >= MAX_REPO_ROUTES) {
      tracker.markTruncated(1, 'maxRepoRoutes', `Repository route cap (${MAX_REPO_ROUTES}) reached; remaining routes omitted.`);
      break;
    }
    const rel = toPosix(relative(repoPath, file));
    const name = basename(rel);
    if (name.startsWith('_')) continue;
    const routeSegment = rel
      .replace(/^(?:apps\/[^/]+\/)?(?:src\/)?pages\//, '')
      .replace(/\.(?:tsx|ts|jsx|js)$/, '');
    const routePath =
      routeSegment === 'index'
        ? '/'
        : normalizeRoutePath(routeSegment.replace(/\/index$/, ''));
    routes.push({ path: routePath, file: rel, method: 'GET' });
  }

  const svelteAndAstroFiles = await tracker.boundedGlob(
    [
      'src/routes/**/+page.svelte',
      'apps/*/src/routes/**/+page.svelte',
      'src/pages/**/*.astro',
      'apps/*/src/pages/**/*.astro',
    ],
    { ignore: IGNORE_PATTERNS }
  );
  for (const file of svelteAndAstroFiles) {
    if (routes.length >= MAX_REPO_ROUTES) {
      tracker.markTruncated(1, 'maxRepoRoutes', `Repository route cap (${MAX_REPO_ROUTES}) reached; remaining routes omitted.`);
      break;
    }
    const rel = toPosix(relative(repoPath, file));
    const routeSegment = rel
      .replace(/^(?:apps\/[^/]+\/)?src\/(?:routes|pages)\/?/, '')
      .replace(/(?:^|\/)\+page\.svelte$/, '')
      .replace(/\.astro$/, '')
      .replace(/(?:^|\/)index$/, '');
    routes.push({ path: normalizeRoutePath(routeSegment), file: rel, method: 'GET' });
  }

  const expressFiles = await tracker.boundedGlob(['src/**/*.ts', 'src/**/*.js'], {
    ignore: [
      ...IGNORE_PATTERNS,
      '**/*.test.ts',
      '**/*.test.tsx',
      '**/*.test.js',
      '**/*.test.jsx',
      '**/*.spec.ts',
      '**/*.spec.tsx',
      '**/*.spec.js',
      '**/*.spec.jsx',
      '**/*.cy.ts',
      '**/*.cy.tsx',
      '**/*.cy.js',
      '**/*.cy.jsx',
      '**/*.d.ts',
    ],
  });
  for (const file of expressFiles) {
    if (routes.length >= MAX_REPO_ROUTES) {
      tracker.markTruncated(1, 'maxRepoRoutes', `Repository route cap (${MAX_REPO_ROUTES}) reached; remaining routes omitted.`);
      break;
    }
    if (tracker.isDeadlineExceeded()) break;
    const content = await tracker.readBoundedTextFile(file);
    if (content === null) continue;
    const rel = toPosix(relative(repoPath, file));
    const routeRegex = /router\.(get|post|put|delete|patch)\s*\(\s*['"`]([^'"`]+)/gi;
    for (const match of content.matchAll(routeRegex)) {
      if (routes.length >= MAX_REPO_ROUTES) {
        tracker.markTruncated(1, 'maxRepoRoutes', `Repository route cap (${MAX_REPO_ROUTES}) reached; remaining routes omitted.`);
        break;
      }
      const method = match[1]?.toUpperCase() as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';
      const routePath = normalizeRoutePath(match[2] ?? '/');
      routes.push({ path: routePath, file: rel, method });
    }
  }

  const testFilePaths = await tracker.boundedGlob(
    [
      '**/*.spec.ts',
      '**/*.test.ts',
      '**/*.spec.tsx',
      '**/*.test.tsx',
      '**/cypress/e2e/**/*.ts',
      '**/cypress/e2e/**/*.cy.ts',
    ],
    { ignore: IGNORE_PATTERNS }
  );
  const testFiles: RepoAnalysis['testFiles'] = [];
  for (const file of [...new Set(testFilePaths)]) {
    if (testFiles.length >= MAX_REPO_TEST_FILES) {
      tracker.markTruncated(1, 'maxRepoTestFiles', `Repository test-file cap (${MAX_REPO_TEST_FILES}) reached; remaining test files omitted.`);
      break;
    }
    if (tracker.isDeadlineExceeded()) break;
    const content = await tracker.readBoundedTextFile(file);
    if (content === null) continue;
    const rel = toPosix(relative(repoPath, file));
    testFiles.push({
      file: rel,
      type: detectTestType(rel, content),
      coveredPaths: extractCoveredPaths(content),
    });
  }

  const cypressRoot = await tracker.boundedGlob(['cypress'], { onlyDirectories: true, absolute: false, deep: 1 });
  const e2eFolder = await tracker.boundedGlob(['cypress/e2e'], { onlyDirectories: true, absolute: false, deep: 1 });
  const componentFolder = await tracker.boundedGlob(['cypress/component'], { onlyDirectories: true, absolute: false, deep: 1 });
  const fixturesFolder = await tracker.boundedGlob(['cypress/fixtures'], { onlyDirectories: true, absolute: false, deep: 1 });
  const supportFolder = await tracker.boundedGlob(['cypress/support'], { onlyDirectories: true, absolute: false, deep: 1 });
  const commandsFile = await tracker.boundedGlob(['cypress/support/commands.ts'], { absolute: false, deep: 3 });
  const existingE2eFiles = await tracker.boundedGlob(['cypress/e2e/**/*.cy.ts'], { absolute: false });
  const existingComponentFiles = await tracker.boundedGlob(['cypress/component/**/*.cy.tsx'], {
    absolute: false,
  });

  const tsxFiles = await tracker.boundedGlob(['**/*.tsx'], {
    ignore: [...IGNORE_PATTERNS, '**/*.spec.tsx', '**/*.test.tsx', '**/*.cy.tsx'],
  });
  const missingTestIds: string[] = [];
  let interactiveTsxFilesScanned = 0;
  for (const file of tsxFiles) {
    if (missingTestIds.length >= MAX_MISSING_TEST_IDS) {
      tracker.markTruncated(1, 'maxMissingTestIds', `Missing test-id cap (${MAX_MISSING_TEST_IDS}) reached; remaining TSX files omitted.`);
      break;
    }
    if (tracker.isDeadlineExceeded()) break;
    const content = await tracker.readBoundedTextFile(file);
    if (content === null) continue;
    const rel = toPosix(relative(repoPath, file));
    const hasInteractive = content.includes('<button') || content.includes('<input') || content.includes('<a ');
    if (hasInteractive) {
      interactiveTsxFilesScanned += 1;
      const hasResilientSelectorHook =
        content.includes('data-testid') ||
        content.includes('data-cy') ||
        content.includes('data-test') ||
        content.includes('aria-label') ||
        content.includes('aria-labelledby') ||
        /\brole\s*=/.test(content) ||
        /\bhtmlFor\s*=/.test(content);
      if (!hasResilientSelectorHook) {
        missingTestIds.push(rel);
      }
    }
  }

  routes.sort((a, b) => `${a.path}:${a.method}:${a.file}`.localeCompare(`${b.path}:${b.method}:${b.file}`));
  testFiles.sort((a, b) => a.file.localeCompare(b.file));

  let framework: RepoAnalysis['framework'];
  try {
    framework = await detectFramework(repoPath, tracker);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    console.warn(`[qulib] framework detection failed for ${repoPath}: ${msg}`);
  }

  const base: Omit<RepoAnalysis, 'automationMaturity'> = {
    scannedAt: new Date().toISOString(),
    repoPath,
    routes,
    testFiles,
    missingTestIds: [...new Set(missingTestIds)].sort(),
    interactiveTsxFilesScanned,
    cypressStructure: {
      detected: cypressRoot.length > 0,
      e2eFolder: e2eFolder[0],
      componentFolder: componentFolder[0],
      fixturesFolder: fixturesFolder[0],
      supportFolder: supportFolder[0],
      hasCommandsFile: commandsFile.length > 0,
      existingE2eFiles,
      existingComponentFiles,
    },
    ...(framework ? { framework } : {}),
    ...(tracker.truncated
      ? {
          truncated: true,
          omittedCount: Math.max(1, tracker.omittedCount),
        }
      : {}),
    ...(tracker.warnings.length > 0 ? { scanWarnings: [...tracker.warnings] } : {}),
  };

  const parsed = RepoAnalysisSchema.parse(base);
  const automationMaturity = computeAutomationMaturity(parsed);
  return RepoAnalysisSchema.parse({ ...parsed, automationMaturity });
}
