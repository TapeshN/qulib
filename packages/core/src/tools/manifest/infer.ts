import { lstat, opendir, realpath } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import {
  ManifestHttpUrlSchema,
  PRODUCT_NAME_MAX_LENGTH,
  PRODUCT_NAME_PATTERN,
  QulibProductManifestSchema,
  createDefaultProductManifest,
  findSecretViolationInString,
  type ProductRole,
  type ProductSurface,
  type QulibProductManifest,
  type RoleAuthMechanism,
  type RolePrivilege,
} from '../../schemas/product-manifest.schema.js';
import {
  parseAllowedFilesystemRootsEnv,
  readBoundedRegularFile,
} from '../../security/bounded-read.js';
import { redactSecretsInText } from '../../security/url-safety.js';
import { discoverApiSurfaceWithRepo } from '../repo/api-surface.js';
import { RepoScanBudgetTracker } from '../repo/bounded-fs.js';
import { scanRepo } from '../repo/scan.js';

export interface InferProductManifestOptions {
  repoPath: string;
  productName?: string;
  stagingUrl?: string;
  productionUrl?: string;
}

const MAX_CONFIG_FILE_BYTES = 512 * 1024;
const MAX_AGENT_DOC_BYTES = 256 * 1024;
const MAX_AGENT_RULES_CHARS = 3000;
const MAX_WORKFLOW_ENTRIES = 32;
const MAX_WORKSPACE_PACKAGES = 16;

interface PackageJsonShape {
  name?: string;
  repository?: string | { url?: string };
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

async function resolveCanonicalRepoDir(repoPath: string): Promise<string> {
  const trimmed = repoPath.trim();
  if (!trimmed) {
    throw new Error('repoPath must be a non-empty directory path.');
  }
  const abs = resolve(trimmed);
  let st;
  try {
    st = await lstat(abs);
  } catch {
    throw new Error(`Repository path does not exist or is not accessible: ${abs}`);
  }
  if (!st.isDirectory() && !st.isSymbolicLink()) {
    throw new Error(`Repository path is not a directory: ${abs}`);
  }
  const canonical = await realpath(abs);
  const canonStat = await lstat(canonical);
  if (!canonStat.isDirectory()) {
    throw new Error(`Repository path does not resolve to a directory: ${canonical}`);
  }

  const allowedRoots = parseAllowedFilesystemRootsEnv();
  if (allowedRoots && allowedRoots.length > 0) {
    let matched = false;
    for (const root of allowedRoots) {
      try {
        const rootReal = await realpath(resolve(root));
        if (canonical === rootReal || canonical.startsWith(rootReal + sep)) {
          matched = true;
          break;
        }
      } catch {
        // Ignore unresolvable root entry
      }
    }
    if (!matched) {
      throw new Error('Security violation: repoPath is outside configured QULIB_MCP_ALLOWED_ROOTS.');
    }
  }

  return canonical;
}

async function readContainedFileOrNull(
  canonicalRepoRoot: string,
  relPath: string,
  maxBytes = MAX_CONFIG_FILE_BYTES
): Promise<string | null> {
  const absPath = join(canonicalRepoRoot, relPath);
  try {
    return await readBoundedRegularFile(absPath, {
      maxBytes,
      allowedRoots: [canonicalRepoRoot],
      allowedRootsAreCanonical: true,
      label: relPath,
    });
  } catch {
    return null;
  }
}

async function regularFileExistsWithinRoot(
  canonicalRepoRoot: string,
  relPath: string
): Promise<boolean> {
  const absPath = join(canonicalRepoRoot, relPath);
  try {
    const st = await lstat(absPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const real = await realpath(absPath);
    return real === canonicalRepoRoot || real.startsWith(canonicalRepoRoot + sep);
  } catch {
    return false;
  }
}

async function listRegularFilesInSubdir(
  canonicalRepoRoot: string,
  relDir: string,
  maxEntries: number
): Promise<string[]> {
  const dirPath = join(canonicalRepoRoot, relDir);
  try {
    const st = await lstat(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return [];
    const realDir = await realpath(dirPath);
    if (realDir !== canonicalRepoRoot && !realDir.startsWith(canonicalRepoRoot + sep)) {
      return [];
    }
  } catch {
    return [];
  }

  const names: string[] = [];
  let dh;
  try {
    dh = await opendir(dirPath);
    let visited = 0;
    for await (const entry of dh) {
      visited += 1;
      if (visited > maxEntries) break;
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      names.push(entry.name);
    }
  } catch {
    return [];
  } finally {
    if (dh) await dh.close().catch(() => {});
  }
  return names.sort();
}

async function readPackageJson(
  canonicalRepoRoot: string,
  relPath = 'package.json'
): Promise<PackageJsonShape | null> {
  const raw = await readContainedFileOrNull(canonicalRepoRoot, relPath);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as PackageJsonShape;
  } catch {
    return null;
  }
}

async function collectWorkspacePackageJsons(
  canonicalRepoRoot: string
): Promise<PackageJsonShape[]> {
  const results: PackageJsonShape[] = [];
  const rootPkg = await readPackageJson(canonicalRepoRoot, 'package.json');
  if (rootPkg) results.push(rootPkg);

  for (const container of ['apps', 'packages']) {
    const dirPath = join(canonicalRepoRoot, container);
    let st;
    try {
      st = await lstat(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      const realDir = await realpath(dirPath);
      if (realDir !== canonicalRepoRoot && !realDir.startsWith(canonicalRepoRoot + sep)) continue;
    } catch {
      continue;
    }

    const subdirs: string[] = [];
    let dh;
    try {
      dh = await opendir(dirPath);
      for await (const entry of dh) {
        if (subdirs.length >= MAX_WORKSPACE_PACKAGES) break;
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        subdirs.push(entry.name);
      }
    } catch {
      continue;
    } finally {
      if (dh) await dh.close().catch(() => {});
    }

    for (const sub of subdirs.sort()) {
      if (results.length >= MAX_WORKSPACE_PACKAGES + 1) break;
      const pkg = await readPackageJson(canonicalRepoRoot, join(container, sub, 'package.json'));
      if (pkg) results.push(pkg);
    }
  }

  return results;
}

function collectAllDeps(pkgs: PackageJsonShape[]): Set<string> {
  const deps = new Set<string>();
  for (const pkg of pkgs) {
    for (const bucket of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
      if (!bucket) continue;
      for (const key of Object.keys(bucket)) {
        deps.add(key);
      }
    }
  }
  return deps;
}

function hasDepPrefix(deps: ReadonlySet<string>, prefix: string): boolean {
  for (const dep of deps) {
    if (dep.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Reduces a package / directory / caller-supplied name to one `product.name` accepts
 * (`PRODUCT_NAME_PATTERN`, `PRODUCT_NAME_MAX_LENGTH`): unsupported characters become "-",
 * leading punctuation is dropped, and anything left empty or secret-shaped falls back to
 * `unnamed-product`.
 */
function sanitizeProductName(raw: string): string {
  const withoutScope = raw.replace(/^@[^/]+\//, '').trim();
  const cleaned = withoutScope
    .replace(/[^A-Za-z0-9._ -]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, PRODUCT_NAME_MAX_LENGTH)
    .trim();
  if (!cleaned || !PRODUCT_NAME_PATTERN.test(cleaned) || findSecretViolationInString(cleaned)) {
    return 'unnamed-product';
  }
  return cleaned;
}

/**
 * Scrubs emails, tokens, API keys, JWTs, PEM blocks, and credentialed URLs from
 * repo engineering docs (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`) before
 * distilling them into `standards.codeAndPr.agentRulesMarkdown`.
 */
function sanitizeAgentRulesText(raw: string): string {
  let text = raw
    // Remove HTML comments
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Scrub mailto links and email addresses
    .replace(/mailto:[^\s"'<>)]+/gi, '[REDACTED_EMAIL]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]');

  // Standard Qulib redaction pass
  text = redactSecretsInText(text);

  // Additional deterministic scrubbing matching product-manifest secret rules
  text = text
    .replace(/https?:\/\/[^\s/@"'<>]+(?::[^\s/@"'<>]*)?@([^\s"'<>]+)/gi, 'https://$1')
    .replace(/\bsk_[A-Za-z0-9_-]{3,}/g, '[REDACTED_KEY]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, '[REDACTED_KEY]')
    .replace(/\brk_(?:live|test)_[A-Za-z0-9]{4,}/g, '[REDACTED_KEY]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{3,}|github_pat_[A-Za-z0-9_]{3,})/g, '[REDACTED_KEY]')
    .replace(/\bglpat-[A-Za-z0-9_-]{3,}/g, '[REDACTED_KEY]')
    .replace(/\beyJ[A-Za-z0-9_-]{3,}(?:\.[A-Za-z0-9_-]+)*/g, '[REDACTED_JWT]')
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_KEY]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, '[REDACTED_KEY]')
    .replace(/\bnpm_[A-Za-z0-9]{12,}/g, '[REDACTED_KEY]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/\bwhsec_[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
    .replace(
      /\b(Bearer|Basic)\s+(?!\[REDACTED\])(?:(?=[A-Za-z0-9._~+/=-]*[0-9._+/=-])[A-Za-z0-9._~+/=-]{8,}|[A-Za-z0-9._~+/=-]{20,})/gi,
      '$1 [REDACTED]'
    );

  // Normalize line endings and collapse excess whitespace
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trimEnd());
  const compacted: string[] = [];
  let blankStreak = 0;
  for (const line of lines) {
    if (!line.trim()) {
      blankStreak += 1;
      if (blankStreak <= 1 && compacted.length > 0) compacted.push('');
      continue;
    }
    blankStreak = 0;
    compacted.push(line);
  }

  let out = compacted.join('\n').trim();
  // Defense-in-depth guarantee: never emit anything violating manifest secret rules
  if (findSecretViolationInString(out)) {
    out = out
      .split(/\r?\n/)
      .filter((line) => !findSecretViolationInString(line))
      .join('\n')
      .trim();
  }
  return out;
}

async function distillAgentRulesMarkdown(canonicalRepoRoot: string): Promise<string> {
  const sources = ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md'] as const;
  const labeledSections: string[] = [];

  for (const fileName of sources) {
    const raw = await readContainedFileOrNull(canonicalRepoRoot, fileName, MAX_AGENT_DOC_BYTES);
    if (!raw) continue;
    const cleaned = sanitizeAgentRulesText(raw);
    if (!cleaned) continue;
    labeledSections.push(`### Source: ${fileName}\n${cleaned}`);
  }

  if (labeledSections.length === 0) return '';

  const combined = labeledSections.join('\n\n').trim();
  if (combined.length <= MAX_AGENT_RULES_CHARS) {
    return combined;
  }
  const suffix = '\n...[truncated]';
  return `${combined.slice(0, MAX_AGENT_RULES_CHARS - suffix.length).trimEnd()}${suffix}`;
}

function inferWorkflowTargetTier(
  fileName: string
): 'staging' | 'production' | 'preview' | undefined {
  const lower = fileName.toLowerCase();
  if (/(?:prod|production|release|publish|deploy-main)/.test(lower)) return 'production';
  if (/(?:staging|stage|uat)/.test(lower)) return 'staging';
  if (/(?:preview|pull-request|pr[-_.]|ci\.)/.test(lower)) return 'preview';
  return undefined;
}

function parseSafeVcsFromRepositoryField(
  repoField: PackageJsonShape['repository']
): QulibProductManifest['tools']['vcs'][number] | null {
  const raw = typeof repoField === 'string' ? repoField : repoField?.url;
  if (!raw || typeof raw !== 'string') return null;

  let normalized = raw.trim().replace(/^git\+/, '').replace(/\.git$/i, '');
  if (normalized.startsWith('github:')) {
    normalized = `https://github.com/${normalized.slice('github:'.length)}`;
  } else if (normalized.startsWith('gitlab:')) {
    normalized = `https://gitlab.com/${normalized.slice('gitlab:'.length)}`;
  } else if (normalized.startsWith('bitbucket:')) {
    normalized = `https://bitbucket.org/${normalized.slice('bitbucket:'.length)}`;
  }

  let parsedUrl: URL;
  try {
    const checked = ManifestHttpUrlSchema.safeParse(normalized);
    if (!checked.success) return null;
    parsedUrl = new URL(checked.data);
  } catch {
    return null;
  }

  const host = parsedUrl.hostname.toLowerCase();
  let provider: QulibProductManifest['tools']['vcs'][number]['provider'] = 'other';
  if (host === 'github.com' || host.endsWith('.github.com')) provider = 'github';
  else if (host === 'gitlab.com' || host.endsWith('.gitlab.com')) provider = 'gitlab';
  else if (host === 'dev.azure.com' || host.endsWith('.visualstudio.com')) provider = 'azure_repos';
  else if (host === 'bitbucket.org' || host.endsWith('.bitbucket.org')) provider = 'bitbucket';

  return {
    id: 'primary',
    provider,
    label: 'Primary Repository',
    repoUrl: `${parsedUrl.protocol}//${parsedUrl.host}${parsedUrl.pathname}`,
    defaultBranch: 'main',
    accessTier: 'tier1_read',
  };
}

function inferRolePrivilege(rawRole: string): RolePrivilege {
  const lower = rawRole.toLowerCase();
  if (/(?:super[-_]?admin|sysadmin|admin|owner|root)/.test(lower)) return 'admin';
  if (/(?:manager|moderator|lead|host|staff|operator|editor|reviewer|supervisor)/.test(lower)) {
    return 'elevated';
  }
  if (/(?:anon|anonymous|unauthenticated|public)/.test(lower)) return 'anonymous';
  if (/(?:guest|external|viewer|partner|client|auditor|observer|readonly|read[-_]?only)/.test(lower)) {
    return 'external';
  }
  return 'standard';
}

function normalizeRoleId(rawRole: string): string {
  return rawRole
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function formatRoleDisplayName(rawRole: string): string {
  return rawRole
    .trim()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .split(' ')
    .map((w) => (w ? w[0]!.toUpperCase() + w.slice(1).toLowerCase() : ''))
    .join(' ')
    .slice(0, 100);
}

async function discoverRolesEntitiesAndAuthHints(
  canonicalRepoRoot: string,
  agentRulesMarkdown: string,
  defaultAuthMech: RoleAuthMechanism | undefined,
  surfaces: readonly ProductSurface[]
): Promise<{
  roles: ProductRole[];
  coreEntities: string[];
  detectedAuthMech?: RoleAuthMechanism;
}> {
  const tracker = new RepoScanBudgetTracker(canonicalRepoRoot, {
    requireCanonicalRoot: true,
    maxFilesPerGlob: 48,
    maxTotalFilesRead: 48,
    maxFileBytes: 256 * 1024,
  });
  const ignore = ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/build/**', '**/bin/**', '**/obj/**'];

  const roleMap = new Map<string, ProductRole>();
  const entitySet = new Set<string>();
  let detectedAuthMech: RoleAuthMechanism | undefined = defaultAuthMech;

  const addRole = (raw: string, authOverride?: RoleAuthMechanism): void => {
    const cleaned = raw.trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 64) return;
    if (/^(?:string|number|boolean|unknown|any|null|undefined|true|false|default|none|type|enum)$/i.test(cleaned)) {
      return;
    }
    if (findSecretViolationInString(cleaned)) return;
    const id = normalizeRoleId(cleaned);
    if (!id || roleMap.has(id) || roleMap.size >= 32) return;
    const privilege = inferRolePrivilege(cleaned);
    const effectiveAuth: RoleAuthMechanism | undefined =
      privilege === 'anonymous' ? 'none' : authOverride ?? detectedAuthMech;
    roleMap.set(id, {
      id,
      name: formatRoleDisplayName(cleaned),
      privilege,
      ...(effectiveAuth ? { authMechanism: effectiveAuth } : {}),
      allowedSurfaces: [...surfaces],
    });
  };

  const addEntity = (raw: string): void => {
    const cleaned = raw.trim().replace(/Controller$/i, '');
    if (!cleaned || cleaned.length < 2 || cleaned.length > 80) return;
    if (/^(?:Error|Response|Request|Health|Status|Base|Abstract|Index|Home|App|Test)$/i.test(cleaned)) {
      return;
    }
    if (findSecretViolationInString(cleaned) || entitySet.size >= 64) return;
    entitySet.add(cleaned);
  };

  // 1. Prisma schemas (`**/schema.prisma`) — `enum *Role*` & `model <Entity>`
  const prismaFiles = await tracker.boundedGlob(['**/schema.prisma', 'prisma/**/*.prisma'], { ignore });
  for (const file of prismaFiles.slice(0, 8)) {
    const content = await tracker.readBoundedTextFile(file);
    if (!content) continue;
    for (const enumMatch of content.matchAll(/\benum\s+([A-Za-z0-9_]*Role[A-Za-z0-9_]*)\s*\{([^}]+)\}/gi)) {
      const body = enumMatch[2] ?? '';
      for (const line of body.split(/\r?\n/)) {
        const token = line.replace(/\/\/.*$/, '').trim().split(/\s+/)[0];
        if (token && /^[A-Za-z][A-Za-z0-9_-]{1,40}$/.test(token)) {
          addRole(token);
        }
      }
    }
    for (const modelMatch of content.matchAll(/\bmodel\s+([A-Z][A-Za-z0-9_]{1,60})\s*\{/g)) {
      addEntity(modelMatch[1]!);
    }
  }

  // 2. TypeScript / Zod role unions (`src/**/*.{ts,tsx}`)
  const tsFiles = await tracker.boundedGlob(
    ['src/**/*.{ts,tsx}', 'packages/*/src/**/*.{ts,tsx}', 'apps/*/src/**/*.{ts,tsx}'],
    { ignore: [...ignore, '**/__tests__/**', '**/*.test.ts', '**/*.spec.ts'] }
  );
  for (const file of tsFiles.slice(0, 24)) {
    const content = await tracker.readBoundedTextFile(file);
    if (!content || !/role/i.test(content)) continue;
    // type UserRole = 'admin' | 'member' | 'viewer'
    for (const unionMatch of content.matchAll(
      /\b(?:type|export\s+type)\s+[A-Za-z0-9_]*Role[A-Za-z0-9_]*\s*=\s*([^;\r\n]+)/gi
    )) {
      const rhs = unionMatch[1] ?? '';
      for (const lit of rhs.matchAll(/['"]([A-Za-z][A-Za-z0-9 _-]{1,40})['"]/g)) {
        addRole(lit[1]!);
      }
    }
    // z.enum(['admin', 'member']) assigned to *Role*
    for (const zodMatch of content.matchAll(
      /\b[A-Za-z0-9_]*Role[A-Za-z0-9_]*\s*=\s*z\.enum\(\s*\[([^\]]+)\]/gi
    )) {
      const list = zodMatch[1] ?? '';
      for (const lit of list.matchAll(/['"]([A-Za-z][A-Za-z0-9 _-]{1,40})['"]/g)) {
        addRole(lit[1]!);
      }
    }
  }

  // 3. ASP.NET / C# controllers & `[Authorize(Roles = "...")]`
  const csFiles = await tracker.boundedGlob(['**/*.cs'], { ignore });
  for (const file of csFiles.slice(0, 24)) {
    const content = await tracker.readBoundedTextFile(file);
    if (!content) continue;
    for (const authAttr of content.matchAll(/\[\s*Authorize\s*\([^)]*Roles\s*=\s*"([^"]+)"[^)]*\)\s*\]/gi)) {
      for (const r of (authAttr[1] ?? '').split(',')) {
        addRole(r);
      }
    }
    if (/AddJwtBearer|JwtBearerDefaults/i.test(content) && !detectedAuthMech) {
      detectedAuthMech = 'jwt_bearer';
    } else if (/AddMicrosoftIdentityWebApi|AzureAdB2C/i.test(content)) {
      detectedAuthMech = 'b2c_oidc';
    }
    for (const ctrl of content.matchAll(/\bclass\s+([A-Z][A-Za-z0-9_]+)Controller\b/g)) {
      addEntity(ctrl[1]!);
    }
  }

  // 4. OpenAPI specs — `components.schemas` entities & `securitySchemes` auth hints
  const openApiFiles = await tracker.boundedGlob(
    ['**/openapi.{yaml,yml,json}', '**/swagger.{yaml,yml,json}'],
    { ignore }
  );
  for (const file of openApiFiles.slice(0, 4)) {
    const content = await tracker.readBoundedTextFile(file);
    if (!content) continue;
    if (/openIdConnect|oauth2/i.test(content) && !detectedAuthMech) {
      detectedAuthMech = 'oidc_sso';
    } else if (/scheme:\s*bearer|"scheme"\s*:\s*"bearer"/i.test(content) && !detectedAuthMech) {
      detectedAuthMech = 'jwt_bearer';
    } else if (/type:\s*apiKey|"type"\s*:\s*"apiKey"/i.test(content) && !detectedAuthMech) {
      detectedAuthMech = 'api_key';
    }
    if (file.endsWith('.json')) {
      try {
        const parsed = JSON.parse(content) as {
          components?: { schemas?: Record<string, unknown> };
        };
        for (const key of Object.keys(parsed.components?.schemas ?? {})) {
          addEntity(key);
        }
      } catch {
        // Ignore malformed OpenAPI JSON
      }
    } else {
      const schemasBlock = /schemas:\s*\n((?:[ \t]+[^\n]*\n?)*)/.exec(content);
      if (schemasBlock?.[1]) {
        for (const m of schemasBlock[1].matchAll(/^[ \t]{4,6}([A-Z][A-Za-z0-9_]{1,50}):\s*$/gm)) {
          addEntity(m[1]!);
        }
      }
    }
  }

  // 5. Root AGENTS.md / CLAUDE.md explicit `Roles:` line hints (sanitized text only)
  if (agentRulesMarkdown) {
    for (const m of agentRulesMarkdown.matchAll(/\bRoles?\s*:\s*([^\r\n]+)/gi)) {
      for (const token of (m[1] ?? '').split(/[,/|]+/)) {
        const cleaned = token.replace(/[`*_]/g, '').trim();
        if (/^[A-Za-z][A-Za-z0-9 _-]{1,30}$/.test(cleaned)) {
          addRole(cleaned);
        }
      }
    }
  }

  return {
    roles: [...roleMap.values()],
    coreEntities: [...entitySet].sort(),
    detectedAuthMech,
  };
}

/**
 * Deterministically infers a secret-free `QulibProductManifest` from a local
 * repository checkout with zero LLM calls and zero network egress.
 *
 * Reuses `scanRepo()`, `discoverApiSurfaceWithRepo()`, `FrameworkDetectionResult`,
 * `CypressStructure`, and `CiProbeResult`, and inspects `package.json`, `tsconfig.json`,
 * ESLint configs, CI workflows, and root `AGENTS.md` / `CLAUDE.md` / `CONTRIBUTING.md`.
 */
export async function inferProductManifestFromRepo(
  options: InferProductManifestOptions
): Promise<QulibProductManifest> {
  const canonicalRepoRoot = await resolveCanonicalRepoDir(options.repoPath);

  const stagingUrl = options.stagingUrl
    ? ManifestHttpUrlSchema.parse(options.stagingUrl)
    : undefined;
  const productionUrl = options.productionUrl
    ? ManifestHttpUrlSchema.parse(options.productionUrl)
    : undefined;

  // canonicalRepoRoot is canonical by construction: pin every scan to it.
  const repoAnalysis = await scanRepo(canonicalRepoRoot, { requireCanonicalRoot: true });
  const apiSurface = await discoverApiSurfaceWithRepo(canonicalRepoRoot, repoAnalysis, {
    enableTier3: false,
    budgets: { requireCanonicalRoot: true },
  });

  const pkgs = await collectWorkspacePackageJsons(canonicalRepoRoot);
  const rootPkg = pkgs[0] ?? null;
  const deps = collectAllDeps(pkgs);

  // Inspect TypeScript & ESLint configs (bounded, non-symlink)
  const tsconfigRaw = await readContainedFileOrNull(canonicalRepoRoot, 'tsconfig.json');
  let tsStrict = false;
  if (tsconfigRaw) {
    tsStrict = /"strict"\s*:\s*true/.test(tsconfigRaw);
  }

  const eslintCandidates = [
    'eslint.config.ts',
    'eslint.config.mjs',
    'eslint.config.js',
    'eslint.config.cjs',
    '.eslintrc.json',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.yml',
    '.eslintrc.yaml',
    '.eslintrc',
  ];
  let eslintConfigContent = '';
  for (const candidate of eslintCandidates) {
    const content = await readContainedFileOrNull(canonicalRepoRoot, candidate);
    if (content !== null) {
      eslintConfigContent = content;
      break;
    }
  }

  // Bounded check for Gherkin `.feature` files and Page Object Model files
  const tracker = new RepoScanBudgetTracker(canonicalRepoRoot, {
    requireCanonicalRoot: true,
    maxFilesPerGlob: 64,
    maxTotalFilesRead: 32,
  });
  const featureFiles = await tracker.boundedGlob(['**/*.feature'], {
    ignore: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/build/**'],
  });
  const pomFiles = await tracker.boundedGlob(
    [
      '**/page-objects/**/*.{ts,js}',
      '**/pageObjects/**/*.{ts,js}',
      '**/*Page.{ts,js}',
      '**/*.page.{ts,js}',
    ],
    {
      ignore: ['**/node_modules/**', '**/dist/**', '**/.next/**', '**/build/**'],
    }
  );

  // Frontend frameworks
  const feFrameworks = new Set<string>();
  const primaryFw = repoAnalysis.framework?.primary;
  if (primaryFw === 'nextjs-app-router' || primaryFw === 'nextjs-pages-router') {
    feFrameworks.add('nextjs');
  } else if (primaryFw && primaryFw !== 'express' && primaryFw !== 'unknown') {
    feFrameworks.add(primaryFw);
  }
  if (deps.has('next')) feFrameworks.add('nextjs');
  if (deps.has('react')) feFrameworks.add('react');
  if (deps.has('vue')) feFrameworks.add('vue');
  if (deps.has('svelte')) feFrameworks.add('svelte');
  if (deps.has('@angular/core')) feFrameworks.add('angular');
  if (deps.has('astro')) feFrameworks.add('astro');
  if (deps.has('expo')) feFrameworks.add('expo');
  if (deps.has('react-native')) feFrameworks.add('react-native');
  if (deps.has('electron')) feFrameworks.add('electron');

  // Backend frameworks
  const beFrameworks = new Set<string>();
  if (primaryFw === 'express' || deps.has('express')) beFrameworks.add('express');
  if (deps.has('fastify')) beFrameworks.add('fastify');
  if (deps.has('@nestjs/core')) beFrameworks.add('nestjs');
  if (deps.has('hono')) beFrameworks.add('hono');
  if (deps.has('koa')) beFrameworks.add('koa');
  if (deps.has('@trpc/server')) beFrameworks.add('trpc');
  if (deps.has('graphql') || deps.has('@apollo/server') || deps.has('graphql-yoga')) {
    beFrameworks.add('graphql');
  }
  if (
    deps.has('next') &&
    apiSurface.endpoints.some((e) => e.sourceFile.includes('/api/') || e.path.startsWith('/api'))
  ) {
    beFrameworks.add('nextjs-api');
  }

  const pyprojectRaw = await readContainedFileOrNull(canonicalRepoRoot, 'pyproject.toml');
  const reqTxtRaw = await readContainedFileOrNull(canonicalRepoRoot, 'requirements.txt');
  const pyDeps = `${pyprojectRaw ?? ''}\n${reqTxtRaw ?? ''}`.toLowerCase();
  if (/\bfastapi\b/.test(pyDeps)) beFrameworks.add('fastapi');
  if (/\bdjango\b/.test(pyDeps)) beFrameworks.add('django');
  if (/\bflask\b/.test(pyDeps)) beFrameworks.add('flask');

  // Product surfaces
  const surfaces = new Set<ProductSurface>();
  if (
    feFrameworks.size > 0 ||
    repoAnalysis.routes.length > 0 ||
    repoAnalysis.cypressStructure.detected ||
    deps.has('@playwright/test')
  ) {
    surfaces.add('web');
  }
  if (
    beFrameworks.size > 0 ||
    apiSurface.endpoints.length > 0 ||
    apiSurface.openApiSpecsFound > 0
  ) {
    surfaces.add('api');
  }
  if (deps.has('expo') || deps.has('react-native') || deps.has('@capacitor/core')) {
    surfaces.add('mobile');
  }
  if (deps.has('electron') || deps.has('@tauri-apps/api')) {
    surfaces.add('desktop');
  }
  if (surfaces.size === 0) {
    surfaces.add('web');
  }

  // Infra inference (strictly evidence-based)
  const cloudHosts = new Set<string>();
  if (
    (await regularFileExistsWithinRoot(canonicalRepoRoot, 'vercel.json')) ||
    hasDepPrefix(deps, '@vercel/')
  ) {
    cloudHosts.add('vercel');
  }
  if (
    (await regularFileExistsWithinRoot(canonicalRepoRoot, 'azure-pipelines.yml')) ||
    hasDepPrefix(deps, '@azure/')
  ) {
    cloudHosts.add('azure');
  }
  if (hasDepPrefix(deps, '@aws-sdk/') || deps.has('aws-cdk-lib')) {
    cloudHosts.add('aws');
  }
  if (hasDepPrefix(deps, '@google-cloud/')) {
    cloudHosts.add('gcp');
  }
  if (
    (await regularFileExistsWithinRoot(canonicalRepoRoot, 'wrangler.toml')) ||
    (await regularFileExistsWithinRoot(canonicalRepoRoot, 'wrangler.jsonc'))
  ) {
    cloudHosts.add('cloudflare');
  }
  if (await regularFileExistsWithinRoot(canonicalRepoRoot, 'Dockerfile')) {
    cloudHosts.add('docker');
  }

  let database: string | undefined;
  if (
    deps.has('@supabase/supabase-js') ||
    (await regularFileExistsWithinRoot(canonicalRepoRoot, join('supabase', 'config.toml')))
  ) {
    database = 'supabase-postgres';
  } else if (deps.has('@neondatabase/serverless') || deps.has('pg') || deps.has('postgres')) {
    database = 'postgresql';
  } else if (deps.has('mongoose') || deps.has('mongodb')) {
    database = 'mongodb';
  } else if (deps.has('mysql2') || deps.has('mysql')) {
    database = 'mysql';
  } else if (deps.has('better-sqlite3') || deps.has('sqlite3')) {
    database = 'sqlite';
  } else if (deps.has('@prisma/client') || deps.has('prisma')) {
    database = 'prisma';
  } else if (deps.has('drizzle-orm')) {
    database = 'drizzle';
  }

  let authProvider: string | undefined;
  let inferredEnvAuth: QulibProductManifest['environments'][number]['authStrategy'] | undefined;
  if (
    deps.has('@azure/msal-browser') ||
    deps.has('@azure/msal-react') ||
    deps.has('@azure/msal-node')
  ) {
    authProvider = 'azure-b2c';
    inferredEnvAuth = 'b2c_oidc';
  } else if (hasDepPrefix(deps, '@clerk/')) {
    authProvider = 'clerk';
    inferredEnvAuth = 'oidc_sso';
  } else if (hasDepPrefix(deps, '@auth0/')) {
    authProvider = 'auth0';
    inferredEnvAuth = 'oidc_sso';
  } else if (deps.has('@supabase/ssr') || deps.has('@supabase/auth-helpers-nextjs')) {
    authProvider = 'supabase-auth';
    inferredEnvAuth = 'storage_state';
  } else if (deps.has('next-auth') || deps.has('@auth/core')) {
    authProvider = 'next-auth';
    inferredEnvAuth = 'storage_state';
  } else if (deps.has('better-auth')) {
    authProvider = 'better-auth';
    inferredEnvAuth = 'storage_state';
  } else if (deps.has('@okta/okta-auth-js') || deps.has('@okta/okta-react')) {
    authProvider = 'okta';
    inferredEnvAuth = 'oidc_sso';
  }

  // Telemetry inference
  const telemetry: QulibProductManifest['tools']['telemetry'] = [];
  if (hasDepPrefix(deps, '@sentry/')) telemetry.push({ provider: 'sentry' });
  if (deps.has('applicationinsights') || deps.has('@microsoft/applicationinsights-web')) {
    telemetry.push({ provider: 'azure_app_insights' });
  }
  if (
    deps.has('@vercel/analytics') ||
    deps.has('@vercel/speed-insights') ||
    deps.has('@vercel/otel')
  ) {
    telemetry.push({ provider: 'vercel' });
  }
  if (deps.has('@supabase/supabase-js')) telemetry.push({ provider: 'supabase' });
  if (deps.has('dd-trace') || deps.has('@datadog/browser-rum')) {
    telemetry.push({ provider: 'datadog' });
  }

  // CI/CD workflow inference
  const cicd: QulibProductManifest['tools']['cicd'] = [];
  const ghWorkflows = await listRegularFilesInSubdir(
    canonicalRepoRoot,
    join('.github', 'workflows'),
    MAX_WORKFLOW_ENTRIES
  );
  for (const wf of ghWorkflows) {
    if (!wf.endsWith('.yml') && !wf.endsWith('.yaml')) continue;
    const tier = inferWorkflowTargetTier(wf);
    cicd.push({
      provider: 'github-actions',
      workflowOrBranch: `.github/workflows/${wf}`,
      ...(tier ? { targetTier: tier } : {}),
    });
  }
  if (await regularFileExistsWithinRoot(canonicalRepoRoot, 'azure-pipelines.yml')) {
    cicd.push({ provider: 'azure-pipelines', workflowOrBranch: 'azure-pipelines.yml' });
  }
  if (await regularFileExistsWithinRoot(canonicalRepoRoot, '.gitlab-ci.yml')) {
    cicd.push({ provider: 'gitlab-ci', workflowOrBranch: '.gitlab-ci.yml' });
  }
  if (await regularFileExistsWithinRoot(canonicalRepoRoot, 'bitbucket-pipelines.yml')) {
    cicd.push({ provider: 'bitbucket-pipelines', workflowOrBranch: 'bitbucket-pipelines.yml' });
  }
  if (await regularFileExistsWithinRoot(canonicalRepoRoot, join('.circleci', 'config.yml'))) {
    cicd.push({ provider: 'circleci', workflowOrBranch: '.circleci/config.yml' });
  }
  if (cicd.length === 0 && repoAnalysis.ciProbe?.status === 'detected') {
    cicd.push({
      provider: 'ci-detected',
      workflowOrBranch: repoAnalysis.ciProbe.evidence[0]?.slice(0, 200),
    });
  }

  // VCS inference from package.json repository field (credential-free only)
  const vcs: QulibProductManifest['tools']['vcs'] = [];
  const parsedVcs = parseSafeVcsFromRepositoryField(rootPkg?.repository);
  if (parsedVcs) {
    const isMonorepo = pkgs.length > 1;
    vcs.push({
      ...parsedVcs,
      scopeTag: isMonorepo ? 'monorepo' : surfaces.has('web') ? 'web' : 'api',
    });
  }

  // FE & Spec standards inference
  const hasCypress =
    deps.has('cypress') ||
    repoAnalysis.cypressStructure.detected ||
    (repoAnalysis.framework?.testFrameworks.includes('cypress-e2e') ?? false) ||
    /\bplugin:cypress\b|eslint-plugin-cypress/.test(eslintConfigContent);
  const hasCucumber =
    deps.has('@badeball/cypress-cucumber-preprocessor') ||
    deps.has('cypress-cucumber-preprocessor') ||
    deps.has('@cucumber/cucumber') ||
    featureFiles.length > 0;
  const hasPlaywright =
    deps.has('@playwright/test') ||
    deps.has('playwright') ||
    (repoAnalysis.framework?.testFrameworks.includes('playwright') ?? false) ||
    /\bplugin:playwright\b|eslint-plugin-playwright/.test(eslintConfigContent);

  let feRunner: QulibProductManifest['standards']['fe']['runner'] = 'playwright';
  if (hasCypress && hasCucumber) {
    feRunner = 'cypress-cucumber';
  } else if (hasCypress && !hasPlaywright) {
    feRunner = 'cypress-e2e';
  } else if (hasCypress && repoAnalysis.cypressStructure.existingE2eFiles.length > 0 && !deps.has('@playwright/test')) {
    feRunner = 'cypress-e2e';
  }

  let specFormat: QulibProductManifest['standards']['spec']['format'] = 'playwright_ts';
  if (feRunner === 'cypress-cucumber' || hasCucumber) {
    specFormat = 'gherkin_bdd';
  } else if (feRunner === 'cypress-e2e') {
    specFormat = 'cypress_mocha';
  }

  let fePattern: QulibProductManifest['standards']['fe']['pattern'] = 'page-object-model';
  if (pomFiles.length > 0) {
    fePattern = 'page-object-model';
  } else if (repoAnalysis.cypressStructure.hasCommandsFile && hasCypress) {
    fePattern = 'commands';
  }

  const specLayers: QulibProductManifest['standards']['spec']['layers'] = [];
  if (surfaces.has('web') || surfaces.has('mobile') || surfaces.has('desktop')) {
    specLayers.push('fe');
  }
  if (surfaces.has('api')) {
    specLayers.push('api');
  }
  if (specLayers.length === 0) {
    specLayers.push('fe');
  }

  // BE standards inference
  let beClientPattern: QulibProductManifest['standards']['be']['clientPattern'] =
    'typed-api-client';
  if (
    apiSurface.openApiSpecsFound > 0 ||
    deps.has('openapi-typescript') ||
    deps.has('openapi-fetch') ||
    deps.has('@apidevtools/swagger-parser')
  ) {
    beClientPattern = 'openapi-contract';
  } else if (
    deps.has('graphql') ||
    deps.has('@apollo/client') ||
    deps.has('urql') ||
    beFrameworks.has('graphql')
  ) {
    beClientPattern = 'graphql-typed';
  }

  let beAuthInjection: QulibProductManifest['standards']['be']['authInjection'] = 'none';
  if (inferredEnvAuth === 'b2c_oidc' || inferredEnvAuth === 'oidc_sso') {
    beAuthInjection = 'oidc-bearer-helper';
  } else if (inferredEnvAuth === 'storage_state' || inferredEnvAuth === 'form_login') {
    beAuthInjection = 'session-cookie';
  } else if (surfaces.has('api')) {
    beAuthInjection = 'session-cookie';
  }

  const hasSchemaValidator =
    deps.has('zod') ||
    deps.has('ajv') ||
    deps.has('valibot') ||
    deps.has('joi') ||
    deps.has('@sinclair/typebox') ||
    apiSurface.openApiSpecsFound > 0;

  // Agent rules distillation from root AGENTS.md / CLAUDE.md / CONTRIBUTING.md
  const agentRulesMarkdown = await distillAgentRulesMarkdown(canonicalRepoRoot);

  // Role, entity, and auth-layer discovery (Prisma, TS/Zod, ASP.NET C#, OpenAPI, AGENTS.md)
  const defaultRoleAuthMech: RoleAuthMechanism | undefined =
    inferredEnvAuth === 'b2c_oidc'
      ? 'b2c_oidc'
      : inferredEnvAuth === 'oidc_sso'
      ? 'oidc_sso'
      : inferredEnvAuth === 'storage_state'
      ? 'session_cookie'
      : inferredEnvAuth === 'form_login'
      ? 'form_login'
      : undefined;

  const discoveredDomain = await discoverRolesEntitiesAndAuthHints(
    canonicalRepoRoot,
    agentRulesMarkdown,
    defaultRoleAuthMech,
    [...surfaces]
  );

  if (discoveredDomain.roles.filter((r) => r.privilege !== 'anonymous').length >= 2 && !specLayers.includes('middleware')) {
    specLayers.push('middleware');
  }
  if (!authProvider && discoveredDomain.detectedAuthMech === 'b2c_oidc') {
    authProvider = 'azure-b2c';
  }
  if (beAuthInjection === 'none' && discoveredDomain.detectedAuthMech === 'jwt_bearer') {
    beAuthInjection = 'oidc-bearer-helper';
  } else if (beAuthInjection === 'none' && discoveredDomain.detectedAuthMech === 'api_key') {
    beAuthInjection = 'vault-api-key';
  }

  // Environments
  const environments: QulibProductManifest['environments'] = [];
  if (stagingUrl) {
    environments.push({
      id: 'staging',
      name: 'Staging',
      tier: 'staging',
      url: stagingUrl,
      access: 'protected',
      ...(inferredEnvAuth ? { authStrategy: inferredEnvAuth } : {}),
      personas: [],
    });
  }
  if (productionUrl) {
    environments.push({
      id: 'production',
      name: 'Production',
      tier: 'production',
      url: productionUrl,
      access: 'public',
      ...(inferredEnvAuth ? { authStrategy: inferredEnvAuth } : {}),
      personas: [],
    });
  }

  const productName = sanitizeProductName(
    options.productName?.trim() || rootPkg?.name?.trim() || basename(canonicalRepoRoot)
  );

  const manifest = createDefaultProductManifest({
    product: {
      name: productName,
      surfaces: [...surfaces],
      frameworks: {
        frontend: [...feFrameworks].sort(),
        backend: [...beFrameworks].sort(),
      },
      releaseCadence: cicd.some((c) => c.targetTier === 'production') ? 'continuous' : 'weekly',
      domainScope: {
        writingRegister: 'hybrid',
        coreEntities: discoveredDomain.coreEntities,
        criticalInvariants: [],
      },
    },
    environments,
    roles: discoveredDomain.roles,
    infra: {
      cloudHosts: [...cloudHosts].sort(),
      ...(database ? { database } : {}),
      ...(authProvider ? { authProvider } : {}),
      networkWaf: cloudHosts.has('cloudflare') ? ['cloudflare'] : [],
    },
    tools: {
      vcs,
      tracker: {
        publishPolicy: 'manual_one_click',
      },
      telemetry,
      cicd,
    },
    standards: {
      spec: {
        format: specFormat,
        layers: specLayers,
        enforceSingleLayerPerSpec: true,
        requiredTags: [],
      },
      fe: {
        runner: feRunner,
        pattern: fePattern,
        selectorPriority: ['data-testid', 'aria-role', 'semantic-id', 'text'],
        testIdCasing: 'kebab-case',
        forbidSelectorsInSpecs: true,
        asyncPolicy: 'poll-only-no-hard-waits',
      },
      be: {
        clientPattern: beClientPattern,
        authInjection: beAuthInjection,
        requireJsonSchemaValidation: hasSchemaValidator || tsStrict,
        defaultP95BudgetMs: 1000,
        fixtureStrategy: 'ephemeral-seed-teardown',
      },
      codeAndPr: {
        commitConvention: 'conventional-commits',
        allowedCommitTypes: [
          'feat',
          'fix',
          'chore',
          'refactor',
          'docs',
          'test',
          'perf',
          'ci',
          'build',
          'revert',
        ],
        fixBranchPattern: 'fix/*',
        targetBranch: 'main',
        agentRulesMarkdown,
      },
      tickets: {
        titleTemplate: '[{severity}] {area}: {summary}',
        severityMapping: {
          critical: 'P0',
          high: 'P1',
          medium: 'P2',
          low: 'P3',
        },
        defaultLabels: ['qa-verified'],
        includeCodeDiffInTicket: false,
      },
    },
  });

  return QulibProductManifestSchema.parse(manifest);
}
