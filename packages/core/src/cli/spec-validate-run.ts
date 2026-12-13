/**
 * `qulib validate` — spec-grounded validation.
 *
 * Grades whether a deployed app's OBSERVED behavior conforms to a SUPPLIED spec
 * (PRD / requirements document). Not "does it crash" — "does it match intent."
 *
 * Usage:
 *   qulib validate --spec <spec.md> --url <url> [--enable-llm-judge] [--fail-on-violation] [--json]
 *   qulib validate --spec <spec.md> --report <analyze-report.json> [--enable-llm-judge] [--fail-on-violation] [--json]
 *
 * --spec <file>          Required. A text or markdown file; each non-empty, non-heading
 *                        line becomes a requirement (strips leading "- ", "* ", "N. ").
 * --url <url>            Run analyzeApp against this URL and use its output as the
 *                        observed summary.
 * --report <file>        Read a qulib analyze report.json (validated as GapAnalysis) and
 *                        use a trimmed subset, including coverage fields, as the observed
 *                        summary. Mutually exclusive with --url.
 * --json                 Emit the full SpecConformanceResult as JSON on stdout.
 * --enable-llm-judge     Enable the LLM judge (requires ANTHROPIC_API_KEY). Without
 *                        this flag, all requirements return 'unknown'.
 * --fail-on-violation    Exit code 1 when verdict is 'violates' or 'partial'.
 *                        'insufficient-evidence' does NOT trigger this gate.
 */

import { resolve } from 'node:path';
import type { Command } from 'commander';
import { readBoundedRegularFile } from '../security/bounded-read.js';
import { assertCredentialFreeCliUrl } from '../security/url-safety.js';
import { applyCliNetworkPolicyDefault } from './config-loader.js';
import { validateSpecConformance } from '../tools/scoring/spec-conformance.js';
import { GapAnalysisSchema } from '../schemas/gap-analysis.schema.js';
import { anthropicKeyPresent, noteLlmFallback } from './llm-fallback-note.js';
import type {
  SpecRequirement,
  SpecConformanceResult,
} from '../schemas/spec-conformance.schema.js';

const MAX_SPEC_FILE_BYTES = 512 * 1024; // 512 KB
const MAX_REPORT_FILE_BYTES = 4 * 1024 * 1024; // 4 MB — generous for any real analyze report
const MAX_REQUIREMENTS = 100;

/**
 * Parse a spec file (text or markdown) into a list of requirements.
 *
 * Fail closed: a spec with more than MAX_REQUIREMENTS requirements is rejected. Silently
 * keeping only the first 100 would let the gate pass without checking the tail.
 */
export function parseSpecFileContent(content: string): SpecRequirement[] {
  const lines = content
    .split(/\n/)
    .map((l) => {
      // Strip markdown headings (lines that start with one or more #)
      if (/^#{1,6}\s/.test(l.trim())) return '';
      // Strip leading list markers: "- ", "* ", "1. ", "12. ", etc.
      return l.replace(/^[\s]*[-*]\s+/, '').replace(/^[\s]*\d+[.)]\s+/, '').trim();
    })
    .filter((l) => l.length > 0);

  if (lines.length > MAX_REQUIREMENTS) {
    throw new Error(
      `--spec file has ${lines.length} requirements; at most ${MAX_REQUIREMENTS} are supported per run. ` +
        'Split the spec into smaller files so every requirement is checked.'
    );
  }

  const requirements: SpecRequirement[] = [];
  for (let i = 0; i < lines.length; i++) {
    requirements.push({ id: `req-${i + 1}`, text: lines[i] });
  }
  return requirements;
}

/** Read and validate that the spec path is a regular bounded file. */
async function readValidatedSpecFile(specPath: string): Promise<string> {
  const abs = resolve(specPath.trim());
  return readBoundedRegularFile(abs, {
    maxBytes: MAX_SPEC_FILE_BYTES,
    label: '--spec file',
  });
}

/**
 * Build a concise observed summary from the text of a qulib analyze `report.json`
 * (a serialized GapAnalysis, as written by the JSON reporter).
 *
 * Fail closed: the report must validate against GapAnalysisSchema, and the projection keeps
 * the real coverage fields (`coveragePagesScanned`, `coverageWarning`) so the judge's
 * deterministic blocked/zero-page check sees them. A zero-page report gets `status: blocked`.
 */
export function summarizeAnalyzeReport(raw: string, label = '--report file'): string {
  let report: unknown;
  try {
    report = JSON.parse(raw);
  } catch {
    throw new Error(`${label} is not valid JSON.`);
  }
  const parsed = GapAnalysisSchema.safeParse(report);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    throw new Error(`${label} is not a qulib analyze report.json (GapAnalysis): ${issues}`);
  }
  const g = parsed.data;
  const trimmed: Record<string, unknown> = {
    ...(g.coveragePagesScanned === 0 ? { status: 'blocked' } : {}),
    mode: g.mode,
    releaseConfidence: g.releaseConfidence,
    coveragePagesScanned: g.coveragePagesScanned,
    coverageBudgetExceeded: g.coverageBudgetExceeded,
    ...(g.coverageWarning ? { coverageWarning: g.coverageWarning } : {}),
    // Include up to 20 gaps for conciseness.
    gaps: g.gaps.slice(0, 20),
  };
  return JSON.stringify(trimmed);
}

/** Read a qulib analyze report.json and build a concise observed summary from it. */
async function summarizeReportFile(reportPath: string): Promise<string> {
  const abs = resolve(reportPath.trim());
  const raw = await readBoundedRegularFile(abs, {
    maxBytes: MAX_REPORT_FILE_BYTES,
    label: '--report file',
  });
  return summarizeAnalyzeReport(raw, `--report file ${abs}`);
}

/** Build an observed summary by running analyzeApp against a URL. */
async function summarizeUrl(url: string): Promise<string> {
  const { analyzeApp } = await import('../analyze.js');
  const { HarnessConfigSchema } = await import('../schemas/config.schema.js');

  const harnessConfig = HarnessConfigSchema.parse({
    maxPagesToScan: 10,
    maxDepth: 3,
    minPagesForConfidence: 3,
    timeoutMs: 30000,
    retryCount: 0,
    llmTokenBudget: 4096,
    testGenerationLimit: 5,
    enableLlmScenarios: false,
    readOnlyMode: true,
    requireHumanReview: false,
    failOnConsoleError: false,
    explorer: 'playwright',
    defaultAdapter: 'playwright',
    adapters: ['playwright'],
  });

  const result = await analyzeApp({
    url,
    writeArtifacts: false,
    config: applyCliNetworkPolicyDefault(harnessConfig, url),
  });

  const trimmed: Record<string, unknown> = {
    status: result.status,
    coverageScore: result.coverageScore,
    releaseConfidence: result.releaseConfidence,
    coveragePagesScanned: result.gapAnalysis.coveragePagesScanned,
    ...(result.gapAnalysis.coverageWarning ? { coverageWarning: result.gapAnalysis.coverageWarning } : {}),
    gaps: (result.gaps ?? []).slice(0, 20),
  };

  return JSON.stringify(trimmed);
}

export interface SpecGateDecision {
  status: 'PASS' | 'FAIL' | 'UNKNOWN' | 'ADVISORY-SKIP';
  line: string;
  exitCode: 0 | 1 | 2;
}

/**
 * Decide the `--fail-on-violation` gate. Fail closed: PASS requires verdict 'conforms' AND
 * every requirement graded 'yes' with nothing unmet — the gate re-checks the invariant
 * instead of trusting the aggregate label alone.
 */
export function decideSpecGate(
  result: SpecConformanceResult,
  allowInsufficientEvidence: boolean
): SpecGateDecision {
  if (result.verdict === 'violates' || result.verdict === 'partial') {
    const reason = `verdict '${result.verdict}' — ${result.unmet.length} unmet requirement(s): ${result.unmet.join(', ')}`;
    return { status: 'FAIL', line: `GATE: FAIL — ${reason}`, exitCode: 1 };
  }
  const allYes =
    result.requirements.length > 0 && result.requirements.every((r) => r.conforms === 'yes');
  if (result.verdict === 'conforms' && allYes && result.unmet.length === 0) {
    return { status: 'PASS', line: `GATE: PASS — verdict '${result.verdict}'`, exitCode: 0 };
  }
  if (result.verdict === 'conforms') {
    // Label says conforms but the per-requirement invariant does not hold.
    const reason = `verdict 'conforms' but ${result.unmet.length} requirement(s) are unverified or unmet: ${result.unmet.join(', ')}`;
    return { status: 'FAIL', line: `GATE: FAIL — ${reason}`, exitCode: 1 };
  }
  if (allowInsufficientEvidence) {
    return {
      status: 'ADVISORY-SKIP',
      line: `GATE: ADVISORY-SKIP — verdict 'insufficient-evidence' (explicitly allowed via --allow-insufficient-evidence)`,
      exitCode: 0,
    };
  }
  return {
    status: 'UNKNOWN',
    line: `GATE: UNKNOWN — verdict 'insufficient-evidence' (cannot pass gate without corroborated conformance evidence)`,
    exitCode: 2,
  };
}

/** Render a human-readable report from a SpecConformanceResult. */
function formatValidateReport(result: SpecConformanceResult, specRef: string): string {
  const lines: string[] = [];
  lines.push(`[qulib validate] Spec conformance for: ${specRef}`);
  lines.push(`  verdict: ${result.verdict}  —  conformance rate: ${(result.conformanceRate * 100).toFixed(1)}%`);
  lines.push('');
  lines.push('  Requirements:');
  for (const req of result.requirements) {
    const icon = req.conforms === 'yes' ? 'PASS' : req.conforms === 'no' ? 'FAIL' : 'SKIP';
    const conf = `(confidence: ${(req.confidence * 100).toFixed(0)}%, path: ${req.scoringPath})`;
    lines.push(`    [${icon}] ${req.id}: ${req.text.slice(0, 120)}`);
    lines.push(`         ${req.rationale} ${conf}`);
  }
  if (result.unmet.length > 0) {
    lines.push('');
    lines.push(`  Unmet: ${result.unmet.join(', ')}`);
  }
  return lines.join('\n');
}

export function registerSpecValidateCommand(program: Command): void {
  program
    .command('validate')
    .description(
      'Grade whether a deployed app\'s observed behavior conforms to a supplied spec (PRD / requirements). ' +
      'Pass --spec to supply requirements and --url or --report for observed behavior. ' +
      'Without --enable-llm-judge or ANTHROPIC_API_KEY, all requirements return unknown (insufficient-evidence). ' +
      'Use --fail-on-violation to gate CI on violating or partial verdicts.'
    )
    .requiredOption('--spec <file>', 'Path to a text or markdown requirements file')
    .option('--url <url>', 'URL of the deployed app to analyze (runs analyzeApp internally)')
    .option('--report <file>', 'Path to an existing qulib analyze report.json to use as observed summary')
    .option('--json', 'Emit the full SpecConformanceResult as JSON to stdout', false)
    .option('--enable-llm-judge', 'Enable the LLM judge (requires ANTHROPIC_API_KEY or --llm-provider ollama)', false)
    .option('--no-egress', 'Enforce local-only execution (blocks cloud LLM calls; pair with --llm-provider ollama)')
    .option('--llm-provider <provider>', 'LLM provider for judge grading (anthropic | ollama)')
    .option('--llm-model <model>', 'Override LLM judge model identifier (e.g. qwen3.5:9b)')
    .option('--llm-base-url <url>', 'Loopback base URL for local Ollama judge (default http://127.0.0.1:11434)')
    .option(
      '--fail-on-violation',
      'Fail-closed CI gate: exit 0 ONLY when verdict is "conforms", exit 1 on "violates"/"partial", and exit 2 on "insufficient-evidence" (unless --allow-insufficient-evidence is set).',
      false
    )
    .option(
      '--allow-insufficient-evidence',
      'Explicit advisory opt-in: allow "insufficient-evidence" to exit 0 (GATE: ADVISORY-SKIP) under --fail-on-violation.',
      false
    )
    .action(
      async (options: {
        spec: string;
        url?: string;
        report?: string;
        json: boolean;
        enableLlmJudge: boolean;
        egress?: boolean;
        noEgress?: boolean;
        llmProvider?: string;
        llmModel?: string;
        llmBaseUrl?: string;
        failOnViolation: boolean;
        allowInsufficientEvidence: boolean;
      }) => {
        if (!options.url && !options.report) {
          throw new Error('qulib validate requires --report or --url to provide the observed app summary.');
        }
        if (options.url && options.report) {
          throw new Error('qulib validate requires exactly one of --url or --report, not both.');
        }
        if (options.url) {
          assertCredentialFreeCliUrl(options.url, '--url');
        }
        if (options.llmProvider && options.llmProvider !== 'anthropic' && options.llmProvider !== 'ollama') {
          throw new Error(`--llm-provider must be 'anthropic' or 'ollama' (got "${options.llmProvider}")`);
        }
        const noEgressFlag = options.egress === false || options.noEgress === true;

        // Validate + read spec file.
        const specContent = await readValidatedSpecFile(options.spec);
        const requirements = parseSpecFileContent(specContent);

        if (requirements.length === 0) {
          throw new Error('--spec file produced zero requirements; check that it contains non-heading, non-empty lines.');
        }

        // Build the observed summary.
        let observedSummary: string;
        if (options.report) {
          observedSummary = await summarizeReportFile(options.report);
        } else {
          observedSummary = await summarizeUrl(options.url!);
        }

        const specRef = options.url ?? options.report ?? options.spec;

        const result = await validateSpecConformance(
          {
            requirements,
            observed: { url: options.url, summary: observedSummary },
            enableLlmJudge: options.enableLlmJudge,
          },
          {
            llmProvider: options.llmProvider as 'anthropic' | 'ollama' | undefined,
            llmModel: options.llmModel,
            llmBaseUrl: options.llmBaseUrl,
            noEgress: noEgressFlag,
          }
        );

        // Honest fallback note: warn (stderr → JSON-safe) iff the LLM judge was
        // requested with a key/provider present but every requirement came back deterministic.
        const llmFellBack =
          result.requirements.length > 0 &&
          result.requirements.every((r) => r.scoringPath === 'deterministic-fallback');
        const providerConfigured =
          options.llmProvider === 'ollama' ? true : !noEgressFlag && anthropicKeyPresent();
        noteLlmFallback(Boolean(options.enableLlmJudge) && providerConfigured, llmFellBack);

        if (options.json) {
          console.log(JSON.stringify(result, null, 2));
        } else {
          console.log(formatValidateReport(result, specRef));
        }

        // Three-state fail-closed gate:
        // - 'conforms'              -> GATE: PASS (exit 0)
        // - 'violates' | 'partial'  -> GATE: FAIL (exit 1)
        // - 'insufficient-evidence' -> GATE: UNKNOWN (exit 2) unless --allow-insufficient-evidence is passed
        if (options.failOnViolation) {
          const emitGateLine = (line: string) => {
            if (options.json) {
              process.stderr.write(line + '\n');
            } else {
              console.log(line);
            }
          };

          const decision = decideSpecGate(result, options.allowInsufficientEvidence);
          emitGateLine(decision.line);
          if (decision.exitCode !== 0) process.exitCode = decision.exitCode;
        }
      }
    );
}
