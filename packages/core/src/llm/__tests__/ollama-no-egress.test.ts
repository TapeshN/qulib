import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Command } from 'commander';
import { createProvider, isNoEgressActive } from '../provider-registry.js';
import { OllamaProvider, isLoopbackUrl, assertLoopbackBaseUrl } from '../providers/ollama.js';
import { finalizeGapAnalysisFromDraft } from '../../phases/think-finalize.js';
import { validateSpecConformance } from '../../tools/scoring/spec-conformance.js';
import type { TelemetryEvent, TelemetrySink } from '../../telemetry/telemetry.interface.js';

describe('OllamaProvider and strict no-egress mode', () => {
  it('validates loopback URLs and rejects LAN or remote URLs', () => {
    assert.equal(isLoopbackUrl('http://127.0.0.1:11434'), true);
    assert.equal(isLoopbackUrl('http://localhost:11434'), true);
    assert.equal(isLoopbackUrl('http://[::1]:11434'), true);
    assert.equal(isLoopbackUrl('https://api.anthropic.com'), false);
    assert.equal(isLoopbackUrl('http://192.168.1.25:11434'), false);
    assert.equal(isLoopbackUrl('http://10.0.0.5:11434'), false);

    assert.throws(
      () => assertLoopbackBaseUrl('https://ollama.example.com:11434'),
      /No-egress violation/
    );
  });

  it('blocks cloud anthropic provider when noEgress is active and enforces monotonic operator QULIB_NO_EGRESS floor', () => {
    assert.equal(isNoEgressActive(true, {}), true);
    assert.equal(isNoEgressActive(false, {}), false);
    assert.equal(isNoEgressActive(undefined, { QULIB_NO_EGRESS: '1' }), true);
    assert.equal(
      isNoEgressActive(false, { QULIB_NO_EGRESS: '1' }),
      true,
      'Per-request false must NEVER disable operator QULIB_NO_EGRESS=1 floor'
    );
    assert.equal(
      isNoEgressActive(false, { QULIB_NO_EGRESS: 'true' }),
      true,
      'Per-request false must NEVER disable operator QULIB_NO_EGRESS=true floor'
    );

    assert.throws(
      () => createProvider({ llmProvider: 'anthropic', noEgress: true }),
      /No-egress violation: cloud LLM provider "anthropic" is blocked/
    );

    assert.throws(
      () =>
        createProvider({
          llmProvider: 'ollama',
          llmBaseUrl: 'https://remote-host.example.com',
          noEgress: true,
        }),
      /No-egress violation/
    );
  });

  it('calls local loopback Ollama /api/chat with think=false and suppresses telemetry in noEgress', async () => {
    let capturedBody: Record<string, unknown> | null = null;
    const server = createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/chat') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          capturedBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              model: 'qwen3.5:9b',
              message: { role: 'assistant', content: '{"conforms":"yes","confidence":0.95,"rationale":"Login heading observed."}' },
              prompt_eval_count: 140,
              eval_count: 24,
            })
          );
        });
        return;
      }
      res.writeHead(404).end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const baseUrl = `http://127.0.0.1:${port}`;

    const emitted: TelemetryEvent[] = [];
    const sink: TelemetrySink = { emit: (e) => emitted.push(e) };

    try {
      const provider = new OllamaProvider({
        model: 'qwen3.5:9b',
        baseUrl,
        noEgress: true,
        telemetry: sink,
      });

      const res = await provider.call('Check login heading', 256, {
        temperature: 0,
        system: 'Fixed system judge prompt',
      });

      assert.equal(res.usage.provider, 'ollama');
      assert.equal(res.usage.model, 'qwen3.5:9b');
      assert.equal(res.usage.inputTokens, 140);
      assert.equal(res.usage.outputTokens, 24);
      assert.equal(res.usage.dataQuality, 'actual');
      assert.equal(emitted.length, 0, 'Telemetry must remain silent when noEgress is true');

      assert.ok(capturedBody);
      assert.equal(capturedBody['model'], 'qwen3.5:9b');
      assert.equal(capturedBody['stream'], false);
      assert.equal(capturedBody['think'], false);

      // Also verify spec conformance works end-to-end against loopback Ollama without ANTHROPIC_API_KEY
      const savedKey = process.env.ANTHROPIC_API_KEY;
      delete process.env.ANTHROPIC_API_KEY;
      try {
        const specRes = await validateSpecConformance(
          {
            requirements: [{ id: 'req-1', text: 'App renders a login heading' }],
            observed: { summary: '{"status":"complete","releaseConfidence":90}' },
            enableLlmJudge: true,
          },
          {
            llmProvider: 'ollama',
            llmModel: 'qwen3.5:9b',
            llmBaseUrl: baseUrl,
            noEgress: true,
          }
        );
        assert.equal(specRes.verdict, 'conforms');
        assert.equal(specRes.requirements[0]?.scoringPath, 'llm-judge');
        assert.equal(specRes.requirements[0]?.conforms, 'yes');
      } finally {
        if (savedKey !== undefined) process.env.ANTHROPIC_API_KEY = savedKey;
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('finalizeGapAnalysisFromDraft suppresses cloud calls under noEgress when provider is not ollama', async () => {
    const savedKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-never-be-called';
    try {
      const result = await finalizeGapAnalysisFromDraft(
        {
          analyzedAt: new Date().toISOString(),
          mode: 'url-only',
          releaseConfidence: 80,
          coveragePagesScanned: 3,
          coverageBudgetExceeded: false,
          gaps: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              path: '/checkout',
              severity: 'high',
              reason: 'Console errors detected (1)',
              category: 'console-error',
            },
          ],
        },
        {
          maxPagesToScan: 5,
          maxDepth: 2,
          minPagesForConfidence: 3,
          timeoutMs: 5000,
          retryCount: 0,
          llmTokenBudget: 1024,
          testGenerationLimit: 3,
          enableLlmScenarios: true,
          readOnlyMode: true,
          requireHumanReview: true,
          failOnConsoleError: false,
          explorer: 'playwright',
          defaultAdapter: 'playwright',
          adapters: ['playwright'],
          noEgress: true,
        },
        { writeArtifacts: false }
      );

      assert.equal(result.scenarios.length, 1);
      assert.equal(result.costIntelligence?.records[0]?.provider, 'none');
      assert.equal(result.costIntelligence?.usageSummary.totalInputTokens, 0);
      assert.match(result.costIntelligence?.records[0]?.notes ?? '', /noEgress active/);
    } finally {
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = savedKey;
    }
  });

  it('Commander --no-egress flag defaults egress=true and flips egress=false only when passed', () => {
    const makeCmd = () => {
      let flag = false;
      const cmd = new Command()
        .option('--no-egress', 'enforce local only')
        .action((opts: { egress?: boolean; noEgress?: boolean }) => {
          flag = opts.egress === false || opts.noEgress === true;
        });
      return { cmd, getFlag: () => flag };
    };

    const a = makeCmd();
    a.cmd.parse(['node', 'qulib']);
    assert.equal(a.getFlag(), false);

    const b = makeCmd();
    b.cmd.parse(['node', 'qulib', '--no-egress']);
    assert.equal(b.getFlag(), true);
  });
});
