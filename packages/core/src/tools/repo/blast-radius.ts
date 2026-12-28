import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { parseAllowedFilesystemRootsEnv, readBoundedRegularFile } from '../../security/bounded-read.js';
import {
  attributesAssignFilter,
  filterNamesFromAttributes,
  findUnsafeGitConfigDirective,
  gitVersionSupportsHardening,
  hardenedGitConfigArgs,
  hardenedGitEnv,
  MIN_GIT_VERSION,
  parseGitConfig,
  parseGitVersion,
} from '../../security/git-hardening.js';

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

/**
 * Inspects one git config file without running git. Missing files are fine; a symlink, a
 * non-regular file, a file owned by someone else, a file that does not parse, or any executable
 * directive or include is refused. Filter names the file defines are added to filterNames.
 */
async function inspectGitConfigFile(configPath: string, label: string, filterNames: Set<string>): Promise<void> {
  let cfgStat;
  try {
    cfgStat = await lstat(configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (cfgStat.isSymbolicLink() || !cfgStat.isFile()) {
    throw new Error(`Security violation: refusing to run git with symlinked or non-regular ${label}.`);
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && cfgStat.uid !== process.getuid()) {
    throw new Error(`Security violation: refusing to run git on ${label} owned by a different user.`);
  }
  const rawCfg = await readBoundedRegularFile(configPath, {
    maxBytes: 256 * 1024,
    label,
  });
  let entries;
  try {
    entries = parseGitConfig(rawCfg);
  } catch (err) {
    throw new Error(
      `Security violation: refusing to run git on a repository whose ${label} could not be parsed safely (${
        err instanceof Error ? err.message : String(err)
      }).`
    );
  }
  const unsafe = findUnsafeGitConfigDirective(entries);
  if (unsafe) {
    throw new Error(
      `Security violation: refusing to run git diff on a repository whose ${label} sets "${unsafe}" (executable filter/fsmonitor/diff/hook/helper settings and include directives are refused).`
    );
  }
  for (const e of entries) {
    if (e.section === 'filter' && e.subsection) filterNames.add(e.subsection);
  }
}

/**
 * Every config file git reads from one git directory: `config` and, with
 * extensions.worktreeConfig, `config.worktree` (for a linked worktree the git directory is
 * `<common>/worktrees/<name>`, so this is its own config.worktree). Both are inspected whether
 * or not the extension is on.
 */
async function inspectGitDirConfigs(gitDir: string, filterNames: Set<string>, labelPrefix = '.git'): Promise<void> {
  await inspectGitConfigFile(resolve(gitDir, 'config'), `${labelPrefix}/config`, filterNames);
  await inspectGitConfigFile(resolve(gitDir, 'config.worktree'), `${labelPrefix}/config.worktree`, filterNames);
}

const MAX_MODULE_DIRS_VISITED = 2000;
const MAX_MODULE_DEPTH = 24;
/** Directories inside a git directory that never hold a submodule git directory. */
const GIT_DIR_INTERNALS = new Set(['objects', 'refs', 'logs', 'hooks', 'info', 'lfs', 'rr-cache', 'branches']);

/**
 * Defence in depth: qulib never lets git recurse into submodules, but every submodule git
 * directory under `<common dir>/modules/**` (nested submodules included, and names with path
 * separators such as `modules/libs/x`) is inspected with the same parser, and an executable
 * directive in any of its config, config.worktree or worktrees/<name>/config.worktree files
 * refuses the repository. A symlink, or a tree too large or deep to walk, also refuses.
 */
async function inspectSubmoduleGitDirs(commonDir: string): Promise<void> {
  const ignoredNames = new Set<string>();
  const stack: Array<{ dir: string; label: string; depth: number }> = [
    { dir: resolve(commonDir, 'modules'), label: '.git/modules', depth: 0 },
  ];
  let visited = 0;
  while (stack.length > 0) {
    const { dir, label, depth } = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' || (err as NodeJS.ErrnoException)?.code === 'ENOTDIR') continue;
      throw err;
    }
    visited += 1;
    if (visited > MAX_MODULE_DIRS_VISITED || depth > MAX_MODULE_DEPTH) {
      throw new Error('Security violation: refusing to run git on a repository whose .git/modules tree is too large to inspect.');
    }
    const names = new Set(entries.map((e) => e.name));
    if (names.has('HEAD') || names.has('config')) {
      // A submodule git directory.
      await inspectGitDirConfigs(dir, ignoredNames, label);
      for (const e of entries) {
        if (e.isSymbolicLink() && (e.name === 'worktrees' || e.name === 'modules')) {
          throw new Error(`Security violation: refusing to run git with a symlinked ${label}/${e.name}.`);
        }
      }
      if (names.has('worktrees')) {
        const wts = await readdir(resolve(dir, 'worktrees'), { withFileTypes: true }).catch(() => []);
        for (const wt of wts) {
          if (wt.isSymbolicLink()) {
            throw new Error(`Security violation: refusing to run git with a symlinked ${label}/worktrees/${wt.name}.`);
          }
          if (!wt.isDirectory()) continue;
          await inspectGitConfigFile(
            resolve(dir, 'worktrees', wt.name, 'config.worktree'),
            `${label}/worktrees/${wt.name}/config.worktree`,
            ignoredNames
          );
        }
      }
      if (names.has('modules')) {
        stack.push({ dir: resolve(dir, 'modules'), label: `${label}/modules`, depth: depth + 1 });
      }
      continue;
    }
    // An intermediate directory of a submodule name containing "/" (modules/libs/x).
    for (const e of entries) {
      if (e.isSymbolicLink()) {
        throw new Error(`Security violation: refusing to run git with a symlinked ${label}/${e.name}.`);
      }
      if (e.isDirectory() && !GIT_DIR_INTERNALS.has(e.name)) {
        stack.push({ dir: resolve(dir, e.name), label: `${label}/${e.name}`, depth: depth + 1 });
      }
    }
  }
}

/**
 * `$GIT_DIR/info/attributes` is read even with `--attr-source`, so a repository whose
 * info/attributes assigns any filter (directly or through a macro) is refused.
 */
async function assertInfoAttributesAssignNoFilter(path: string): Promise<void> {
  let st;
  try {
    st = await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('Security violation: refusing to run git with a symlinked or non-regular .git/info/attributes.');
  }
  const raw = await readBoundedRegularFile(path, { maxBytes: 256 * 1024, label: '.git/info/attributes' });
  if (attributesAssignFilter(raw)) {
    throw new Error(
      'Security violation: refusing to run git on a repository whose .git/info/attributes assigns a filter (git reads it even with --attr-source).'
    );
  }
}

const verifiedGitBinaries = new Set<string>();

/** Refuses a git binary older than MIN_GIT_VERSION (no --attr-source). Checked once per binary. */
async function assertGitSupportsHardening(
  gitBinary: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  signal: AbortSignal | undefined
): Promise<void> {
  if (verifiedGitBinaries.has(gitBinary)) return;
  let out: string;
  try {
    ({ stdout: out } = await execFileAsync(gitBinary, ['--version'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: 4096,
      signal,
      env,
    }));
  } catch (err) {
    const procErr = err as { killed?: boolean; signal?: string; code?: string };
    if (procErr.killed || procErr.signal === 'SIGKILL' || procErr.code === 'ABORT_ERR') {
      throw new Error(`git --version timed out or was cancelled after ${timeoutMs}ms`);
    }
    throw err;
  }
  const version = parseGitVersion(out);
  if (!version || !gitVersionSupportsHardening(version)) {
    throw new Error(
      `git ${MIN_GIT_VERSION.join('.')} or newer is required for safe blast-radius analysis (it needs --attr-source); found ${
        version ? version.join('.') : JSON.stringify(out.trim().slice(0, 80))
      }.`
    );
  }
  verifiedGitBinaries.add(gitBinary);
}

async function collectAttributeFilterNames(path: string, filterNames: Set<string>): Promise<void> {
  try {
    const st = await lstat(path);
    if (!st.isFile()) return;
  } catch {
    return;
  }
  const raw = await readBoundedRegularFile(path, { maxBytes: 256 * 1024, label: 'git attributes' }).catch(() => '');
  for (const name of filterNamesFromAttributes(raw)) filterNames.add(name);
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

async function assertSafeGitMetadata(
  repoPath: string,
  allowedRoots: string[] | undefined,
  filterNames: Set<string>
): Promise<void> {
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
    await inspectGitDirConfigs(dotGitPath, filterNames);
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
      await inspectGitDirConfigs(resolvedGitDir, filterNames);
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
          await inspectGitDirConfigs(resolvedCommonDir, filterNames);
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
  // Filter names seen in config and attributes; each gets an empty command on the git command
  // line, so even a filter the static guard could not see is a no-op.
  const filterNames = new Set<string>();
  await assertSafeGitMetadata(canonicalRepoPath, effectiveAllowedRoots, filterNames);
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_DIFF_TIMEOUT_MS;
  const gitBinary = options.gitBinary ?? 'git';
  const gitEnv = hardenedGitEnv();
  await assertGitSupportsHardening(gitBinary, gitEnv, timeoutMs, options.signal);
  const safeGitFlags = hardenedGitConfigArgs();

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
    await assertSafeGitMetadata(discoveredToplevel, effectiveAllowedRoots, filterNames);
  }
  await inspectGitDirConfigs(discoveredGitDir, filterNames);
  if (discoveredGitCommonDir !== discoveredGitDir) {
    await inspectGitDirConfigs(discoveredGitCommonDir, filterNames);
  }
  await collectAttributeFilterNames(resolve(discoveredToplevel, '.gitattributes'), filterNames);
  await inspectSubmoduleGitDirs(discoveredGitCommonDir);
  await assertInfoAttributesAssignNoFilter(resolve(discoveredGitDir, 'info', 'attributes'));
  await assertInfoAttributesAssignNoFilter(resolve(discoveredGitCommonDir, 'info', 'attributes'));
  const diffGitFlags = hardenedGitConfigArgs(filterNames);

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      gitBinary,
      [
        ...diffGitFlags,
        '-C',
        canonicalRepoPath,
        'diff',
        '--ignore-submodules=all',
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
  // git ran inside absRepo: with a pinned root, refuse output gathered after a root swap.
  await tracker.assertRootUnchanged();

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

  // Fail closed: propagate every skip/truncation that fed this result so an incomplete
  // reverse-import graph is never mistaken for "no affected routes".
  const truncated = Boolean(tracker.truncated || repo.truncated || apiSurface.truncated);
  const omittedCount = tracker.omittedCount + (repo.omittedCount ?? 0) + (apiSurface.omittedCount ?? 0);
  const scanWarnings = [
    ...new Set([...tracker.warnings, ...(repo.scanWarnings ?? []), ...(apiSurface.scanWarnings ?? [])]),
  ];
  if (truncated) {
    scanWarnings.unshift(
      'Blast-radius analysis is INCOMPLETE: some sources were skipped, so affected routes/APIs may be missing.'
    );
  }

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
    truncated,
    omittedCount,
    ...(scanWarnings.length > 0 ? { scanWarnings } : {}),
  });
}
