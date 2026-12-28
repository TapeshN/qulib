/**
 * `qulib confidence` — compute a fused Release Confidence verdict from qulib's own collectors.
 *
 * P3 — qulib Confidence Layer v1.
 *
 * Composes analyze_app (when --url is given) + computeAutomationMaturity + computeApiCoverage
 * (when --repo is given) through buildConfidenceInputFromQulib → computeReleaseConfidence.
 *
 * The --json flag emits the full ReleaseConfidence object as JSON to stdout (for CI gates and
 * orchestrators). Without --json, a human-readable report is printed.
 *
 * Mirrors the idiom established by score-automation-run.ts: one file owns the command end-to-end
 * and is registered from cli/index.ts via registerConfidenceCommand(program).
 */
import { resolve } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import type { Command } from 'commander';
import { analyzeApp } from '../analyze.js';
import { scanRepo } from '../tools/repo/scan.js';
import { computeAutomationMaturity } from '../tools/scoring/automation-maturity.js';
import { discoverApiSurfaceWithRepo } from '../tools/repo/api-surface.js';
import { computeBlastRadius } from '../tools/repo/blast-radius.js';
import { computeApiCoverage } from '../tools/scoring/api-coverage.js';
import { buildConfidenceInputFromQulib } from '../tools/scoring/confidence-from-qulib.js';
import { computeReleaseConfidence } from '../tools/scoring/confidence.js';
import type { BlastRadiusResult } from '../schemas/blast-radius.schema.js';
import type { ReleaseConfidence } from '../schemas/confidence.schema.js';
import type { HarnessConfig } from '../schemas/config.schema.js';
import { assertCredentialFreeCliUrl } from '../security/url-safety.js';
import { applyCliNetworkPolicyDefault } from './config-loader.js';

export interface ConfidenceOptions {
  url?: string;
  repo?: string;
  diff?: string;
  json?: boolean;
  noEgress?: boolean;
  readOnly?: boolean;
  authStorageState?: string;
  allowedOrigins?: string[];
}

/** Verdict severity, best (0) → worst (3). Used by the CI gate. */
const VERDICT_RANK: Record<string, number> = { ship: 0, caution: 1, hold: 2, block: 3 };

export interface ConfidenceGateResult {
  /** Whether any gate (--fail-on / --min-score) was requested. */
  requested: boolean;
  /** True when the release passes the requested gate (or none was requested). */
  passed: boolean;
  /** Human-readable explanation of the gate outcome. */
  reason: string;
}

/**
 * Validate CI gate thresholds. Fail closed: an unknown `--fail-on` (including prototype
 * keys like `constructor`) or a non-finite / negative `--min-score` is an input error, never
 * a silently disabled gate. Throws with a message naming the flag.
 */
export function validateConfidenceGateOptions(failOn?: string, minScore?: number): void {
  if (failOn !== undefined) {
    const failOnNorm = failOn.trim().toLowerCase();
    if (!failOnNorm || !Object.hasOwn(VERDICT_RANK, failOnNorm)) {
      throw new Error(`--fail-on must be one of: ship, caution, hold, block (got "${failOn}")`);
    }
  }
  if (minScore !== undefined) {
    if (typeof minScore !== 'number' || !Number.isFinite(minScore) || minScore < 0) {
      throw new Error(`--min-score must be a finite number from 0 to 100 (got "${String(minScore)}")`);
    }
  }
}

/** Strict numeric parser for `--min-score` (no `parseInt` prefix tolerance; bad input → NaN). */
function parseMinScore(value: string): number {
  const trimmed = value.trim();
  return trimmed === '' ? Number.NaN : Number(trimmed);
}

/**
 * Evaluate a CI gate against a release-confidence result. Pure + side-effect-free
 * so it is unit-testable; the CLI action turns a failed gate into a non-zero exit.
 *
 * - `failOn`: fail when the verdict is at or worse than this threshold
 *   (e.g. `--fail-on hold` fails on `hold` or `block`).
 * - `minScore`: fail when the confidence score is below this (a `null` score —
 *   nothing evaluable — always fails a min-score gate).
 */
export function evaluateConfidenceGate(
  rc: ReleaseConfidence,
  failOn?: string,
  minScore?: number
): ConfidenceGateResult {
  validateConfidenceGateOptions(failOn, minScore);
  const failOnNorm = failOn?.trim().toLowerCase();
  const hasFailOn = Boolean(failOnNorm);
  const hasMinScore = typeof minScore === 'number';

  if (!hasFailOn && !hasMinScore) {
    return { requested: false, passed: true, reason: 'no gate requested' };
  }

  const reasons: string[] = [];
  let passed = true;

  if (hasFailOn) {
    const verdictRank = Object.hasOwn(VERDICT_RANK, rc.verdict) ? VERDICT_RANK[rc.verdict]! : 99;
    if (verdictRank >= VERDICT_RANK[failOnNorm!]) {
      passed = false;
      reasons.push(`verdict '${rc.verdict}' is at or worse than --fail-on '${failOnNorm}'`);
    }
  }

  if (hasMinScore) {
    const score = rc.confidenceScore;
    if (score === null || score < minScore!) {
      passed = false;
      reasons.push(
        `confidence score ${score === null ? 'null (nothing evaluable)' : score} is below --min-score ${minScore}`
      );
    }
  }

  const scoreSuffix = rc.confidenceScore !== null ? `, score ${rc.confidenceScore}` : '';
  return {
    requested: true,
    passed,
    reason: passed ? `verdict '${rc.verdict}'${scoreSuffix} meets the gate` : reasons.join('; '),
  };
}

/**
 * Resolve and validate an optional --repo path. Returns null if none was provided.
 */
function maybeResolveRepoPath(repoOption: string | undefined, cwd: string = process.cwd()): string | null {
  if (!repoOption || !repoOption.trim()) return null;
  const abs = resolve(cwd, repoOption.trim());
  if (!existsSync(abs)) {
    throw new Error(`--repo path does not exist: ${abs}`);
  }
  if (!statSync(abs).isDirectory()) {
    throw new Error(`--repo path is not a directory: ${abs}`);
  }
  return abs;
}

/** Render the human-friendly report for a ReleaseConfidence result. */
export function formatConfidenceReport(rc: ReleaseConfidence, subjectRef: string): string {
  const lines: string[] = [];
  const scoreStr = rc.confidenceScore !== null ? `${rc.confidenceScore}/100` : 'null (nothing evaluable)';
  lines.push(`[qulib] Release confidence for ${subjectRef}`);
  lines.push(`  verdict: ${rc.verdict}  —  ${rc.label} (score ${scoreStr}, level ${rc.level}/5)`);

  if (rc.blockers.length > 0) {
    lines.push('  blockers:');
    for (const b of rc.blockers) lines.push(`    • ${b}`);
  }

  if (rc.honestyNotes.length > 0) {
    lines.push('  honesty notes:');
    for (const n of rc.honestyNotes) lines.push(`    • ${n}`);
  }

  lines.push('  contributions:');
  for (const c of rc.contributions) {
    const scoreLabel = c.score !== null ? `${c.score}/100` : 'n/a';
    const ewLabel = c.effectiveWeight > 0
      ? `ew=${(c.effectiveWeight * 100).toFixed(1)}%`
      : 'excluded';
    const blockingTag = c.blocking ? ' [BLOCKER]' : '';
    lines.push(
      `    - ${c.source} [${c.applicability}]${blockingTag}: ${scoreLabel}  ${ewLabel}`
    );
  }

  if (rc.topRisks.length > 0) {
    lines.push('  top risks:');
    for (const r of rc.topRisks) lines.push(`    • ${r}`);
  }

  if (rc.recommendedNextChecks.length > 0) {
    lines.push('  recommended next checks:');
    for (const r of rc.recommendedNextChecks) lines.push(`    • ${r}`);
  }

  return lines.join('\n');
}

/**
 * Core of the command, factored out of the action handler so node:test can drive it
 * without spawning a subprocess.
 */
export async function runConfidence(
  options: ConfidenceOptions,
  out: (line: string) => void = (line) => console.log(line)
): Promise<ReleaseConfidence> {
  if (!options.url && !options.repo) {
    throw new Error('qulib confidence requires at least one of --url or --repo.');
  }
  if (options.url) {
    assertCredentialFreeCliUrl(options.url, '--url');
  }

  const repoPath = maybeResolveRepoPath(options.repo);
  const subjectRef = options.url ?? repoPath ?? 'unknown';
  const subjectKind = options.url && repoPath ? 'release' : options.url ? 'app' : 'repo';
  const subject = { kind: subjectKind as 'release' | 'app' | 'repo', ref: subjectRef, tenantId: 'default' };

  let analyzeResult: Awaited<ReturnType<typeof analyzeApp>> | undefined;
  let maturityResult: Awaited<ReturnType<typeof computeAutomationMaturity>> | undefined;
  let apiCoverageResult: Awaited<ReturnType<typeof computeApiCoverage>> | undefined;
  let blastRadiusResult: BlastRadiusResult | undefined;

  if (repoPath) {
    if (!options.json) {
      out(`[qulib] Scoring automation maturity + API coverage for ${repoPath}…`);
    }
    const repo = await scanRepo(repoPath);
    maturityResult = computeAutomationMaturity(repo);
    const apiSurface = await discoverApiSurfaceWithRepo(repoPath, repo, { enableTier3: false });
    apiCoverageResult = computeApiCoverage(repo, apiSurface);
    if (options.diff) {
      blastRadiusResult = await computeBlastRadius(repoPath, {
        diffRef: options.diff,
        repoAnalysis: repo,
        apiSurface,
      });
    }
  }

  if (options.url) {
    if (!options.json) {
      out(`[qulib] Analyzing ${options.url} (analyze_app)…`);
    }
    const harnessConfig: HarnessConfig = {
      maxPagesToScan: 10,
      maxDepth: 3,
      minPagesForConfidence: 3,
      timeoutMs: 30000,
      retryCount: 0,
      llmTokenBudget: 4096,
      testGenerationLimit: 5,
      enableLlmScenarios: false,
      readOnlyMode: options.readOnly !== false,
      requireHumanReview: false,
      failOnConsoleError: false,
      explorer: 'playwright',
      defaultAdapter: 'playwright',
      adapters: ['playwright'],
      ...(options.noEgress ? { noEgress: true } : {}),
      ...(blastRadiusResult && blastRadiusResult.affectedRoutes.length > 0
        ? { priorityPaths: blastRadiusResult.affectedRoutes }
        : {}),
      ...(options.authStorageState
        ? {
            auth: {
              type: 'storage-state' as const,
              path: options.authStorageState,
              ...(options.allowedOrigins && options.allowedOrigins.length > 0
                ? { allowedOrigins: options.allowedOrigins }
                : {}),
            },
          }
        : {}),
    };
    analyzeResult = await analyzeApp({
      url: options.url,
      writeArtifacts: false,
      config: applyCliNetworkPolicyDefault(harnessConfig, options.url),
    });
  }

  const confidenceInput = buildConfidenceInputFromQulib({
    analyze: analyzeResult,
    maturity: maturityResult,
    apiCoverage: apiCoverageResult,
    blastRadius: blastRadiusResult,
    subject,
  });

  const rc = computeReleaseConfidence(confidenceInput);

  if (options.json) {
    out(JSON.stringify(rc, null, 2));
  } else {
    out(formatConfidenceReport(rc, subjectRef));
  }

  return rc;
}

export function registerConfidenceCommand(program: Command): void {
  // Canonical flagship command. Alias: release-confidence (for integrations that prefer the
  // full concept name over the short form). Both names are kept through 1.0.
  program
    .command('confidence')
    .alias('release-confidence')
    .description(
      'Compute a fused Release Confidence verdict from qulib evidence collectors. ' +
      'Pass --url to include live-app quality + a11y + coverage evidence. ' +
      'Pass --repo to include test-automation maturity + API coverage. ' +
      'Both may be combined. ' +
      '(Alias: release-confidence)'
    )
    .option('--url <url>', 'URL of the deployed app to analyze')
    .option('--repo <path>', 'Path to the local repository to score')
    .option('--diff <gitRef>', 'Git ref to map PR blast-radius routes & APIs (requires --repo)')
    .option('--auth-storage-state <path>', 'Path to Playwright storage-state JSON for authenticated scans')
    .option(
      '--allowed-origins <origins>',
      'Comma-separated additional approved HTTP(S) origins permitted inside --auth-storage-state'
    )
    .option('--no-read-only', 'Allow non-GET/HEAD/OPTIONS requests during exploration (for trusted GraphQL/POST-hydrated SPAs)')
    .option('--no-egress', 'Enforce local-only execution (blocks cloud LLM calls and external telemetry)')
    .option('--json', 'Emit the full ReleaseConfidence object as JSON to stdout', false)
    .option(
      '--fail-on <verdict>',
      'CI gate: exit non-zero when the verdict is at or worse than this (caution | hold | block)'
    )
    .option(
      '--min-score <n>',
      'CI gate: exit non-zero when the confidence score is below this (0–100)',
      parseMinScore
    )
    .action(
      async (options: {
        url?: string;
        repo?: string;
        diff?: string;
        authStorageState?: string;
        allowedOrigins?: string;
        readOnly?: boolean;
        egress?: boolean;
        noEgress?: boolean;
        json?: boolean;
        failOn?: string;
        minScore?: number;
      }) => {
        // Validate gate thresholds before any scan so bad input fails fast and never passes.
        try {
          validateConfidenceGateOptions(options.failOn, options.minScore);
        } catch (err) {
          console.error(`[qulib] ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
          return;
        }
        const noEgressFlag = options.egress === false || options.noEgress === true;
        const allowedOrigins = typeof options.allowedOrigins === 'string'
          ? options.allowedOrigins.split(',').map((s) => s.trim()).filter(Boolean)
          : undefined;
        const rc = await runConfidence({
          url: options.url,
          repo: options.repo,
          diff: options.diff,
          authStorageState: options.authStorageState,
          allowedOrigins,
          readOnly: options.readOnly,
          noEgress: noEgressFlag,
          json: Boolean(options.json),
        });

        const gate = evaluateConfidenceGate(rc, options.failOn, options.minScore);
        if (gate.requested) {
          const line = `[qulib] GATE: ${gate.passed ? 'PASS' : 'FAIL'} — ${gate.reason}`;
          // Keep stdout pure JSON in --json mode; the gate line goes to stderr there.
          if (options.json) console.error(line);
          else console.log(line);
          if (!gate.passed) process.exitCode = 1;
        }
      }
    );
}
