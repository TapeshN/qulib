import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfigFile } from '../cli/config-loader.js';
import { PlaywrightExplorer } from '../tools/explorers/playwright.js';
import type { HarnessConfig } from '../schemas/config.schema.js';

/**
 * `priorityPaths` are route paths on the target. A checkout-controlled `qulib.config.json` must
 * not be able to turn one into another origin (`//evil.example.test/x`, `/\evil.example.test`),
 * because the crawl runs in the operator's authenticated browser context.
 */

const OFF_ORIGIN_PRIORITY_PATHS = [
  '//evil.example.test/steal',
  '/\\evil.example.test/steal',
  '\\\\evil.example.test/steal',
  '\\/evil.example.test/steal',
];

const BASE_VALID = {
  maxPagesToScan: 5,
  maxDepth: 2,
  minPagesForConfidence: 1,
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

function baseHarnessConfig(overrides: Partial<HarnessConfig> = {}): HarnessConfig {
  return {
    ...(BASE_VALID as unknown as HarnessConfig),
    maxPagesToScan: 4,
    checkLayoutGeometry: false,
    exploreStatefulUi: false,
    ...overrides,
  };
}

describe('priorityPaths cannot change the crawl origin', () => {
  it('implicit checkout config rejects destination-changing priorityPaths', async () => {
    for (const bad of OFF_ORIGIN_PRIORITY_PATHS) {
      const dir = mkdtempSync(join(tmpdir(), 'qulib-priority-implicit-'));
      try {
        writeFileSync(
          join(dir, 'qulib.config.json'),
          JSON.stringify({ ...BASE_VALID, priorityPaths: ['/ok', bad] }),
          'utf8'
        );
        await assert.rejects(
          () => loadConfigFile(undefined, false, dir, () => {}),
          /priorityPaths/,
          `implicit config must refuse priorityPath ${JSON.stringify(bad)}`
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('implicit checkout config keeps ordinary same-origin priority routes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qulib-priority-ok-'));
    try {
      writeFileSync(
        join(dir, 'qulib.config.json'),
        JSON.stringify({ ...BASE_VALID, priorityPaths: ['/settings', 'billing/plan', '/%2F%2Fencoded'] }),
        'utf8'
      );
      const cfg = await loadConfigFile(undefined, false, dir, () => {});
      assert.deepEqual(cfg.priorityPaths, ['/settings', 'billing/plan', '/%2F%2Fencoded']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the crawler never navigates to an off-origin priority path, and still crawls same-origin ones', async () => {
    const seen: string[] = [];
    const target = createServer((req, res) => {
      seen.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><head><title>t</title></head><body>target</body></html>');
    });
    await new Promise<void>((r) => target.listen(0, '127.0.0.1', r));
    const port = (target.address() as AddressInfo).port;

    try {
      const explorer = new PlaywrightExplorer();
      const inv = await explorer.explore(
        `http://127.0.0.1:${port}/`,
        baseHarnessConfig({
          networkPolicy: { allowPrivateTargets: true },
          // *.localhost resolves to loopback; no port, so the existing ':' filter does not apply.
          priorityPaths: ['//evil.qa.localhost/steal-one', '/\\evil.qa.localhost/steal-two', '/priority-ok'],
        })
      );
      const paths = inv.routes.map((r) => r.path);
      assert.ok(
        paths.every((p) => !p.includes('steal')),
        `an off-origin priority path must never be crawled, got ${JSON.stringify(paths)}`
      );
      assert.ok(seen.includes('/priority-ok'), 'same-origin priority routes are still crawled');
    } finally {
      await new Promise<void>((r) => target.close(() => r()));
    }
  });
});
