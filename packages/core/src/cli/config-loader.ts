import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HarnessConfigSchema, type HarnessConfig } from '../schemas/config.schema.js';
import { readBoundedRegularFile } from '../security/bounded-read.js';
import { buildCliBrowserNetworkPolicy, type CliNetworkPolicyOptions } from '../security/network-policy.js';
import { DEFAULT_SCORING_WEIGHTS } from '../tools/scoring/gaps.js';

function hasSymlinkComponentWithin(absTarget: string, absRoot: string): boolean {
  const rel = relative(absRoot, absTarget);
  if (!rel || rel.startsWith('..') || rel.startsWith(sep)) {
    return false;
  }
  let cursor = absRoot;
  for (const segment of rel.split(sep)) {
    if (!segment || segment === '.') continue;
    cursor = resolve(cursor, segment);
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        return true;
      }
    } catch {
      // Remaining segments do not exist yet on disk
      break;
    }
  }
  return false;
}

function resolvePathForContainment(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    let cursor = dirname(abs);
    const tail: string[] = [relative(cursor, abs)];
    while (cursor !== dirname(cursor)) {
      try {
        return resolve(realpathSync(cursor), ...tail.reverse());
      } catch {
        const parent = dirname(cursor);
        tail.push(relative(parent, cursor));
        cursor = parent;
      }
    }
    return abs;
  }
}

const ROUTE_CHECK_ORIGIN = 'https://route-check.invalid';

/** True when a priority path stays on the target origin (`//host/x` and `/\\host/x` do not). */
function isSameOriginRoutePath(rawPath: string): boolean {
  try {
    const resolved = new URL(rawPath.startsWith('/') ? rawPath : `/${rawPath}`, ROUTE_CHECK_ORIGIN);
    return resolved.origin === ROUTE_CHECK_ORIGIN;
  } catch {
    return false;
  }
}

/**
 * Enforces a safe-subset policy on implicitly auto-discovered `cwd/qulib.config.json`
 * so an untrusted repository checkout cannot silently weaken security posture
 * (write outside cwd, inject auth/storage-state paths, disable readOnlyMode,
 * retain raw authenticated body/console, weaken SSRF policy, or redirect LLM base URL).
 * Operators who trust those fields can pass `--config qulib.config.json` explicitly.
 */
function assertSafeImplicitJsonConfig(config: HarnessConfig, cwd: string): void {
  const violations: string[] = [];
  if (config.auth !== undefined) {
    violations.push('auth');
  }
  if (config.readOnlyMode === false) {
    violations.push('readOnlyMode=false');
  }
  if (config.retainRawAuthenticatedBody === true) {
    violations.push('retainRawAuthenticatedBody=true');
  }
  if (config.retainRawAuthenticatedConsole === true) {
    violations.push('retainRawAuthenticatedConsole=true');
  }
  if (config.networkPolicy?.allowPrivateTargets === true) {
    violations.push('networkPolicy.allowPrivateTargets=true');
  }
  if (
    config.networkPolicy?.allowedTargetOrigins !== undefined &&
    config.networkPolicy.allowedTargetOrigins.length > 0
  ) {
    violations.push('networkPolicy.allowedTargetOrigins');
  }
  if (config.llmBaseUrl !== undefined) {
    violations.push('llmBaseUrl');
  }
  const offOriginPriorityPaths = (config.priorityPaths ?? []).filter((p) => !isSameOriginRoutePath(p));
  if (offOriginPriorityPaths.length > 0) {
    violations.push('priorityPaths (an entry resolves to a different origin than the target)');
  }
  if (config.outputDir !== undefined) {
    const absCwd = resolve(cwd);
    const absOut = resolve(absCwd, config.outputDir);
    const canonicalCwd = resolvePathForContainment(absCwd);
    const canonicalOut = resolvePathForContainment(absOut);
    const withinCwd =
      canonicalOut === canonicalCwd || canonicalOut.startsWith(canonicalCwd + sep);
    if (!withinCwd || hasSymlinkComponentWithin(absOut, absCwd)) {
      violations.push(`outputDir ("${config.outputDir}" resolves outside working directory or traverses a symlink)`);
    } else if (config.outputDir !== '' && canonicalOut === canonicalCwd) {
      // Reports and scan state have fixed names (report.md, report.json, ...): writing them into
      // the checkout root would silently replace the user's own files of the same name.
      violations.push(`outputDir ("${config.outputDir}" is the working directory itself; use a subdirectory)`);
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `Security violation: implicit qulib.config.json sets privileged field(s) [${violations.join(', ')}]. ` +
        `Implicit repository configs cannot weaken security posture or write outside the working directory; ` +
        `review the file and pass --config qulib.config.json explicitly if you trust it.`
    );
  }
}

/**
 * Gate policy (scoring weights, minimum coverage floor) decides whether a CI gate passes.
 * An implicitly discovered repository config is untrusted data, so it may only make that
 * policy STRICTER: any weight below the default, or a coverage floor below the default, is
 * reset to the trusted default with a warning. An explicit `--config` is not restricted.
 */
function restrictImplicitGatePolicy(config: HarnessConfig, warn: (msg: string) => void): HarnessConfig {
  const loosened: string[] = [];
  let scoringWeights = config.scoringWeights;
  if (scoringWeights) {
    const kept: NonNullable<HarnessConfig['scoringWeights']> = {};
    for (const severity of ['critical', 'high', 'medium', 'low'] as const) {
      const value = scoringWeights[severity];
      if (value === undefined) continue;
      if (value < DEFAULT_SCORING_WEIGHTS[severity]) {
        loosened.push(`scoringWeights.${severity}=${value}`);
      } else {
        kept[severity] = value;
      }
    }
    scoringWeights = Object.keys(kept).length > 0 ? kept : undefined;
  }
  let minPagesForConfidence = config.minPagesForConfidence;
  if (minPagesForConfidence < DEFAULT_HARNESS_CONFIG.minPagesForConfidence) {
    loosened.push(`minPagesForConfidence=${minPagesForConfidence}`);
    minPagesForConfidence = DEFAULT_HARNESS_CONFIG.minPagesForConfidence;
  }
  if (loosened.length === 0) return config;
  warn(
    `[qulib] Ignoring gate-loosening field(s) in implicit qulib.config.json [${loosened.join(', ')}]; ` +
      'using trusted defaults. Pass --config qulib.config.json explicitly to apply them.'
  );
  const { scoringWeights: _dropped, ...rest } = config;
  return {
    ...rest,
    minPagesForConfidence,
    ...(scoringWeights ? { scoringWeights } : {}),
  };
}

const MAX_CONFIG_JSON_BYTES = 256 * 1024;
const EXECUTABLE_IMPLICIT_CONFIG_CANDIDATES = ['qulib.config.ts', 'qulib.config.mts', 'qulib.config.js', 'qulib.config.mjs'] as const;

/**
 * Gives a CLI scan config the default private-target policy for `baseUrl` (see
 * `buildCliBrowserNetworkPolicy`) unless the config already states `allowPrivateTargets`.
 */
export function applyCliNetworkPolicyDefault(
  config: HarnessConfig,
  baseUrl: string,
  options: CliNetworkPolicyOptions = {}
): HarnessConfig {
  if (config.networkPolicy?.allowPrivateTargets !== undefined) return config;
  const cliDefault = buildCliBrowserNetworkPolicy(baseUrl, options);
  return {
    ...config,
    networkPolicy: { ...(config.networkPolicy ?? {}), allowPrivateTargets: cliDefault.allowPrivateTargets },
  };
}

/**
 * Built-in fallback used when no --config is passed AND no non-executable
 * qulib.config.json is present in the working directory.
 * Mirrors packages/core/qulib.config.ts so `npx @qulib/core analyze --url ...`
 * works out of the box without evaluating untrusted repository JavaScript/TypeScript.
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
        'Install tsx (npm i -D tsx) or point --config at a .json, .js, or .mjs config file.'
    );
  }
  return tsImport(href, import.meta.url);
}

async function loadJsonConfigFile(absPath: string, allowedRoots?: string[]): Promise<HarnessConfig> {
  const raw = await readBoundedRegularFile(absPath, {
    maxBytes: MAX_CONFIG_JSON_BYTES,
    allowedRoots,
    label: 'config JSON file',
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Invalid JSON in config file "${absPath}": ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return HarnessConfigSchema.parse(parsed);
}

/**
 * Loads a Qulib harness configuration with strict separation between repository
 * data files and executable module evaluation:
 *
 * - When `explicit` is `false` (no `--config` flag passed):
 *   NEVER imports or evaluates `.ts`/`.js`/`.mjs` files from `cwd` (prevents
 *   arbitrary code execution when running `qulib analyze` inside an untrusted checkout).
 *   Instead, checks only for non-executable `qulib.config.json` (parsed as pure JSON
 *   and schema-validated), or falls back to `DEFAULT_HARNESS_CONFIG`.
 * - When `explicit` is `true` (`--config <file>` explicitly supplied by the operator):
 *   `.json` files are parsed as pure data; `.ts`/`.js`/`.mjs` modules are imported
 *   because the operator explicitly opted into executing that module.
 */
export async function loadConfigFile(
  relativePath: string | undefined,
  explicit: boolean,
  cwd: string = process.cwd(),
  warn: (msg: string) => void = (msg) => console.error(msg)
): Promise<HarnessConfig> {
  if (!explicit) {
    const jsonPath = resolve(cwd, 'qulib.config.json');
    if (existsSync(jsonPath)) {
      const config = await loadJsonConfigFile(jsonPath, [cwd]);
      assertSafeImplicitJsonConfig(config, cwd);
      return restrictImplicitGatePolicy(config, warn);
    }
    const ignoredExec = EXECUTABLE_IMPLICIT_CONFIG_CANDIDATES.find((candidate) =>
      existsSync(resolve(cwd, candidate))
    );
    if (ignoredExec) {
      warn(
        `[qulib] Security notice: ignoring implicit executable config "${ignoredExec}" in the working directory ` +
          `to prevent untrusted code execution; using built-in default config. ` +
          `Pass --config ${ignoredExec} explicitly to authorize module execution, or use non-executable qulib.config.json.`
      );
      return DEFAULT_HARNESS_CONFIG;
    }
    warn(
      '[qulib] No qulib.config.json found in the working directory; using built-in default config. ' +
        'Pass --config <file> to supply your own.'
    );
    return DEFAULT_HARNESS_CONFIG;
  }

  if (!relativePath || !relativePath.trim()) {
    throw new Error('Explicit --config flag requires a non-empty file path.');
  }

  const configPath = resolve(cwd, relativePath);
  if (configPath.toLowerCase().endsWith('.json')) {
    return loadJsonConfigFile(configPath);
  }

  const href = pathToFileURL(configPath).href;
  let configModule: { default?: unknown };
  try {
    configModule = await import(href);
  } catch (err) {
    if (
      !/\.[cm]?ts$/i.test(configPath) ||
      (err as NodeJS.ErrnoException).code !== 'ERR_UNKNOWN_FILE_EXTENSION'
    ) {
      throw err;
    }
    configModule = await importTsConfigViaTsx(configPath, href);
  }
  return HarnessConfigSchema.parse(configModule.default);
}
