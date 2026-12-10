import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromiumAvailable, CHROMIUM_SKIP_REASON } from '../../../__tests__/playwright-available.js';
import { launchBrowser } from '../browser.js';
import { auditPageLayoutGeometry } from '../layout-geometry.js';
import { analyzeApp } from '../../../analyze.js';
import { HarnessConfigSchema } from '../../../schemas/config.schema.js';

describe(
  'dual-viewport layout & geometry witness (1440x900 + 390x844)',
  { skip: chromiumAvailable ? false : CHROMIUM_SKIP_REASON },
  () => {
    it('detects planted overflow, sticky occlusion, broken media, card escape, and micro touch target', async () => {
      const server = http.createServer((req, res) => {
        if (req.url === '/missing.png') {
          res.writeHead(404);
          res.end('not found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Planted Geometry Defects</title>
  <style>
    body { margin: 0; padding: 0; font-family: sans-serif; }
    .sticky-header {
      position: fixed;
      top: 0; left: 0; right: 0;
      height: 80px;
      background: #111;
      color: #fff;
      z-index: 100;
    }
    .under-sticky-cta {
      position: absolute;
      top: 20px;
      left: 30px;
      height: 36px;
      padding: 0 16px;
      z-index: 1;
    }
    .wide-banner {
      margin-top: 120px;
      width: 620px;
      height: 40px;
      background: #eee;
    }
    . narrow-card { width: 220px; }
    .pricing-card {
      margin: 24px;
      width: 200px;
      border: 2px solid #333;
      background: #fafafa;
      padding: 12px;
    }
    .escaping-btn {
      width: 280px;
      height: 36px;
    }
    .micro-btn {
      margin: 16px;
      width: 14px;
      height: 14px;
      padding: 0;
      font-size: 8px;
    }
    .clipped-cta {
      position: relative;
      left: 260px;
      width: 220px;
      height: 40px;
    }
  </style>
</head>
<body>
  <header class="sticky-header">Fixed Nav</header>
  <main>
    <h1>Geometry Test</h1>
    <button id="occluded-cta" class="under-sticky-cta">Start Checkout</button>
    <div id="wide-culprit" class="wide-banner">Fixed 620px block overflows 390px mobile</div>
    <img id="broken-hero" src="/missing.png" alt="Hero preview" width="120" height="80" />
    <div class="pricing-card">
      <button id="escape-btn" class="escaping-btn">Overflows Card Box</button>
    </div>
    <button id="clipped-cta" class="clipped-cta">Protrudes Past Viewport</button>
    <button id="tiny-icon" class="micro-btn" aria-label="Close">x</button>
  </main>
</body>
</html>`);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const browser = await launchBrowser();

      try {
        const page = await browser.newPage();
        await page.goto(baseUrl, { waitUntil: 'load' });
        const violations = await auditPageLayoutGeometry(page);
        await page.close();

        const kinds = new Set(violations.map((v) => `${v.kind}@${v.viewport}`));
        assert.equal(
          kinds.has('horizontal-overflow@mobile-390x844'),
          true,
          `Expected mobile horizontal-overflow, got ${JSON.stringify([...kinds])}`
        );
        assert.equal(
          violations.some((v) => v.kind === 'sticky-overlap' && v.selector.includes('occluded-cta')),
          true,
          `Expected sticky-overlap on #occluded-cta, got ${JSON.stringify(violations)}`
        );
        assert.equal(
          violations.some((v) => v.kind === 'broken-media' && v.selector.includes('broken-hero')),
          true,
          `Expected broken-media on #broken-hero`
        );
        assert.equal(
          violations.some(
            (v) => v.kind === 'control-escapes-container' && v.selector.includes('escape-btn')
          ),
          true,
          `Expected control-escapes-container on #escape-btn`
        );
        assert.equal(
          violations.some(
            (v) =>
              v.kind === 'clipped-control' &&
              v.viewport === 'mobile-390x844' &&
              v.selector.includes('clipped-cta')
          ),
          true,
          `Expected clipped-control on #clipped-cta at mobile-390x844`
        );
        assert.equal(
          violations.some(
            (v) =>
              v.kind === 'undersized-touch-target' &&
              v.viewport === 'mobile-390x844' &&
              v.selector.includes('tiny-icon')
          ),
          true,
          `Expected undersized-touch-target on #tiny-icon at mobile-390x844`
        );

        // Also confirm analyzeApp surfaces layout-geometry gaps end-to-end
        const analyzed = await analyzeApp({
          url: baseUrl,
          writeArtifacts: false,
          skipAuthDetection: true,
          config: HarnessConfigSchema.parse({
            maxPagesToScan: 2,
            maxDepth: 1,
            minPagesForConfidence: 1,
            timeoutMs: 15000,
            retryCount: 0,
            llmTokenBudget: 512,
            testGenerationLimit: 1,
            enableLlmScenarios: false,
            readOnlyMode: true,
            requireHumanReview: false,
            failOnConsoleError: false,
            explorer: 'playwright',
            defaultAdapter: 'playwright',
            adapters: ['playwright'],
          }),
        });
        assert.equal(
          analyzed.gaps.some((g) => g.category === 'layout-geometry'),
          true,
          'analyzeApp should emit layout-geometry gaps'
        );
      } finally {
        await browser.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });

    it('clean responsive twin produces 0 false-positive layout violations (including scrollable bottom bar and hidden broken img)', async () => {
      const server = http.createServer((req, res) => {
        if (req.url === '/deferred-hidden.png') {
          res.writeHead(404);
          res.end('missing');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Clean Responsive Twin</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: sans-serif; }
    header { position: sticky; top: 0; height: 56px; background: #fff; border-bottom: 1px solid #ddd; display: flex; align-items: center; padding: 0 16px; }
    main { max-width: 720px; min-height: 1800px; margin: 24px auto; padding: 0 16px 96px; }
    .feature-card { border: 1px solid #ccc; background: #f9f9f9; padding: 16px; border-radius: 8px; }
    .bottom-fold-spacer { height: 680px; }
    .cookie-footer { position: fixed; bottom: 0; left: 0; right: 0; height: 56px; background: #222; color: #fff; display: flex; align-items: center; padding: 0 16px; z-index: 50; }
    .hidden-modal { display: none; }
    button { min-height: 40px; min-width: 88px; max-width: 100%; padding: 8px 16px; }
  </style>
</head>
<body>
  <header><span>Clean App</span></header>
  <main>
    <h1>Responsive Dashboard</h1>
    <p>Visit <a href="/docs">documentation</a> for setup instructions.</p>
    <div class="feature-card">
      <button id="healthy-cta">Run Check</button>
    </div>
    <div class="bottom-fold-spacer"></div>
    <button id="scrollable-fold-btn">Scrollable CTA Near Initial Fold</button>
    <div class="hidden-modal">
      <img src="/deferred-hidden.png" alt="Deferred modal illustration" width="100" height="80" />
    </div>
  </main>
  <div class="cookie-footer"><span>Cookie preferences</span></div>
</body>
</html>`);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const browser = await launchBrowser();

      try {
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${port}`, { waitUntil: 'load' });
        const violations = await auditPageLayoutGeometry(page);
        await page.close();
        assert.deepEqual(violations, []);
      } finally {
        await browser.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }
);
