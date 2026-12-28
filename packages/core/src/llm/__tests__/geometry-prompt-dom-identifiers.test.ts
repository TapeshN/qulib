import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromiumAvailable, CHROMIUM_SKIP_REASON } from '../../__tests__/playwright-available.js';
import { launchBrowser } from '../../tools/explorers/browser.js';
import { auditPageLayoutGeometry } from '../../tools/explorers/layout-geometry.js';
import { analyzeGaps } from '../../tools/scoring/gaps.js';
import { buildGapPrompt } from '../context-builder.js';
import { HarnessConfigSchema } from '../../schemas/config.schema.js';
import type { Gap } from '../../schemas/gap-analysis.schema.js';
import type { RouteInventory } from '../../schemas/route-inventory.schema.js';

/**
 * Geometry findings quote page-controlled element ids, test ids, class names and image sources. A
 * session value the crawl never registered as taint (a short lowercase value under a generic
 * storage key, or one past the 64-entry localStorage scan) can be reflected there, and nothing
 * downstream can recognise it. The cloud prompt therefore never carries DOM identifiers from a
 * geometry finding: only qulib's own kind, viewport and measurements.
 */

const SESSION_VALUE = 'abcdefghijk';

function geometryGap(reason: string): Gap {
  return {
    id: 'g1',
    path: '/account',
    severity: 'high',
    category: 'layout-geometry',
    reason,
  };
}

describe('geometry gap reasons in LLM prompts carry no DOM identifiers', () => {
  it('omits test ids, element ids, class names and image sources from the prompt', () => {
    const prompt = buildGapPrompt(
      [
        geometryGap(
          `Layout geometry [sticky-overlap] (mobile-390x844): Fixed/sticky element div#${SESSION_VALUE} occludes interactive control button[data-testid="${SESSION_VALUE}"]`
        ),
        geometryGap(
          `Layout geometry [undersized-touch-target] (mobile-390x844): Button target button.${SESSION_VALUE}.cta measures 10x10px (< 24x24px WCAG 2.2 AA minimum)`
        ),
        geometryGap(
          `Layout geometry [broken-media] (desktop-1440x900): Image loaded with 0x0 natural dimensions (src="/img/${SESSION_VALUE}.png")`
        ),
        geometryGap(
          `Layout geometry [container-overflow] (desktop-1440x900): Control a#x ${SESSION_VALUE} overflows container div by 12px`
        ),
      ],
      10
    );
    assert.ok(!prompt.includes(SESSION_VALUE), `prompt carries a DOM-reflected value:\n${prompt}`);
    assert.match(prompt, /Layout geometry \[sticky-overlap\] \(mobile-390x844\)/);
    assert.match(prompt, /10x10px/);
  });

  it(
    'a value reflected into a layout-violating control never reaches the prompt (live geometry audit)',
    { skip: chromiumAvailable ? false : CHROMIUM_SKIP_REASON },
    async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        // 70 storage entries: the session value sits past the 64-entry scan, under a generic key.
        res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
          <body>
            <script>
              for (let i = 0; i < 70; i++) localStorage.setItem('pref' + i, 'v' + i);
              localStorage.setItem('visitor', '${SESSION_VALUE}');
            </script>
            <button data-testid="${SESSION_VALUE}" style="width:10px;height:10px;padding:0;border:0">x</button>
            <button id="${SESSION_VALUE}" style="width:12px;height:12px;padding:0;border:0">y</button>
          </body></html>`);
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const port = (server.address() as AddressInfo).port;
      const browser = await launchBrowser();
      try {
        const page = await browser.newPage();
        await page.goto(`http://127.0.0.1:${port}/`);
        const layoutViolations = await auditPageLayoutGeometry(page);
        assert.ok(
          layoutViolations.some((v) => v.detail.includes(SESSION_VALUE)),
          'fixture precondition: the geometry audit quotes the reflected identifier'
        );
        const routes: RouteInventory = {
          scannedAt: new Date().toISOString(),
          baseUrl: `http://127.0.0.1:${port}/`,
          routes: [
            {
              path: '/',
              pageTitle: '',
              links: [],
              formCount: 0,
              buttonLabels: [],
              consoleErrors: [],
              brokenLinks: [],
              a11yViolations: [],
              statusCode: 200,
              layoutViolations,
            },
          ],
          pagesSkipped: 0,
          budgetExceeded: false,
        };
        const config = HarnessConfigSchema.parse({
          maxPagesToScan: 1,
          maxDepth: 1,
          minPagesForConfidence: 1,
          timeoutMs: 10000,
          retryCount: 0,
          llmTokenBudget: 1024,
          testGenerationLimit: 5,
          enableLlmScenarios: true,
          readOnlyMode: true,
          requireHumanReview: false,
          failOnConsoleError: false,
          explorer: 'playwright',
          defaultAdapter: 'playwright',
          adapters: ['playwright'],
        });
        const { gaps } = analyzeGaps(routes, null, 'url-only', config);
        const prompt = buildGapPrompt(gaps, 50);
        assert.ok(prompt.includes('layout-geometry'), 'the geometry gap is part of the prompt');
        assert.ok(!prompt.includes(SESSION_VALUE), `prompt carries the reflected value:\n${prompt}`);
      } finally {
        await browser.close();
        await new Promise<void>((r) => server.close(() => r()));
      }
    }
  );
});
