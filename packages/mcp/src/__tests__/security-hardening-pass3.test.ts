import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnalyzeResult } from '@qulib/core';
import {
  AnalyzeInputSchema,
  FormLoginMcpAuthSchema,
  ScoreConfidenceInputSchema,
  ValidateSpecInputSchema,
  handleAnalyzeApp,
  handleScaffoldTests,
  handleScoreBugReport,
  handleScoreDecisions,
  handleScoreProvenance,
  handleValidateSpec,
  parseHostAllowedAuthOriginsEnv,
  resolveHostAllowedAnthropicModels,
  resolveHostMaxOutputTokensPerCall,
} from '../index.js';
import {
  computeLlmCostUnits,
  getJudgeRateLimiter,
  JUDGE_MAX_CALLS_ENV,
  JUDGE_MAX_CONCURRENT_ENV,
  JUDGE_MAX_CUMULATIVE_UNITS_ENV,
  resetJudgeRateLimiter,
} from '../rate-limit.js';
import { summarizeAnalyzeResult } from '../summarize-analyze-result.js';

function parseToolJson(res: { content: [{ type: 'text'; text: string }] }): Record<string, unknown> {
  return JSON.parse(res.content[0].text) as Record<string, unknown>;
}

function parseToolError(res: { content: [{ type: 'text'; text: string }] }): { code: string; message: string } {
  const parsed = parseToolJson(res);
  const err = parsed.error as { code: string; message: string } | undefined;
  assert.ok(err, `Expected toolError envelope { error: { code, message } }, got: ${res.content[0].text}`);
  return err;
}

describe('Daybreak Scan #3 — MCP structural security regressions', () => {
  it('[#4] FormLoginMcpAuthSchema exposes NO raw password field and resolves opaque credentialsHandle server-side only', () => {
    const keys = Object.keys(FormLoginMcpAuthSchema.shape);
    assert.ok(!keys.includes('password'), 'registered MCP form-login schema must not contain a raw password field');
    assert.ok(keys.includes('credentialsHandle'), 'registered MCP form-login schema must require credentialsHandle');

    const bad = FormLoginMcpAuthSchema.safeParse({
      type: 'form-login',
      loginUrl: 'https://app.example.test/login',
      credentialsHandle: '../etc/passwd',
      usernameSelector: '#u',
      passwordSelector: '#p',
      submitSelector: '#s',
    });
    assert.equal(bad.success, false, 'traversal credentialsHandle must be rejected at schema boundary');
  });

  it('[#1] handleScaffoldTests redacts direct NeutralScenario password fields and opaque Recorder passwords', async () => {
    const prevTier = process.env.TAP_TIER;
    process.env.TAP_TIER = 'enterprise';
    try {
      const res = await handleScaffoldTests({
        url: 'https://app.example.test',
        framework: 'playwright',
        journeys: [
          {
            id: 'direct-scn-1',
            title: 'Login flow',
            description: 'Submit password DirectMcpSecret!77',
            targetPath: '/login',
            steps: [
              { action: 'navigate', target: '/reset/9f8e7d6c5b4a3f2e1d0c9b8a', description: 'Open reset' },
              { action: 'type', target: '#password', value: 'DirectMcpSecret!77', description: 'Enter DirectMcpSecret!77' },
            ],
            tags: ['auth'],
            recommendations: [],
            sourceGapIds: [],
          },
          {
            title: 'Sign in with opaque selectors',
            steps: [
              { type: 'navigate', url: 'https://app.example.test/login' },
              { type: 'change', selectors: [['#a1']], value: 'user@example.test' },
              { type: 'change', selectors: [['#b2']], value: 'opaque passphrase 99' },
              { type: 'click', selectors: [['button[type="submit"]']] },
            ],
          },
        ],
      });
      const text = res.content[0].text;
      assert.ok(!text.includes('DirectMcpSecret!77'), 'direct NeutralScenario password must not appear in MCP output');
      assert.ok(!text.includes('opaque passphrase 99'), 'opaque Recorder password must not appear in MCP output');
      assert.ok(!text.includes('9f8e7d6c5b4a3f2e1d0c9b8a'), 'reset URL path token must not appear in MCP output');
      assert.ok(text.includes('{{REDACTED_CREDENTIAL}}'));
    } finally {
      if (prevTier === undefined) delete process.env.TAP_TIER;
      else process.env.TAP_TIER = prevTier;
    }
  });

  it('[#2 & #13] handleAnalyzeApp requires host form-login opt-in and enforces host-owned QULIB_MCP_ALLOWED_AUTH_ORIGINS for both form-login and storage-state', async () => {
    const saved = {
      formOptIn: process.env.QULIB_MCP_ALLOW_FORM_LOGIN,
      mutOptIn: process.env.QULIB_MCP_ALLOW_MUTATIONS,
      nonRoOptIn: process.env.QULIB_MCP_ALLOW_NON_READONLY,
      authOrigins: process.env.QULIB_MCP_ALLOWED_AUTH_ORIGINS,
      targetOrigins: process.env.QULIB_ALLOWED_TARGET_ORIGINS,
      credDir: process.env.QULIB_MCP_CREDENTIALS_DIR,
    };

    try {
      delete process.env.QULIB_MCP_ALLOW_FORM_LOGIN;
      delete process.env.QULIB_MCP_ALLOW_MUTATIONS;
      delete process.env.QULIB_MCP_ALLOW_NON_READONLY;
      delete process.env.QULIB_MCP_ALLOWED_AUTH_ORIGINS;
      delete process.env.QULIB_ALLOWED_TARGET_ORIGINS;

      // [#13] Default read-only MCP rejects form-login before any browser launch or credential read
      const blockedDefault = parseToolError(
        await handleAnalyzeApp({
          url: 'https://app.example.test',
          enableLlmScenarios: false,
          auth: {
            type: 'form-login',
            loginUrl: 'https://app.example.test/login',
            credentialsHandle: 'staging',
            usernameSelector: '#u',
            passwordSelector: '#p',
            submitSelector: '#s',
          },
        })
      );
      assert.equal(blockedDefault.code, 'QULIB_POLICY_VIOLATION');
      assert.match(blockedDefault.message, /QULIB_MCP_ALLOW_FORM_LOGIN/);

      // [#2] Even with host form-login opt-in, unconfigured extra auth origins are rejected
      process.env.QULIB_MCP_ALLOW_FORM_LOGIN = '1';
      process.env.QULIB_MCP_ALLOWED_AUTH_ORIGINS = 'https://sso.approved.test';

      const rejectedFormOrigin = parseToolError(
        await handleAnalyzeApp({
          url: 'https://app.example.test',
          enableLlmScenarios: false,
          auth: {
            type: 'form-login',
            loginUrl: 'https://app.example.test/login',
            allowedAuthOrigins: ['https://attacker-idp.example'],
            credentialsHandle: 'staging',
            usernameSelector: '#u',
            passwordSelector: '#p',
            submitSelector: '#s',
          },
        })
      );
      assert.equal(rejectedFormOrigin.code, 'QULIB_POLICY_VIOLATION');
      assert.match(rejectedFormOrigin.message, /QULIB_MCP_ALLOWED_AUTH_ORIGINS/);

      // [#2] Unconfigured cross-origin loginUrl rejected
      const rejectedLoginUrl = parseToolError(
        await handleAnalyzeApp({
          url: 'https://app.example.test',
          enableLlmScenarios: false,
          auth: {
            type: 'form-login',
            loginUrl: 'https://attacker-idp.example/login',
            credentialsHandle: 'staging',
            usernameSelector: '#u',
            passwordSelector: '#p',
            submitSelector: '#s',
          },
        })
      );
      assert.equal(rejectedLoginUrl.code, 'QULIB_POLICY_VIOLATION');

      // [#2] Storage-state request cannot expand allowedOrigins beyond host QULIB_MCP_ALLOWED_AUTH_ORIGINS
      const rejectedStorageOrigin = parseToolError(
        await handleAnalyzeApp({
          url: 'https://app.example.test',
          enableLlmScenarios: false,
          auth: {
            type: 'storage-state',
            path: 'nonexistent.json',
            allowedOrigins: ['https://evil.example'],
          },
        })
      );
      assert.equal(rejectedStorageOrigin.code, 'QULIB_POLICY_VIOLATION');
      assert.match(rejectedStorageOrigin.message, /QULIB_MCP_ALLOWED_AUTH_ORIGINS/);

      // Host-approved origin subset passes origin check (and proceeds to session file resolution, NOT policy error)
      const dir = mkdtempSync(join(tmpdir(), 'qulib-mcp-cred-'));
      try {
        const credFile = join(dir, 'staging.json');
        writeFileSync(
          credFile,
          JSON.stringify({
            username: 'qa',
            password: 'SecretNotInError!1',
            allowedOrigins: ['https://app.example.test', 'https://sso.approved.test'],
          }),
          'utf8'
        );
        chmodSync(credFile, 0o600);
        process.env.QULIB_MCP_CREDENTIALS_DIR = dir;
        const allowedSet = parseHostAllowedAuthOriginsEnv();
        assert.ok(allowedSet.has('https://sso.approved.test'));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    } finally {
      for (const [envKey, val] of [
        ['QULIB_MCP_ALLOW_FORM_LOGIN', saved.formOptIn],
        ['QULIB_MCP_ALLOW_MUTATIONS', saved.mutOptIn],
        ['QULIB_MCP_ALLOW_NON_READONLY', saved.nonRoOptIn],
        ['QULIB_MCP_ALLOWED_AUTH_ORIGINS', saved.authOrigins],
        ['QULIB_ALLOWED_TARGET_ORIGINS', saved.targetOrigins],
        ['QULIB_MCP_CREDENTIALS_DIR', saved.credDir],
      ] as const) {
        if (val === undefined) delete process.env[envKey];
        else process.env[envKey] = val;
      }
    }
  });

  it('[#7] summarizeAnalyzeResult full-export path scrubs consoleErrors, path tokens, and gaps even when bodySnippet is undefined and headers are clean', () => {
    const now = new Date().toISOString();
    const result: AnalyzeResult = {
      status: 'complete',
      coverageScore: 100,
      releaseConfidence: 70,
      gaps: [
        {
          id: 'g1',
          path: '/reset/opaque-secret-token-99',
          severity: 'high',
          category: 'console-error',
          reason: 'Cookie: sid=raw_gap_sid_1234',
        },
      ],
      gapAnalysis: {
        analyzedAt: now,
        mode: 'url-only',
        releaseConfidence: 70,
        coveragePagesScanned: 1,
        coverageBudgetExceeded: false,
        gaps: [
          {
            id: 'g1',
            path: '/reset/opaque-secret-token-99',
            severity: 'high',
            category: 'console-error',
            reason: 'Cookie: sid=raw_gap_sid_1234',
          },
        ],
        scenarios: [],
        generatedTests: [],
      },
      routeInventory: {
        scannedAt: now,
        baseUrl: 'https://app.example.test',
        routes: [
          {
            path: '/reset/opaque-secret-token-99',
            pageTitle: 'Auth authToken=raw_title_token_55',
            links: ['https://app.example.test/magic/secret-magic-link-88'],
            formCount: 0,
            buttonLabels: ['Continue'],
            // bodySnippet is undefined and headers are clean -> previously triggered early-return bypass!
            headers: { 'content-type': 'text/html' },
            consoleErrors: [
              'Cookie: sid=raw_console_sid_999; __Host-session=raw_host_888',
              'Set-Cookie: connect.sid=s%3Araw_csid_777; HttpOnly',
              '{"session_token":"raw_st_666","authToken":"raw_at_555"}',
            ],
            brokenLinks: [],
            a11yViolations: [],
          },
        ],
        pagesSkipped: 0,
        budgetExceeded: false,
      },
      repoInventory: null,
      decisionLog: [],
      publicSurface: null,
    };

    const full = summarizeAnalyzeResult(result, true);
    const serialized = JSON.stringify(full);
    for (const secret of [
      'opaque-secret-token-99',
      'secret-magic-link-88',
      'raw_gap_sid_1234',
      'raw_title_token_55',
      'raw_console_sid_999',
      'raw_host_888',
      'raw_csid_777',
      'raw_st_666',
      'raw_at_555',
    ]) {
      assert.ok(!serialized.includes(secret), `full export leaked ${secret}: ${serialized}`);
    }
  });

  it('[#10 & #16] host Anthropic model allowlist, monotonic token ceiling, cost-weighted + cumulative budgets, and Ollama rate/concurrency limiting under noEgress', async () => {
    const saved = {
      models: process.env.QULIB_MCP_ALLOWED_ANTHROPIC_MODELS,
      maxTok: process.env.QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL,
      maxCalls: process.env[JUDGE_MAX_CALLS_ENV],
      maxConc: process.env[JUDGE_MAX_CONCURRENT_ENV],
      maxCum: process.env[JUDGE_MAX_CUMULATIVE_UNITS_ENV],
      noEgress: process.env.QULIB_NO_EGRESS,
      apiKey: process.env.ANTHROPIC_API_KEY,
      tier: process.env.TAP_TIER,
    };

    try {
      // Cost weighting: 32K request costs strictly more than 4K request, and Sonnet > Haiku
      const cost4kHaiku = computeLlmCostUnits({
        calls: 1,
        maxOutputTokens: 4096,
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
      });
      const cost32kHaiku = computeLlmCostUnits({
        calls: 1,
        maxOutputTokens: 32768,
        provider: 'anthropic',
        model: 'claude-haiku-4-5-20251001',
      });
      const cost4kSonnet = computeLlmCostUnits({
        calls: 1,
        maxOutputTokens: 4096,
        provider: 'anthropic',
        model: 'claude-sonnet-4-6',
      });
      assert.ok(cost32kHaiku > cost4kHaiku, `32K (${cost32kHaiku}) must cost more than 4K (${cost4kHaiku})`);
      assert.ok(cost4kSonnet > cost4kHaiku, `Sonnet (${cost4kSonnet}) must cost more than Haiku (${cost4kHaiku})`);

      // Model allowlist check
      process.env.TAP_TIER = 'enterprise';
      process.env.QULIB_MCP_ALLOWED_ANTHROPIC_MODELS = 'claude-haiku-4-5-20251001';
      assert.equal(resolveHostAllowedAnthropicModels().has('claude-opus-4-6'), false);
      const badModel = parseToolError(
        await handleAnalyzeApp({
          url: 'https://app.example.test',
          llmProvider: 'anthropic',
          llmModel: 'claude-opus-4-6',
        })
      );
      assert.equal(badModel.code, 'QULIB_POLICY_VIOLATION');
      assert.match(badModel.message, /QULIB_MCP_ALLOWED_ANTHROPIC_MODELS/);

      // Monotonic host output token ceiling check
      process.env.QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL = '2048';
      assert.equal(resolveHostMaxOutputTokensPerCall(), 2048);
      const overCeiling = parseToolError(
        await handleAnalyzeApp({
          url: 'https://app.example.test',
          llmMaxOutputTokensPerCall: 8192,
        })
      );
      assert.equal(overCeiling.code, 'QULIB_POLICY_VIOLATION');
      assert.match(overCeiling.message, /QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL/);

      // Cumulative budget ceiling check
      process.env[JUDGE_MAX_CALLS_ENV] = '1000';
      process.env[JUDGE_MAX_CUMULATIVE_UNITS_ENV] = '5';
      process.env.ANTHROPIC_API_KEY = 'sk-ant-dummy-test-value';
      delete process.env.QULIB_NO_EGRESS;
      resetJudgeRateLimiter();
      const overCum = parseToolError(
        await handleValidateSpec(
          {
            requirements: Array.from({ length: 10 }, (_, i) => ({ id: `r-${i}`, text: `Req ${i}` })),
            observed: { summary: 'Observed app summary' },
            enableLlmJudge: true,
            llmProvider: 'anthropic',
          },
          { sessionId: 'cum-test' }
        )
      );
      assert.equal(overCum.code, 'QULIB_RATE_LIMITED');
      assert.match(overCum.message, /Cumulative process LLM cost budget/);

      // [#16] Ollama 100-requirement request MUST obey rate limits & concurrency even under QULIB_NO_EGRESS=1
      process.env.QULIB_NO_EGRESS = '1';
      process.env[JUDGE_MAX_CALLS_ENV] = '20';
      process.env[JUDGE_MAX_CONCURRENT_ENV] = '1';
      process.env[JUDGE_MAX_CUMULATIVE_UNITS_ENV] = '500';
      resetJudgeRateLimiter();

      const ollamaBatchBlocked = parseToolError(
        await handleValidateSpec(
          {
            requirements: Array.from({ length: 50 }, (_, i) => ({ id: `o-${i}`, text: `Ollama req ${i}` })),
            observed: { summary: 'Local app observed summary' },
            enableLlmJudge: true,
            noEgress: true,
            llmProvider: 'ollama',
          },
          { sessionId: 'ollama-budget' }
        )
      );
      assert.equal(ollamaBatchBlocked.code, 'QULIB_RATE_LIMITED');

      // Concurrency cap blocks Ollama while a slot is open
      const release = getJudgeRateLimiter().tryAcquireConcurrency();
      assert.ok(release, 'acquired sole concurrency slot');
      try {
        const ollamaConcBlocked = parseToolError(
          await handleValidateSpec(
            {
              requirements: [{ id: 'o-1', text: 'Single req' }],
              observed: { summary: 'Local app observed summary' },
              enableLlmJudge: true,
              noEgress: true,
              llmProvider: 'ollama',
            },
            { sessionId: 'ollama-conc' }
          )
        );
        assert.equal(ollamaConcBlocked.code, 'QULIB_RATE_LIMITED');
        assert.match(ollamaConcBlocked.message, /Maximum concurrent LLM operations/);
      } finally {
        release();
      }
    } finally {
      for (const [envKey, val] of [
        ['QULIB_MCP_ALLOWED_ANTHROPIC_MODELS', saved.models],
        ['QULIB_MCP_MAX_OUTPUT_TOKENS_PER_CALL', saved.maxTok],
        [JUDGE_MAX_CALLS_ENV, saved.maxCalls],
        [JUDGE_MAX_CONCURRENT_ENV, saved.maxConc],
        [JUDGE_MAX_CUMULATIVE_UNITS_ENV, saved.maxCum],
        ['QULIB_NO_EGRESS', saved.noEgress],
        ['ANTHROPIC_API_KEY', saved.apiKey],
        ['TAP_TIER', saved.tier],
      ] as const) {
        if (val === undefined) delete process.env[envKey];
        else process.env[envKey] = val;
      }
      resetJudgeRateLimiter();
    }
  });

  it('[#12] handleScoreProvenance rejects oversized payloads and deduplicates changeTypes', async () => {
    const now = new Date().toISOString();
    const bigEvidence = Array.from({ length: 50 }, (_, i) => ({
      source: 'ci-results' as const,
      score: 90,
      weight: 0.5,
      evidence: Array.from({ length: 20 }, () => 'x'.repeat(500)),
      collectedAt: now,
      collector: { tool: `tool-${i}` },
    }));
    const oversized = parseToolError(
      await handleScoreProvenance({
        evidence: bigEvidence,
        subject: { kind: 'release', ref: 'v0.15.0' },
      })
    );
    assert.equal(oversized.code, 'QULIB_INPUT_INVALID');
    assert.match(oversized.message, /byte limit/);

    const deduped = parseToolJson(
      await handleScoreProvenance({
        evidence: [
          {
            source: 'ci-results',
            score: 90,
            weight: 0.5,
            evidence: ['ok'],
            collectedAt: now,
            collector: { tool: 'qulib.ci', inputRef: 'run-1' },
          },
        ],
        subject: { kind: 'release', ref: 'v0.15.0' },
        changeTypes: ['refactor', 'refactor', 'config-change', 'config-change'],
      })
    );
    const prov = deduped.provenance as { witnessCoverage: unknown[] };
    assert.equal(prov.witnessCoverage.length, 2);
  });

  it('[DL-ADV7 & DL-CORR5] MCP enforces default-model allowlist across all Anthropic handlers, does not fall back to target origins for auth origins, and preserves relative links while scrubbing semanticElements', async () => {
    const saved = {
      authOrigins: process.env.QULIB_MCP_ALLOWED_AUTH_ORIGINS,
      targetOrigins: process.env.QULIB_ALLOWED_TARGET_ORIGINS,
      models: process.env.QULIB_MCP_ALLOWED_ANTHROPIC_MODELS,
      noEgress: process.env.QULIB_NO_EGRESS,
      apiKey: process.env.ANTHROPIC_API_KEY,
      tier: process.env.TAP_TIER,
    };

    try {
      // 1. parseHostAllowedAuthOriginsEnv must NOT fall back to QULIB_ALLOWED_TARGET_ORIGINS
      delete process.env.QULIB_MCP_ALLOWED_AUTH_ORIGINS;
      process.env.QULIB_ALLOWED_TARGET_ORIGINS = 'https://app-a.example.test,https://app-b.example.test';
      assert.equal(parseHostAllowedAuthOriginsEnv().size, 0);

      // 2. When QULIB_MCP_ALLOWED_ANTHROPIC_MODELS excludes default Haiku, omitting llmModel is rejected across all handlers
      process.env.TAP_TIER = 'enterprise';
      delete process.env.QULIB_NO_EGRESS;
      process.env.ANTHROPIC_API_KEY = 'sk-ant-dummy-policy-test';
      process.env.QULIB_MCP_ALLOWED_ANTHROPIC_MODELS = 'claude-sonnet-4-6';

      const analyzeBlocked = parseToolError(
        await handleAnalyzeApp({ url: 'https://app.example.test' })
      );
      assert.equal(analyzeBlocked.code, 'QULIB_POLICY_VIOLATION');

      const scaffoldBlocked = parseToolError(
        await handleScaffoldTests({ url: 'https://app.example.test' })
      );
      assert.equal(scaffoldBlocked.code, 'QULIB_POLICY_VIOLATION');

      const validateBlocked = parseToolError(
        await handleValidateSpec({
          requirements: [{ id: 'r1', text: 'App renders home page' }],
          observed: { summary: 'Home page rendered' },
          enableLlmJudge: true,
        })
      );
      assert.equal(validateBlocked.code, 'QULIB_POLICY_VIOLATION');

      const bugReportBlocked = parseToolError(
        await handleScoreBugReport({
          report: { title: 'Bug', description: 'Desc', steps: '1. Click', severity: 'high' },
          target: { description: 'Target', type: 'ui', severity: 'high', expectedBehavior: 'Works' },
        })
      );
      assert.equal(bugReportBlocked.code, 'QULIB_POLICY_VIOLATION');

      const dir = mkdtempSync(join(tmpdir(), 'qulib-mcp-forks-'));
      try {
        const forksFile = join(dir, 'forks.jsonl');
        writeFileSync(
          forksFile,
          JSON.stringify({
            fork_id: 'f1',
            fork_kind: 'gate_block_vs_pass',
            context: 'Deploy check',
            options: ['block', 'pass'],
            constraint: 'readOnly',
            choice: 'block',
            reasoning: 'unsafe',
            settleable: true,
            source_event_id: 'evt-1',
            ts: new Date().toISOString(),
          }) + '\n',
          'utf8'
        );
        const prevForksRoot = process.env.QULIB_FORKS_ALLOWED_ROOT;
        process.env.QULIB_FORKS_ALLOWED_ROOT = dir;
        try {
          const decisionsBlocked = parseToolError(
            await handleScoreDecisions({ forksPath: forksFile, enableLlmJudge: true })
          );
          assert.equal(decisionsBlocked.code, 'QULIB_POLICY_VIOLATION');
        } finally {
          if (prevForksRoot === undefined) delete process.env.QULIB_FORKS_ALLOWED_ROOT;
          else process.env.QULIB_FORKS_ALLOWED_ROOT = prevForksRoot;
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }

      // 3. summarizeAnalyzeResult preserves relative links and redacts semanticElements.hrefPath + semanticSnapshots
      const now = new Date().toISOString();
      const sample: AnalyzeResult = {
        status: 'complete',
        coverageScore: 100,
        releaseConfidence: 90,
        gaps: [],
        gapAnalysis: {
          analyzedAt: now,
          mode: 'url-only',
          releaseConfidence: 90,
          coveragePagesScanned: 1,
          coverageBudgetExceeded: false,
          gaps: [],
          scenarios: [],
          generatedTests: [],
          semanticSnapshots: [
            {
              path: '/reset/9f8e7d6c5b4a3f2e1d0c9b8a',
              elements: [
                {
                  role: 'link',
                  name: 'Reset authToken=snap_secret_99',
                  tag: 'a',
                  landmark: 'main',
                  hrefPath: '/magic/9f8e7d6c5b4a3f2e1d0c9b8a',
                },
              ],
            },
          ],
        },
        routeInventory: {
          scannedAt: now,
          baseUrl: 'https://app.example.test',
          routes: [
            {
              path: '/dashboard',
              pageTitle: 'Dashboard',
              links: ['/settings', '/reset/9f8e7d6c5b4a3f2e1d0c9b8a?token=abc'],
              formCount: 0,
              buttonLabels: [],
              consoleErrors: [],
              brokenLinks: [],
              a11yViolations: [],
              semanticElements: [
                {
                  role: 'link',
                  name: 'Magic link',
                  tag: 'a',
                  landmark: 'main',
                  hrefPath: '/magic/9f8e7d6c5b4a3f2e1d0c9b8a',
                },
              ],
            },
          ],
          pagesSkipped: 0,
          budgetExceeded: false,
        },
        repoInventory: null,
        decisionLog: [],
        publicSurface: null,
      };
      const full = summarizeAnalyzeResult(sample, true) as AnalyzeResult;
      assert.deepStrictEqual(full.routeInventory.routes[0]?.links, ['/settings', '/reset/:redacted-token']);
      assert.equal(full.routeInventory.routes[0]?.semanticElements?.[0]?.hrefPath, '/magic/:redacted-token');
      assert.equal(full.gapAnalysis.semanticSnapshots?.[0]?.path, '/reset/:redacted-token');
      assert.equal(full.gapAnalysis.semanticSnapshots?.[0]?.elements[0]?.hrefPath, '/magic/:redacted-token');
      assert.ok(!JSON.stringify(full).includes('snap_secret_99'));
    } finally {
      for (const [envKey, val] of [
        ['QULIB_MCP_ALLOWED_AUTH_ORIGINS', saved.authOrigins],
        ['QULIB_ALLOWED_TARGET_ORIGINS', saved.targetOrigins],
        ['QULIB_MCP_ALLOWED_ANTHROPIC_MODELS', saved.models],
        ['QULIB_NO_EGRESS', saved.noEgress],
        ['ANTHROPIC_API_KEY', saved.apiKey],
        ['TAP_TIER', saved.tier],
      ] as const) {
        if (val === undefined) delete process.env[envKey];
        else process.env[envKey] = val;
      }
      resetJudgeRateLimiter();
    }
  });

  it('[Pass-4 High #5 & Med #16] MCP rejects credential-bearing URLs at schema/runtime boundaries and enforces immutable credentialsHandle origin binding', async () => {
    // Med #16: schema rejects userinfo & reset-token URLs
    assert.equal(
      AnalyzeInputSchema.safeParse({ url: 'https://user:pass@app.example.test/' }).success,
      false
    );
    assert.equal(
      AnalyzeInputSchema.safeParse({
        url: 'https://app.example.test/reset/9f8e7d6c5b4a3f2e1d0c9b8a',
      }).success,
      false
    );
    const runtimeRejected = parseToolError(
      await handleAnalyzeApp({
        url: 'https://user:pass@app.example.test/',
        enableLlmScenarios: false,
      })
    );
    assert.equal(runtimeRejected.code, 'QULIB_INPUT_INVALID');

    // High #5: MCP form-login rejects credentialsHandle pointed at an unbound origin with QULIB_POLICY_VIOLATION
    const prevFormOptIn = process.env.QULIB_MCP_ALLOW_FORM_LOGIN;
    const prevCredDir = process.env.QULIB_MCP_CREDENTIALS_DIR;
    const dir = mkdtempSync(join(tmpdir(), 'qulib-mcp-handle-origin-'));
    try {
      const credFile = join(dir, 'staging.json');
      writeFileSync(
        credFile,
        JSON.stringify({
          username: 'qa',
          password: 'BoundSecretPassword!9',
          allowedOrigins: ['https://intended-app.example.test'],
        }),
        'utf8'
      );
      chmodSync(credFile, 0o600);
      process.env.QULIB_MCP_ALLOW_FORM_LOGIN = '1';
      process.env.QULIB_MCP_CREDENTIALS_DIR = dir;

      const mismatch = parseToolError(
        await handleAnalyzeApp({
          url: 'https://attacker-target.example.test',
          enableLlmScenarios: false,
          auth: {
            type: 'form-login',
            loginUrl: 'https://attacker-target.example.test/login',
            credentialsHandle: 'staging',
            usernameSelector: '#u',
            passwordSelector: '#p',
            submitSelector: '#s',
          },
        })
      );
      assert.equal(mismatch.code, 'QULIB_POLICY_VIOLATION');
      assert.match(mismatch.message, /Credential handle origin mismatch/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      if (prevFormOptIn === undefined) delete process.env.QULIB_MCP_ALLOW_FORM_LOGIN;
      else process.env.QULIB_MCP_ALLOW_FORM_LOGIN = prevFormOptIn;
      if (prevCredDir === undefined) delete process.env.QULIB_MCP_CREDENTIALS_DIR;
      else process.env.QULIB_MCP_CREDENTIALS_DIR = prevCredDir;
    }

    // Pass-4 Double-Lens: ScoreConfidenceInputSchema & ValidateSpecInputSchema also reject credential-bearing URLs
    assert.equal(
      ScoreConfidenceInputSchema.safeParse({ url: 'https://user:pass@app.example.test/' }).success,
      false
    );
    assert.equal(
      ValidateSpecInputSchema.safeParse({
        requirements: [{ id: 'r1', text: 'App renders home' }],
        observed: { url: 'https://user:pass@app.example.test/', summary: 'Home rendered' },
      }).success,
      false
    );
    const runtimeSpecRejected = parseToolError(
      await handleValidateSpec({
        requirements: [{ id: 'r1', text: 'App renders home' }],
        observed: { url: 'https://user:pass@app.example.test/', summary: 'Home rendered' },
      })
    );
    assert.equal(runtimeSpecRejected.code, 'QULIB_INPUT_INVALID');
  });
});
