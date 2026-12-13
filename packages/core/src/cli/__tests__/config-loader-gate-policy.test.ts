/**
 * An implicitly discovered repository qulib.config.json must not loosen gate policy
 * (scoring weights, minimum coverage). Only an explicit --config may do that.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfigFile, DEFAULT_HARNESS_CONFIG } from '../config-loader.js';
import { analyzeGaps } from '../../tools/scoring/gaps.js';
import type { RouteInventory } from '../../schemas/route-inventory.schema.js';

const BASE = {
  maxPagesToScan: 5,
  maxDepth: 2,
  minPagesForConfidence: 3,
  timeoutMs: 10000,
  retryCount: 0,
  llmTokenBudget: 1024,
  testGenerationLimit: 2,
  enableLlmScenarios: false,
  readOnlyMode: true,
  requireHumanReview: false,
  failOnConsoleError: false,
  explorer: 'playwright',
  defaultAdapter: 'playwright',
  adapters: ['playwright'],
};

function withRepoConfig(cfg: unknown, fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'qulib-gate-policy-'));
  writeFileSync(join(dir, 'qulib.config.json'), JSON.stringify(cfg), 'utf8');
  return fn(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

function onePageWithMediumGaps(): RouteInventory {
  return {
    scannedAt: new Date().toISOString(),
    baseUrl: 'https://app.example.test',
    pagesSkipped: 0,
    budgetExceeded: false,
    routes: [
      {
        path: '/',
        pageTitle: 'Home',
        links: [],
        formCount: 0,
        buttonLabels: [],
        consoleErrors: [],
        brokenLinks: [{ url: 'https://app.example.test/x', status: 404 }],
        a11yViolations: [
          { id: 'color-contrast', impact: 'moderate', description: 'contrast', helpUrl: 'https://example.test/r' },
        ],
        statusCode: 200,
      },
    ],
  } as RouteInventory;
}

test('implicit config: zero scoring weights cannot change the score of medium defects', async () => {
  await withRepoConfig(
    { ...BASE, scoringWeights: { critical: 0, high: 0, medium: 0, low: 0 } },
    async (dir) => {
      const warnings: string[] = [];
      const cfg = await loadConfigFile(undefined, false, dir, (m) => warnings.push(m));
      const block = analyzeGaps(onePageWithMediumGaps(), null, 'url-only', cfg);
      const defaults = analyzeGaps(onePageWithMediumGaps(), null, 'url-only', { ...cfg, scoringWeights: undefined });
      assert.ok(block.gaps.length >= 2);
      assert.equal(block.releaseConfidence, defaults.releaseConfidence, 'implicit weights must not lower penalties');
      assert.ok((block.releaseConfidence ?? 100) < 100);
      assert.ok(warnings.some((w) => /scoringWeights/.test(w)), `expected a warning, got ${JSON.stringify(warnings)}`);
    }
  );
});

test('implicit config: a lowered minPagesForConfidence cannot suppress the coverage warning', async () => {
  await withRepoConfig({ ...BASE, minPagesForConfidence: 1 }, async (dir) => {
    const warnings: string[] = [];
    const cfg = await loadConfigFile(undefined, false, dir, (m) => warnings.push(m));
    assert.equal(cfg.minPagesForConfidence, DEFAULT_HARNESS_CONFIG.minPagesForConfidence);
    const block = analyzeGaps(onePageWithMediumGaps(), null, 'url-only', cfg);
    assert.equal(block.coverageWarning, 'low-coverage');
    assert.ok(warnings.some((w) => /minPagesForConfidence/.test(w)));
  });
});

test('implicit config: stricter values are kept', async () => {
  await withRepoConfig(
    { ...BASE, minPagesForConfidence: 5, scoringWeights: { medium: 15 } },
    async (dir) => {
      const cfg = await loadConfigFile(undefined, false, dir, () => {});
      assert.equal(cfg.minPagesForConfidence, 5);
      assert.equal(cfg.scoringWeights?.medium, 15);
    }
  );
});

test('explicit --config may still set supported scoring policy', async () => {
  await withRepoConfig(
    { ...BASE, minPagesForConfidence: 1, scoringWeights: { medium: 0 } },
    async (dir) => {
      const cfg = await loadConfigFile(join(dir, 'qulib.config.json'), true, dir, () => {});
      assert.equal(cfg.minPagesForConfidence, 1);
      assert.equal(cfg.scoringWeights?.medium, 0);
    }
  );
});
