import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { parseAllowedFilesystemRootsEnv, readBoundedRegularFile } from '../../security/bounded-read.js';

const execFileAsync = promisify(execFile);
const DEFAULT_GIT_DIFF_TIMEOUT_MS = 10_000;
const MAX_GIT_DIFF_BUFFER_BYTES = 8 * 1024 * 1024;
import {
  BlastRadiusResultSchema,
  type BlastRadiusResult,
} from '../../schemas/blast-radius.schema.js';
import type { RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
import { discoverApiSurfaceWithRepo, type ApiSurface } from './api-surface.js';
import { RepoScanBudgetTracker, type RepoScanBudgetOptions } from './bounded-fs.js';
import { scanRepo } from './scan.js';

const IGNORE_PATTERNS = ['**/node_modules/**', '**/.next/**', '**/dist/**', '**/build/**', '**/.git/**'];
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.svelte', '.astro', '.vue'];
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@~^:-]+$/;

function toPosix(p: string): string {
  return p.split('\\').join('/');
}

export function validateGitDiffRef(diffRef: string): string {
  const trimmed = diffRef.trim();
  if (!trimmed) {
    throw new Error('diffRef must not be empty.');
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid diffRef "${trimmed}": git option flags starting with "-" are refused.`);
  }
  if (!SAFE_GIT_REF_RE.test(trimmed) || trimmed.includes('..') && trimmed.includes('....')) {
    throw new Error(`Invalid diffRef "${trimmed}": contains unsupported characters.`);
  }
  return trimmed;
}

export interface ResolveGitChangedFilesOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  gitBinary?: string;
  /** Optional allowed filesystem roots; discovered Git top-level must reside inside one of them. */
  allowedRoots?: string[];
}

const UNSAFE_GIT_CONFIG_DIRECTIVE_RE =
  /(?:^|\])\s*(?:fsmonitor|clean|smudge|process|textconv|external|sshCommand|askPass)\s*=/im;
const UNSAFE_GIT_CONFIG_INCLUDE_RE = /\[\s*include(?:if\b|\s*\])/i;

async function inspectGitConfigFile(configPath: string): Promise<void> {
  let cfgStat;
  try {
    cfgStat = await lstat(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) {
    throw new Error('Security violation: refusing to run git with symlinked or non-regular .git/config.');
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && cfgStat.uid !== process.getuid()) {
    throw new Error('Security violation: refusing to run git on .git/config owned by a different user.');
  }
  const rawCfg = await readBoundedRegularFile(configPath, {
    maxBytes: 256 * 1024,
    label: '.git/config',
  });
  const foldedCfg = rawCfg.replace(/\\\r?\n/g, '');
  if (UNSAFE_GIT_CONFIG_DIRECTIVE_RE.test(foldedCfg) || UNSAFE_GIT_CONFIG_INCLUDE_RE.test(foldedCfg)) {
    throw new Error(
      'Security violation: refusing to run git diff on repository with executable filter/fsmonitor/diff or include directives in .git/config.'
    );
  }
}

async function assertPathInsideAllowedRoots(
  candidatePath: string,
  allowedRoots: string[] | undefined,
  label: string
): Promise<string> {
  const canonicalCandidate = await realpath(resolve(candidatePath)).catch(() => resolve(candidatePath));
  if (allowedRoots && allowedRoots.length > 0) {
    let allowed = false;
    for (const root of allowedRoots) {
      const canonicalRoot = await realpath(resolve(root)).catch(() => resolve(root));
      if (canonicalCandidate === canonicalRoot || canonicalCandidate.startsWith(canonicalRoot + sep)) {
        allowed = true;
        break;
      }
    }
    if (!allowed) {
      throw new Error(
        `Security violation: ${label} resolves outside configured allowed roots; refusing parent-worktree/gitdir escape.`
      );
    }
  }
  return canonicalCandidate;
}

async function assertSafeGitMetadata(repoPath: string, allowedRoots?: string[]): Promise<void> {
  const dotGitPath = resolve(repoPath, '.git');
  let gitStat;
  try {
    gitStat = await lstat(dotGitPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (gitStat.isSymbolicLink()) {
    throw new Error('Security violation: refusing to run git in repository with symlinked .git entry.');
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && gitStat.uid !== process.getuid()) {
    throw new Error('Security violation: refusing to run git on repository .git owned by a different user.');
  }
  if (gitStat.isDirectory()) {
    await inspectGitConfigFile(resolve(dotGitPath, 'config'));
  } else if (gitStat.isFile()) {
    const pointer = await readBoundedRegularFile(dotGitPath, {
      maxBytes: 4096,
      label: '.git worktree pointer',
    });
    const match = pointer.match(/^\s*gitdir:\s*(.+)\s*$/m);
    if (match?.[1]) {
      const resolvedGitDir = await assertPathInsideAllowedRoots(
        resolve(repoPath, match[1].trim()),
        allowedRoots,
        'discovered .git gitdir pointer'
      );
      await inspectGitConfigFile(resolve(resolvedGitDir, 'config'));
      const commonDirFile = resolve(resolvedGitDir, 'commondir');
      if (existsSync(commonDirFile)) {
        const commonRel = (
          await readBoundedRegularFile(commonDirFile, { maxBytes: 4096, label: '.git commondir' })
        ).trim();
        if (commonRel) {
          const resolvedCommonDir = await assertPathInsideAllowedRoots(
            resolve(resolvedGitDir, commonRel),
            allowedRoots,
            'discovered .git commondir'
          );
          await inspectGitConfigFile(resolve(resolvedCommonDir, 'config'));
        }
      }
    }
  }
}

export async function resolveGitChangedFiles(
  repoPath: string,
  diffRef: string,
  options: ResolveGitChangedFilesOptions = {}
): Promise<string[]> {
  const safeRef = validateGitDiffRef(diffRef);
  const absRepoPath = resolve(repoPath);
  const canonicalRepoPath = await realpath(absRepoPath).catch(() => absRepoPath);
  const effectiveAllowedRoots = options.allowedRoots ?? parseAllowedFilesystemRootsEnv();
  await assertSafeGitMetadata(canonicalRepoPath, effectiveAllowedRoots);
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_DIFF_TIMEOUT_MS;
  const gitBinary = options.gitBinary ?? 'git';
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  const safeGitFlags = [
    '-c',
    'core.fsmonitor=false',
    '-c',
    'diff.external=',
    '-c',
    'diff.relative=false',
    '-c',
    'core.hooksPath=/dev/null',
  ];

  // Discover canonical Git top-level, git-dir, and git-common-dir FIRST so a nested allowed
  // subdirectory or `.git` gitfile pointer cannot escape into an unauthorized parent/external
  // repository or uninspected `.git/config`.
  let revParseRaw: string;
  try {
    ({ stdout: revParseRaw } = await execFileAsync(
      gitBinary,
      [...safeGitFlags, '-C', canonicalRepoPath, 'rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir'],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 64 * 1024,
        signal: options.signal,
        env: gitEnv,
      }
    ));
  } catch (err) {
    const procErr = err as { killed?: boolean; signal?: string; code?: string };
    if (procErr.killed || procErr.signal === 'SIGKILL' || procErr.code === 'ABORT_ERR') {
      throw new Error(`git rev-parse timed out or was cancelled after ${timeoutMs}ms`);
    }
    throw err;
  }

  const revLines = revParseRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (revLines.length < 3) {
    throw new Error('git rev-parse did not return toplevel, git-dir, and git-common-dir.');
  }

  const discoveredToplevel = await assertPathInsideAllowedRoots(
    revLines[0]!,
    effectiveAllowedRoots,
    'discovered Git repository top-level'
  );
  const discoveredGitDir = await assertPathInsideAllowedRoots(
    resolve(canonicalRepoPath, revLines[1]!),
    effectiveAllowedRoots,
    'discovered Git directory (--git-dir)'
  );
  const discoveredGitCommonDir = await assertPathInsideAllowedRoots(
    resolve(canonicalRepoPath, revLines[2]!),
    effectiveAllowedRoots,
    'discovered Git common directory (--git-common-dir)'
  );

  if (discoveredToplevel !== canonicalRepoPath) {
    await assertSafeGitMetadata(discoveredToplevel, effectiveAllowedRoots);
  }
  await inspectGitConfigFile(resolve(discoveredGitDir, 'config'));
  if (discoveredGitCommonDir !== discoveredGitDir) {
    await inspectGitConfigFile(resolve(discoveredGitCommonDir, 'config'));
  }

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      gitBinary,
      [
        ...safeGitFlags,
        '-C',
        canonicalRepoPath,
        'diff',
        '--no-relative',
        '--no-ext-diff',
        '--no-textconv',
        '--name-only',
        safeRef,
        '--',
        '.',
      ],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: MAX_GIT_DIFF_BUFFER_BYTES,
        signal: options.signal,
        env: gitEnv,
      }
    ));
  } catch (err) {
    const procErr = err as { killed?: boolean; signal?: string; code?: string; message?: string };
    if (procErr.killed || procErr.signal === 'SIGKILL' || procErr.code === 'ABORT_ERR') {
      throw new Error(`git diff timed out or was cancelled after ${timeoutMs}ms`);
    }
    throw err;
  }

  // Filter every returned path to stay canonically inside canonicalRepoPath
  const scopedFiles: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = toPosix(rawLine.trim());
    if (!trimmed) continue;
    const absChanged = resolve(discoveredToplevel, trimmed);
    if (absChanged === canonicalRepoPath || absChanged.startsWith(canonicalRepoPath + sep)) {
      const relToRepo = toPosix(relative(canonicalRepoPath, absChanged));
      if (relToRepo && !relToRepo.startsWith('..')) {
        scopedFiles.push(relToRepo);
      }
    }
  }
  return [...new Set(scopedFiles)];
}

const IMPORT_SPECIFIER_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)|require\(\s*['"]([^'"]+)['"]\s*\)/g;

function extractImportSpecifiers(source: string): string[] {
  const specs: string[] = [];
  let match: RegExpExecArray | null;
  IMPORT_SPECIFIER_RE.lastIndex = 0;
  while ((match = IMPORT_SPECIFIER_RE.exec(source)) !== null) {
    const spec = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (spec) specs.push(spec);
  }
  return specs;
}

interface AliasMapping {
  prefix: string;
  targets: string[];
}

async function loadTsconfigAliases(repoPath: string, tracker: RepoScanBudgetTracker): Promise<AliasMapping[]> {
  const aliases: AliasMapping[] = [];
  const tsconfigPath = resolve(repoPath, 'tsconfig.json');
  if (existsSync(tsconfigPath)) {
    try {
      const raw = await tracker.readBoundedTextFile(tsconfigPath);
      if (!raw) throw new Error('skipped');
      // Strip single-line and block comments tolerated by tsconfig JSONC
      const cleaned = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      const parsed = JSON.parse(cleaned) as {
        compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> };
      };
      const baseUrl = parsed.compilerOptions?.baseUrl
        ? toPosix(parsed.compilerOptions.baseUrl).replace(/^\.\//, '')
        : '';
      const paths = parsed.compilerOptions?.paths ?? {};
      for (const [pattern, rawTargets] of Object.entries(paths)) {
        if (!pattern.endsWith('/*') || !Array.isArray(rawTargets)) continue;
        const prefix = pattern.slice(0, -1); // e.g. "@/"
        const targets = rawTargets
          .filter((t) => typeof t === 'string')
          .map((t) => {
            const stripped = toPosix(t).replace(/^\.\//, '').replace(/\*$/, '');
            return baseUrl ? posix.join(baseUrl, stripped) : stripped;
          });
        if (targets.length > 0) aliases.push({ prefix, targets });
      }
    } catch {
      // Fall back to standard conventions below
    }
  }
  // Always include standard @/ and ~/ fallbacks (root and src/)
  aliases.push({ prefix: '@/', targets: ['', 'src/'] });
  aliases.push({ prefix: '~/', targets: ['', 'src/'] });
  return aliases;
}

function resolveCandidateFile(candidateBase: string, knownFiles: Set<string>): string | null {
  const normalized = posix.normalize(candidateBase).replace(/^\.\//, '');
  if (knownFiles.has(normalized)) return normalized;

  // Handle TypeScript ESM `.js` -> `.ts` / `.tsx` imports
  if (normalized.endsWith('.js')) {
    const stem = normalized.slice(0, -3);
    for (const ext of ['.ts', '.tsx', '.jsx', '.mjs']) {
      if (knownFiles.has(stem + ext)) return stem + ext;
    }
  }

  for (const ext of SOURCE_EXTENSIONS) {
    if (knownFiles.has(normalized + ext)) return normalized + ext;
  }
  for (const ext of SOURCE_EXTENSIONS) {
    const idx = posix.join(normalized, `index${ext}`);
    if (knownFiles.has(idx)) return idx;
  }
  return null;
}

function resolveImportToRepoFile(
  importerRel: string,
  specifier: string,
  knownFiles: Set<string>,
  aliases: AliasMapping[]
): string | null {
  if (specifier.startsWith('.')) {
    const importerDir = posix.dirname(importerRel);
    const joined = importerDir === '.' ? specifier : posix.join(importerDir, specifier);
    return resolveCandidateFile(joined, knownFiles);
  }

  // Monorepo app-scoped @/ alias (e.g. importer in apps/web/src/app/page.tsx importing @/components/Card)
  const monorepoAppMatch = importerRel.match(/^(apps\/[^/]+)\//);
  if (monorepoAppMatch && (specifier.startsWith('@/') || specifier.startsWith('~/'))) {
    const appRoot = monorepoAppMatch[1]!;
    const rest = specifier.slice(2);
    for (const sub of ['', 'src/']) {
      const hit = resolveCandidateFile(posix.join(appRoot, sub, rest), knownFiles);
      if (hit) return hit;
    }
  }

  for (const alias of aliases) {
    if (specifier.startsWith(alias.prefix)) {
      const rest = specifier.slice(alias.prefix.length);
      for (const target of alias.targets) {
        const candidate = target ? posix.join(target, rest) : rest;
        const hit = resolveCandidateFile(candidate, knownFiles);
        if (hit) return hit;
      }
    }
  }

  return null;
}

function classifyGlobalImpactReason(relFile: string): string | null {
  if (/^(?:apps\/[^/]+\/)?package\.json$/.test(relFile)) {
    return `Dependency manifest changed (${relFile})`;
  }
  if (/^(?:apps\/[^/]+\/)?(?:src\/)?middleware\.(?:ts|tsx|js|mjs)$/.test(relFile)) {
    return `Routing middleware changed (${relFile})`;
  }
  if (/^(?:apps\/[^/]+\/)?(?:src\/)?app\/layout\.(?:tsx|ts|jsx|js)$/.test(relFile)) {
    return `Root application layout changed (${relFile})`;
  }
  if (/^(?:apps\/[^/]+\/)?(?:src\/)?pages\/_(?:app|document)\.(?:tsx|ts|jsx|js)$/.test(relFile)) {
    return `Root Pages shell changed (${relFile})`;
  }
  if (/prisma\/schema\.prisma$|drizzle\/|migrations\//.test(relFile)) {
    return `Database schema or migration changed (${relFile})`;
  }
  if (/next\.config\.|vite\.config\.|astro\.config\.|svelte\.config\./.test(relFile)) {
    return `Framework build/router config changed (${relFile})`;
  }
  return null;
}

export interface ComputeBlastRadiusOptions {
  diffRef?: string;
  changedFiles?: string[];
  maxHops?: number;
  repoAnalysis?: RepoAnalysis;
  apiSurface?: ApiSurface;
  budgets?: RepoScanBudgetOptions;
  gitTimeoutMs?: number;
}

/**
 * Map a `git diff` (or explicit list of changed repo-relative files) through
 * the repository's static reverse-import graph to exact affected UI routes,
 * affected API endpoints, and untested changed routes.
 */
export async function computeBlastRadius(
  repoPath: string,
  options: ComputeBlastRadiusOptions = {}
): Promise<BlastRadiusResult> {
  const absRepo = resolve(repoPath);
  const tracker = new RepoScanBudgetTracker(absRepo, options.budgets);
  const diffRef = options.diffRef ?? 'HEAD';
  const maxHops = options.maxHops ?? 6;

  const changedFiles = options.changedFiles
    ? [...new Set(options.changedFiles.map((f) => toPosix(f.trim())).filter(Boolean))]
    : await resolveGitChangedFiles(absRepo, diffRef, {
        timeoutMs: options.gitTimeoutMs,
        signal: options.budgets?.signal,
      });

  const repo = options.repoAnalysis ?? (await scanRepo(absRepo, options.budgets));
  const apiSurface =
    options.apiSurface ??
    (await discoverApiSurfaceWithRepo(absRepo, repo, {
      enableTier3: false,
      budgets: options.budgets,
    }));

  const allSourceAbs = await tracker.boundedGlob(
    ['**/*.{ts,tsx,js,jsx,mjs,cjs,svelte,astro,vue}'],
    { ignore: IGNORE_PATTERNS }
  );

  const relSourceFiles = allSourceAbs.map((abs) => toPosix(relative(absRepo, abs)));
  const knownFiles = new Set<string>(relSourceFiles);
  const aliases = await loadTsconfigAliases(absRepo, tracker);

  // Build reverse dependency graph: targetFile -> Set<importerFile>
  const reverseImporters = new Map<string, Set<string>>();
  for (const absFile of allSourceAbs) {
    if (tracker.isDeadlineExceeded()) break;
    const content = await tracker.readBoundedTextFile(absFile);
    if (content === null) continue;
    const importerRel = toPosix(relative(absRepo, absFile));
    const specs = extractImportSpecifiers(content);
    for (const spec of specs) {
      const resolvedTarget = resolveImportToRepoFile(importerRel, spec, knownFiles, aliases);
      if (!resolvedTarget || resolvedTarget === importerRel) continue;
      let set = reverseImporters.get(resolvedTarget);
      if (!set) {
        set = new Set<string>();
        reverseImporters.set(resolvedTarget, set);
      }
      set.add(importerRel);
    }
  }

  // Bounded BFS from changedFiles up the reverse-import graph
  const reached = new Map<string, number>();
  const bfsQueue: Array<{ file: string; depth: number }> = [];
  for (const cf of changedFiles) {
    reached.set(cf, 0);
    bfsQueue.push({ file: cf, depth: 0 });
  }

  while (bfsQueue.length > 0) {
    const current = bfsQueue.shift()!;
    if (current.depth >= maxHops) continue;
    const importers = reverseImporters.get(current.file);
    if (!importers) continue;
    for (const imp of importers) {
      if (!reached.has(imp)) {
        reached.set(imp, current.depth + 1);
        bfsQueue.push({ file: imp, depth: current.depth + 1 });
      }
    }
  }

  const reachedFiles = [...reached.keys()].sort();
  const reachedSet = new Set(reachedFiles);

  // Also check nested Next.js layout.tsx files: changing app/billing/layout.tsx affects all routes under app/billing/**
  const changedLayoutDirs: string[] = [];
  for (const rf of reachedFiles) {
    if (/\/layout\.(?:tsx|ts|jsx|js)$/.test(rf) && !/^(?:apps\/[^/]+\/)?(?:src\/)?app\/layout\./.test(rf)) {
      changedLayoutDirs.push(`${posix.dirname(rf)}/`);
    }
  }

  const globalImpactReasons: string[] = [];
  for (const cf of changedFiles) {
    const reason = classifyGlobalImpactReason(cf);
    if (reason) globalImpactReasons.push(reason);
  }
  const globalImpact = globalImpactReasons.length > 0;

  const affectedRouteSet = new Set<string>();
  for (const r of repo.routes) {
    const routeFile = toPosix(r.file);
    if (
      reachedSet.has(routeFile) ||
      changedLayoutDirs.some((dirPrefix) => routeFile.startsWith(dirPrefix))
    ) {
      affectedRouteSet.add(r.path);
    }
  }

  const affectedApis: BlastRadiusResult['affectedApis'] = [];
  const seenApiKeys = new Set<string>();
  for (const ep of apiSurface.endpoints) {
    const epFile = toPosix(ep.sourceFile);
    if (reachedSet.has(epFile)) {
      const k = `${ep.method}:${ep.path}:${epFile}`;
      if (!seenApiKeys.has(k)) {
        seenApiKeys.add(k);
        affectedApis.push({
          method: ep.method,
          path: ep.path,
          sourceFile: epFile,
        });
      }
    }
  }

  const coveredPaths = new Set<string>();
  for (const tf of repo.testFiles) {
    for (const cp of tf.coveredPaths) {
      coveredPaths.add(cp);
    }
  }

  const affectedRoutes = [...affectedRouteSet].sort();
  const untestedAffectedRoutes = affectedRoutes.filter((rp) => !coveredPaths.has(rp));

  return BlastRadiusResultSchema.parse({
    computedAt: new Date().toISOString(),
    repoPath: absRepo,
    diffRef,
    changedFiles,
    reachedFiles,
    affectedRoutes,
    untestedAffectedRoutes,
    affectedApis,
    globalImpact,
    globalImpactReasons,
  });
}
