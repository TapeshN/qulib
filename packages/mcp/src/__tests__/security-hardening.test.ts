import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { summarizeAnalyzeResult } from '../summarize-analyze-result.js';
import { resolveJourneyScenarios, MAX_MCP_JOURNEYS } from '../journey-input.js';
import { handleValidateSpec } from '../index.js';
import { HttpUrlSchema, computeProvenanceScore, type AnalyzeResult } from '@qulib/core';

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
});
