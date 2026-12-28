/**
 * CLI subprocess tests for `qulib validate`.
 * These tests are OFFLINE — no live URLs; they only use local fixtures.
 *
 * Exit-code contract for --fail-on-violation (fail-closed three-state gate):
 *   'violates'              → exit 1 (GATE: FAIL)
 *   'partial'               → exit 1 (GATE: FAIL)
 *   'insufficient-evidence' → exit 2 (GATE: UNKNOWN; or exit 0 GATE: ADVISORY-SKIP with --allow-insufficient-evidence)
 *   'conforms'              → exit 0 (GATE: PASS)
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const execFileAsync = promisify(execFile);

// Resolve paths relative to this test file.
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// The CLI entry point (run via tsx so TypeScript sources work without a build step).
const CLI = join(__dirname, '../../cli/index.ts');
const FIXTURES_DIR = join(__dirname, '../../../fixtures/spec-validation');
const SPEC_FILE = join(FIXTURES_DIR, 'sample-spec.md');
const REPORT_FILE = join(FIXTURES_DIR, 'sample-report.json');

/**
 * Run the qulib CLI with tsx and return stdout, stderr, and exit code.
 * Deletes ANTHROPIC_API_KEY from the environment so every subprocess test
 * runs on the deterministic-fallback path (offline, no LLM calls).
 */
async function runCli(
  args: string[],
  env: Record<string, string> = {}
): Promise<{ stdout: string; stderr: string; code: number }> {
  const cleanEnv = { ...process.env, ...env };
  delete cleanEnv.ANTHROPIC_API_KEY;

  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      ['--import', 'tsx/esm', CLI, ...args],
      { env: cleanEnv }
    );
    return { stdout, stderr, code: 0 };
  } catch (err: unknown) {
    const e = err as { stdout?: string; stderr?: string; code?: number };
    return {
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? '',
      code: e.code ?? 1,
    };
  }
}

// ---------------------------------------------------------------------------
// Basic invocation: no key → verdict=insufficient-evidence
// ---------------------------------------------------------------------------

test('qulib validate --spec --report (no key): prints verdict insufficient-evidence', async () => {
  const { stdout, code } = await runCli([
    'validate',
    '--spec', SPEC_FILE,
    '--report', REPORT_FILE,
  ]);
  assert.equal(code, 0, `Expected exit 0, got ${code}. stdout: ${stdout}`);
  assert.ok(
    stdout.includes('insufficient-evidence'),
    `Expected "insufficient-evidence" in stdout. Got: ${stdout}`
  );
});

test('qulib validate --spec --report --json (no key): emits valid JSON with insufficient-evidence', async () => {
  const { stdout, code } = await runCli([
    'validate',
    '--spec', SPEC_FILE,
    '--report', REPORT_FILE,
    '--json',
  ]);
  assert.equal(code, 0, `Expected exit 0, got ${code}. stdout: ${stdout}`);
  let result: Record<string, unknown>;
  try {
    result = JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    assert.fail(`stdout was not valid JSON: ${stdout}`);
  }
  assert.equal(result.verdict, 'insufficient-evidence');
  assert.equal(result.schemaVersion, 1);
  assert.ok(Array.isArray(result.requirements));
});

// ---------------------------------------------------------------------------
// --fail-on-violation: fail-closed on insufficient-evidence unless explicitly opted out
// ---------------------------------------------------------------------------

test('qulib validate --fail-on-violation with insufficient-evidence fails closed (exit 2, GATE: UNKNOWN)', async () => {
  const { code, stdout } = await runCli([
    'validate',
    '--spec', SPEC_FILE,
    '--report', REPORT_FILE,
    '--fail-on-violation',
  ]);
  assert.equal(code, 2, `Expected fail-closed exit 2 for insufficient-evidence. Got ${code}. stdout: ${stdout}`);
  assert.ok(
    stdout.includes('GATE: UNKNOWN'),
    `Expected "GATE: UNKNOWN" in stdout. Got: ${stdout}`
  );
  assert.ok(
    !stdout.includes('GATE: PASS'),
    `Must never emit GATE: PASS on insufficient-evidence. Got: ${stdout}`
  );
});

test('qulib validate --fail-on-violation --allow-insufficient-evidence exits 0 with GATE: ADVISORY-SKIP', async () => {
  const { code, stdout } = await runCli([
    'validate',
    '--spec', SPEC_FILE,
    '--report', REPORT_FILE,
    '--fail-on-violation',
    '--allow-insufficient-evidence',
  ]);
  assert.equal(code, 0, `Expected exit 0 with --allow-insufficient-evidence. Got ${code}. stdout: ${stdout}`);
  assert.ok(
    stdout.includes('GATE: ADVISORY-SKIP'),
    `Expected "GATE: ADVISORY-SKIP" in stdout. Got: ${stdout}`
  );
});

// ---------------------------------------------------------------------------
// Error cases
// ---------------------------------------------------------------------------

test('qulib validate without --url or --report exits non-zero with helpful error', async () => {
  const { code, stdout, stderr } = await runCli([
    'validate',
    '--spec', SPEC_FILE,
  ]);
  assert.notEqual(code, 0, 'Expected non-zero exit when neither --url nor --report is given');
  const combined = stdout + stderr;
  assert.ok(
    combined.toLowerCase().includes('requires') || combined.toLowerCase().includes('--report') || combined.toLowerCase().includes('--url'),
    `Expected helpful error message. Got: ${combined}`
  );
});

test('qulib validate with --url and --report exits non-zero with helpful error', async () => {
  const { code, stdout, stderr } = await runCli([
    'validate',
    '--spec', SPEC_FILE,
    '--url', 'https://example.com',
    '--report', REPORT_FILE,
  ]);
  assert.notEqual(code, 0, 'Expected non-zero exit when both --url and --report are given');
  const combined = stdout + stderr;
  assert.ok(
    combined.includes('not both') || combined.includes('exactly one'),
    `Expected mutual-exclusion error. Got: ${combined}`
  );
});

test('qulib validate with missing spec file exits non-zero', async () => {
  const { code, stdout, stderr } = await runCli([
    'validate',
    '--spec', '/nonexistent/path/spec.md',
    '--report', REPORT_FILE,
  ]);
  assert.notEqual(code, 0, 'Expected non-zero exit for missing spec file');
  const combined = stdout + stderr;
  assert.ok(
    combined.toLowerCase().includes('spec') || combined.toLowerCase().includes('not exist') || combined.toLowerCase().includes('accessible'),
    `Expected file-not-found error. Got: ${combined}`
  );
});

// ---------------------------------------------------------------------------
// Gate invariant — PASS only when every requirement is a verified yes
// ---------------------------------------------------------------------------

test('decideSpecGate: a conforms label with an unknown requirement does not PASS', async () => {
  const { decideSpecGate } = await import('../spec-validate-run.js');
  const decision = decideSpecGate(
    {
      schemaVersion: 1,
      verdict: 'conforms',
      conformanceRate: 1,
      unmet: ['req-2'],
      requirements: [
        { id: 'req-1', text: 'a', conforms: 'yes', confidence: 0.9, rationale: 'ok', scoringPath: 'llm-judge' },
        { id: 'req-2', text: 'b', conforms: 'unknown', confidence: 0, rationale: 'n/a', scoringPath: 'llm-judge' },
      ],
    },
    true
  );
  assert.notEqual(decision.status, 'PASS');
  assert.notEqual(decision.exitCode, 0);
});

test('decideSpecGate: all-yes conforms passes; insufficient-evidence is exit 2', async () => {
  const { decideSpecGate } = await import('../spec-validate-run.js');
  const yes = { id: 'req-1', text: 'a', conforms: 'yes' as const, confidence: 0.9, rationale: 'ok', scoringPath: 'llm-judge' as const };
  assert.equal(
    decideSpecGate({ schemaVersion: 1, verdict: 'conforms', conformanceRate: 1, unmet: [], requirements: [yes] }, false).exitCode,
    0
  );
  assert.equal(
    decideSpecGate(
      { schemaVersion: 1, verdict: 'insufficient-evidence', conformanceRate: 1, unmet: ['req-2'], requirements: [yes] },
      false
    ).exitCode,
    2
  );
});

// ---------------------------------------------------------------------------
// Fail closed — a spec over the requirement cap is rejected, never truncated
// ---------------------------------------------------------------------------

test('parseSpecFileContent: 101 requirements is rejected instead of silently checking the first 100', async () => {
  const { parseSpecFileContent } = await import('../spec-validate-run.js');
  const spec = Array.from({ length: 101 }, (_, i) => `- Requirement number ${i + 1}`).join('\n');
  assert.throws(() => parseSpecFileContent(spec), /101 requirements.*100/);
});

test('parseSpecFileContent: exactly 100 requirements is accepted in full', async () => {
  const { parseSpecFileContent } = await import('../spec-validate-run.js');
  const spec = Array.from({ length: 100 }, (_, i) => `- Requirement number ${i + 1}`).join('\n');
  const reqs = parseSpecFileContent(spec);
  assert.equal(reqs.length, 100);
  assert.equal(reqs[99]?.id, 'req-100');
});

test('qulib validate --fail-on-violation with a 101-requirement spec exits non-zero', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'qulib-spec-cap-'));
  const specPath = join(dir, 'big-spec.md');
  writeFileSync(specPath, Array.from({ length: 101 }, (_, i) => `- Requirement ${i + 1}`).join('\n'));
  const { code, stdout, stderr } = await runCli([
    'validate', '--spec', specPath, '--report', REPORT_FILE, '--fail-on-violation', '--allow-insufficient-evidence',
  ]);
  assert.notEqual(code, 0, `expected non-zero exit; stdout=${stdout}`);
  assert.match(stderr, /100/);
});

// ---------------------------------------------------------------------------
// --report projection keeps the real zero-page signal and rejects malformed reports
// ---------------------------------------------------------------------------

function gapAnalysisReport(pages: number): string {
  return JSON.stringify({
    analyzedAt: '2026-12-01T00:00:00.000Z',
    mode: 'url-only',
    releaseConfidence: pages === 0 ? null : 85,
    coveragePagesScanned: pages,
    coverageBudgetExceeded: false,
    ...(pages === 0 ? { coverageWarning: 'navigation-failures' } : {}),
    gaps: [],
    scenarios: [],
    generatedTests: [],
  });
}

function yesJudge() {
  return {
    name: 'stub-yes',
    model: 'stub-judge',
    async call() {
      return {
        text: JSON.stringify({ conforms: 'yes', confidence: 0.99, rationale: 'looks fine' }),
        usage: { provider: 'stub', model: 'stub-judge', inputTokens: 1, outputTokens: 1, dataQuality: 'actual' as const },
      };
    },
  };
}

test('summarizeAnalyzeReport: a genuine zero-page report cannot conform even if the judge says yes', async () => {
  const { summarizeAnalyzeReport, decideSpecGate } = await import('../spec-validate-run.js');
  const { validateSpecConformance } = await import('../../tools/scoring/spec-conformance.js');
  const summary = summarizeAnalyzeReport(gapAnalysisReport(0));
  assert.match(summary, /"coveragePagesScanned":0/);
  const result = await validateSpecConformance(
    { requirements: [{ id: 'req-1', text: 'Home page shows a header' }], observed: { summary }, enableLlmJudge: true },
    { llm: yesJudge() }
  );
  assert.notEqual(result.verdict, 'conforms');
  assert.notEqual(decideSpecGate(result, false).status, 'PASS');
});

test('summarizeAnalyzeReport: a report with successful coverage and a supported yes can pass', async () => {
  const { summarizeAnalyzeReport, decideSpecGate } = await import('../spec-validate-run.js');
  const { validateSpecConformance } = await import('../../tools/scoring/spec-conformance.js');
  const summary = summarizeAnalyzeReport(gapAnalysisReport(5));
  const result = await validateSpecConformance(
    { requirements: [{ id: 'req-1', text: 'Home page shows a header' }], observed: { summary }, enableLlmJudge: true },
    { llm: yesJudge() }
  );
  assert.equal(result.verdict, 'conforms');
  assert.equal(decideSpecGate(result, false).status, 'PASS');
});

test('summarizeAnalyzeReport: a malformed report is rejected before scoring', async () => {
  const { summarizeAnalyzeReport } = await import('../spec-validate-run.js');
  assert.throws(() => summarizeAnalyzeReport(JSON.stringify({ status: 'complete', coverageScore: 90 })), /report/i);
  assert.throws(() => summarizeAnalyzeReport('not json'), /JSON/);
});
