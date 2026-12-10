import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { summarizeAnalyzeResult } from '../summarize-analyze-result.js';
import { resolveJourneyScenarios, MAX_MCP_JOURNEYS } from '../journey-input.js';
import {
  handleAnalyzeApp,
  handleQulibDiff,
  handleScaffoldTests,
  handleScoreDecisions,
  handleValidateSpec,
} from '../index.js';
import {
  JUDGE_MAX_CALLS_ENV,
  JUDGE_MAX_CONCURRENT_ENV,
  resetJudgeRateLimiter,
} from '../rate-limit.js';
import {
  HttpUrlSchema,
  RECORDER_REDACTED_CREDENTIAL_PLACEHOLDER,
  computeProvenanceScore,
  type AnalyzeResult,
} from '@qulib/core';

describe('MCP boundary security hardening (Daybreak scan remediations)', () => {
  it('enforces HttpUrlSchema across deployed-app URLs and strips credentials/bodySnippets in summarizeAnalyzeResult', () => {
    assert.equal(HttpUrlSchema.safeParse('file:///etc/hosts').success, false);
    assert.equal(HttpUrlSchema.safeParse('https://app.example.com').success, true);

    const dirtyResult: AnalyzeResult = {
      status: 'complete',
      coverageScore: 100,
      releaseConfidence: 92,
      gaps: [],
      gapAnalysis: {
        analyzedAt: '2026-12-10T08:00:00.000Z',
        mode: 'url-only',
        releaseConfidence: 92,
        coveragePagesScanned: 1,
        coverageBudgetExceeded: false,
        gaps: [],
        scenarios: [],
        generatedTests: [],
      },
      routeInventory: {
        scannedAt: '2026-12-10T08:00:00.000Z',
        baseUrl: 'https://user:pass@staging.example.com/app?magic_token=secret123#frag',
        routes: [
          {
            path: '/app',
            pageTitle: 'App',
            links: [],
            formCount: 0,
            buttonLabels: [],
            consoleErrors: ['Error with Bearer secret_jwt_token'],
            brokenLinks: [],
            a11yViolations: [],
            statusCode: 200,
            headers: {
              'content-type': 'text/html',
              'set-cookie': 'sid=private-cookie',
            },
            bodySnippet: '<html><body>Private session DOM</body></html>',
          },
        ],
        pagesSkipped: 0,
        budgetExceeded: false,
      },
      repoInventory: null,
      decisionLog: [],
      publicSurface: null,
    };

    const compact = summarizeAnalyzeResult(dirtyResult, false) as {
      routeInventorySummary: { baseUrl: string };
    };
    assert.equal(compact.routeInventorySummary.baseUrl, 'https://staging.example.com/app');

    const full = summarizeAnalyzeResult(dirtyResult, true) as AnalyzeResult;
    assert.equal(full.routeInventory.baseUrl, 'https://staging.example.com/app');
    assert.equal(full.routeInventory.routes[0]?.bodySnippet, undefined);
    assert.equal(full.routeInventory.routes[0]?.headers?.['set-cookie'], undefined);
    assert.equal(full.routeInventory.routes[0]?.headers?.['content-type'], 'text/html');
    assert.ok(!full.routeInventory.routes[0]?.consoleErrors[0]?.includes('secret_jwt_token'));
  });

  it('rejects oversized MCP journey arrays and enforces monotonic QULIB_NO_EGRESS in handleValidateSpec', async () => {
    const tooManyJourneys = Array.from({ length: MAX_MCP_JOURNEYS + 1 }, (_, i) => ({
      title: `Flow ${i}`,
      steps: [{ type: 'navigate', url: 'https://app.example.com' }],
    }));
    assert.throws(() => resolveJourneyScenarios(tooManyJourneys), /journeys budget exceeded/i);

    const saved = process.env.QULIB_NO_EGRESS;
    process.env.QULIB_NO_EGRESS = '1';
    try {
      const resp = await handleValidateSpec({
        requirements: [{ id: 'r1', text: 'App loads' }],
        observed: { summary: 'HTTP 200' },
        enableLlmJudge: true,
        noEgress: false,
      });
      assert.ok(resp.content[0].text.includes('QULIB_POLICY_VIOLATION'));
    } finally {
      if (saved === undefined) delete process.env.QULIB_NO_EGRESS;
      else process.env.QULIB_NO_EGRESS = saved;
    }
  });

  it('requires cryptographic execution receipts for witnessed provenance verdicts on standalone MCP input', () => {
    const now = '2026-12-10T08:00:00.000Z';
    const ps = computeProvenanceScore(
      {
        subject: { kind: 'release', ref: 'v0.15.0', tenantId: 'default' },
        evidence: [
          {
            source: 'ci-results',
            score: 100,
            weight: 1,
            applicability: 'applicable',
            blocking: false,
            evidence: ['CI passed'],
            recommendations: [],
            collectedAt: now,
            collector: { tool: 'qulib.forged', inputRef: 'https://github.com/org/repo/actions/runs/1' },
          },
        ],
      },
      now,
      { requireReceipts: true }
    );
    assert.equal(ps.shipGate, 'no-ship');
    assert.equal(ps.wsr, 0);
  });

  it('Pass-2 [1, 4, 6, 14]: blocks MCP SSRF targets by default, redacts Recorder secrets in MCP scaffold output, confines qulib_diff to QULIB_MCP_ALLOWED_ROOTS, and charges validate_spec by projected requirement calls', async () => {
    // [1] MCP handleAnalyzeApp rejects loopback and cloud-metadata SSRF targets by default
    const loopbackResp = await handleAnalyzeApp({
      url: 'http://127.0.0.1:9090/internal-admin',
      enableLlmScenarios: false,
    });
    assert.ok(loopbackResp.content[0].text.includes('QULIB_SCAN_FAILED'));
    assert.ok(loopbackResp.content[0].text.includes('Network policy violation'));

    const metaResp = await handleAnalyzeApp({
      url: 'http://169.254.169.254/latest/meta-data/',
      enableLlmScenarios: false,
    });
    assert.ok(metaResp.content[0].text.includes('cloud metadata'));

    // [4] MCP handleScaffoldTests redacts captured Recorder passwords and URL tokens before returning generated code
    const prevTier = process.env.TAP_TIER;
    process.env.TAP_TIER = 'enterprise';
    try {
      const scaffoldResp = await handleScaffoldTests({
        url: 'https://app.example.com',
        framework: 'playwright',
        journeys: [
          {
            title: 'Recorded Login',
            steps: [
              { type: 'navigate', url: 'https://app.example.com/login?access_token=mcp_url_secret_111' },
              { type: 'change', selectors: [['#password']], value: 'McpRecordedPassword!999' },
            ],
          },
        ],
      });
      const text = scaffoldResp.content[0].text;
      assert.ok(!text.includes('McpRecordedPassword!999'));
      assert.ok(!text.includes('mcp_url_secret_111'));
      assert.ok(text.includes(RECORDER_REDACTED_CREDENTIAL_PLACEHOLDER));
    } finally {
      if (prevTier === undefined) delete process.env.TAP_TIER;
      else process.env.TAP_TIER = prevTier;
    }

    // [6] MCP handleQulibDiff enforces QULIB_MCP_ALLOWED_ROOTS and regular-file checks
    const work = await mkdtemp(join(tmpdir(), 'qulib-mcp-roots-'));
    const prevRoots = process.env.QULIB_MCP_ALLOWED_ROOTS;
    try {
      const allowedRoot = join(work, 'allowed');
      const outsideRoot = join(work, 'outside');
      await mkdir(allowedRoot, { recursive: true });
      await mkdir(outsideRoot, { recursive: true });
      const outsideFile = join(outsideRoot, 'report.json');
      await writeFile(outsideFile, '{}', 'utf8');

      process.env.QULIB_MCP_ALLOWED_ROOTS = allowedRoot;
      const diffDenied = await handleQulibDiff({ from: outsideFile, to: outsideFile });
      assert.ok(diffDenied.content[0].text.includes('QULIB_DIFF_FAILED'));
      assert.ok(diffDenied.content[0].text.includes('outside configured allowed filesystem roots'));

      const devNullDenied = await handleQulibDiff({ from: '/dev/null', to: '/dev/null' });
      assert.ok(devNullDenied.content[0].text.includes('QULIB_DIFF_FAILED'));
    } finally {
      if (prevRoots === undefined) delete process.env.QULIB_MCP_ALLOWED_ROOTS;
      else process.env.QULIB_MCP_ALLOWED_ROOTS = prevRoots;
      await rm(work, { recursive: true, force: true });
    }

    // [14] MCP handleValidateSpec charges projected requirement count (e.g. 25 calls > 20/min budget) before execution
    const prevMax = process.env[JUDGE_MAX_CALLS_ENV];
    const prevConc = process.env[JUDGE_MAX_CONCURRENT_ENV];
    const prevKey = process.env.ANTHROPIC_API_KEY;
    const prevTier2 = process.env.TAP_TIER;
    process.env[JUDGE_MAX_CALLS_ENV] = '20';
    process.env[JUDGE_MAX_CONCURRENT_ENV] = '2';
    delete process.env.ANTHROPIC_API_KEY;
    process.env.TAP_TIER = 'enterprise';
    resetJudgeRateLimiter();
    try {
      const batch25 = Array.from({ length: 25 }, (_, i) => ({
        id: `req-${i + 1}`,
        text: `Requirement ${i + 1}`,
      }));
      const batchDenied = await handleValidateSpec(
        {
          requirements: batch25,
          observed: { summary: 'Observed app summary' },
          enableLlmJudge: true,
        },
        { sessionId: 'quota-test-session' }
      );
      assert.ok(batchDenied.content[0].text.includes('QULIB_RATE_LIMITED'));

      // Smaller batch of 15 succeeds, then follow-up batch of 10 in same session exceeds remaining 5 -> QULIB_RATE_LIMITED
      const batch15 = batch25.slice(0, 15);
      const batch10 = batch25.slice(0, 10);
      const ok15 = await handleValidateSpec(
        {
          requirements: batch15,
          observed: { summary: 'Observed app summary' },
          enableLlmJudge: true,
        },
        { sessionId: 'quota-test-session-2' }
      );
      assert.ok(!ok15.content[0].text.includes('QULIB_RATE_LIMITED'));

      const denied10 = await handleValidateSpec(
        {
          requirements: batch10,
          observed: { summary: 'Observed app summary' },
          enableLlmJudge: true,
        },
        { sessionId: 'quota-test-session-2' }
      );
      assert.ok(denied10.content[0].text.includes('QULIB_RATE_LIMITED'));

      // handleScoreDecisions also enforces QULIB_MCP_ALLOWED_ROOTS AND projected fork count against rate limit
      const forksWork = await mkdtemp(join(tmpdir(), 'qulib-mcp-forks-'));
      const allowedForksDir = join(forksWork, 'tenant-a');
      const forbiddenForksDir = join(forksWork, 'tenant-b');
      await mkdir(allowedForksDir, { recursive: true });
      await mkdir(forbiddenForksDir, { recursive: true });
      const makeForkLine = (idx: number) =>
        JSON.stringify({
          fork_id: `f-${idx}`,
          fork_kind: 'gate_block_vs_pass',
          constraint: 'safe to pass',
          options: ['block', 'pass'],
          choice: 'pass',
          settleable: true,
          source_event_id: `evt-${idx}`,
          ts: '2026-12-10T00:00:00Z',
        });
      const forbiddenForks = join(forbiddenForksDir, 'forks.jsonl');
      await writeFile(forbiddenForks, makeForkLine(1) + '\n', 'utf8');
      const batch25Forks = join(allowedForksDir, 'batch25.jsonl');
      await writeFile(
        batch25Forks,
        Array.from({ length: 25 }, (_, i) => makeForkLine(i + 1)).join('\n') + '\n',
        'utf8'
      );
      const prevMcpRoots = process.env.QULIB_MCP_ALLOWED_ROOTS;
      process.env.QULIB_MCP_ALLOWED_ROOTS = allowedForksDir;
      try {
        const crossTenantDenied = await handleScoreDecisions(
          { forksPath: forbiddenForks, enableLlmJudge: false },
          { sessionId: 'forks-root-session' }
        );
        assert.ok(crossTenantDenied.content[0].text.includes('QULIB_INPUT_INVALID'));
        assert.ok(crossTenantDenied.content[0].text.includes('QULIB_MCP_ALLOWED_ROOTS'));

        const forksQuotaDenied = await handleScoreDecisions(
          { forksPath: batch25Forks, enableLlmJudge: true },
          { sessionId: 'forks-quota-session' }
        );
        assert.ok(
          forksQuotaDenied.content[0].text.includes('QULIB_RATE_LIMITED'),
          '25 LLM-judged forks must exceed 20/min session budget before provider calls'
        );

        const readOnlyBypassDenied = await handleAnalyzeApp(
          { url: 'https://app.example.com', readOnlyMode: false },
          { sessionId: 'readonly-floor-session' }
        );
        assert.ok(readOnlyBypassDenied.content[0].text.includes('QULIB_POLICY_VIOLATION'));
      } finally {
        if (prevMcpRoots === undefined) delete process.env.QULIB_MCP_ALLOWED_ROOTS;
        else process.env.QULIB_MCP_ALLOWED_ROOTS = prevMcpRoots;
        await rm(forksWork, { recursive: true, force: true });
      }
    } finally {
      if (prevMax === undefined) delete process.env[JUDGE_MAX_CALLS_ENV];
      else process.env[JUDGE_MAX_CALLS_ENV] = prevMax;
      if (prevConc === undefined) delete process.env[JUDGE_MAX_CONCURRENT_ENV];
      else process.env[JUDGE_MAX_CONCURRENT_ENV] = prevConc;
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
      if (prevTier2 === undefined) delete process.env.TAP_TIER;
      else process.env.TAP_TIER = prevTier2;
      resetJudgeRateLimiter();
    }
  });
});
