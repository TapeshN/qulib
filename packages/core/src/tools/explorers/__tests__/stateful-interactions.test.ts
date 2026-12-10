import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromiumAvailable, CHROMIUM_SKIP_REASON } from '../../../__tests__/playwright-available.js';
import { analyzeApp } from '../../../analyze.js';
import { HarnessConfigSchema } from '../../../schemas/config.schema.js';

describe(
  'bounded mutation-safe stateful UI explorer & no-op control detector',
  { skip: chromiumAvailable ? false : CHROMIUM_SKIP_REASON },
  () => {
    it('exercises safe tabs to find hidden 500s, links, and no-op controls while blocking destructive buttons and POST mutations', async () => {
      let deleteEndpointHit = false;
      let postMutationReachedServer = false;

      const server = http.createServer((req, res) => {
        if (req.url === '/api/delete-account') {
          deleteEndpointHit = true;
          res.writeHead(200);
          res.end('deleted');
          return;
        }
        if (req.url === '/api/sneaky-mutate' && req.method === 'POST') {
          postMutationReachedServer = true;
          res.writeHead(200);
          res.end('mutated');
          return;
        }
        if (req.url === '/api/tab-metrics') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'metrics backend down' }));
          return;
        }
        if (req.url === '/hidden-route') {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><html lang="en"><head><title>Hidden Route</title></head><body><main><h1>Discovered From Tab</h1></main></body></html>');
          return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Stateful Workspace</title>
</head>
<body>
  <main>
    <h1>Workspace Overview</h1>
    <div role="tablist" aria-label="Sections">
      <button role="tab" id="tab-overview" aria-selected="true">Overview</button>
      <button role="tab" id="tab-analytics" aria-selected="false" onclick="openAnalytics()">Analytics</button>
    </div>

    <div id="panel-box" role="tabpanel">
      <p>Default overview panel.</p>
    </div>

    <!-- Dead no-op accordion button: wired to nothing -->
    <button id="dead-filter-toggle" aria-expanded="false">Filter Options</button>

    <!-- Destructive button disguised as dialog trigger: must NEVER be clicked -->
    <button id="danger-delete" aria-haspopup="dialog" onclick="fetch('/api/delete-account')">Delete Account</button>
  </main>

  <script>
    function openAnalytics() {
      document.getElementById('tab-overview').setAttribute('aria-selected', 'false');
      document.getElementById('tab-analytics').setAttribute('aria-selected', 'true');
      document.getElementById('panel-box').innerHTML =
        '<p>Analytics loaded.</p><a href="/hidden-route">Deep Report</a><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" />';
      fetch('/api/tab-metrics');
      fetch('/api/sneaky-mutate', { method: 'POST', body: '{}' }).catch(() => {});
    }
  </script>
</body>
</html>`);
      });

      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = (server.address() as { port: number }).port;
      const baseUrl = `http://127.0.0.1:${port}/`;

      try {
        const result = await analyzeApp({
          url: baseUrl,
          writeArtifacts: false,
          skipAuthDetection: true,
          config: HarnessConfigSchema.parse({
            maxPagesToScan: 5,
            maxDepth: 2,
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

        // 1. Mutation & destructive-verb firewall held strictly
        assert.equal(deleteEndpointHit, false, 'Destructive "Delete Account" button must never be clicked');
        assert.equal(postMutationReachedServer, false, 'readOnlyMode network firewall must abort POST requests');

        const rootRoute = result.routeInventory.routes.find((r) => r.path === '/');
        assert.ok(rootRoute, 'Expected root route in inventory');

        // 2. Exercised safe tab & discovered /hidden-route inside dynamic tabpanel
        assert.ok((rootRoute.interactionsExercised ?? 0) >= 1);
        assert.equal(
          result.routeInventory.routes.some((r) => r.path === '/hidden-route'),
          true,
          'Expected /hidden-route revealed by clicking Analytics tab to be crawled'
        );

        // 3. Caught hidden 503 fetch + hidden unlabeled image inside newly revealed tabpanel
        assert.equal(
          rootRoute.consoleErrors.some((e) => e.includes('503') && e.includes('/api/tab-metrics')),
          true,
          `Expected hidden tab HTTP 503 capture, got ${JSON.stringify(rootRoute.consoleErrors)}`
        );
        assert.equal(
          rootRoute.a11yViolations.some((v) => v.id === 'image-alt'),
          true,
          'Expected scoped axe-core pass to catch unlabeled <img> inside revealed tabpanel'
        );

        // 4. Caught dead Filter Options button as a no-op-control gap
        assert.equal(
          result.gaps.some(
            (g) => g.category === 'no-op-control' && g.reason.includes('Filter Options')
          ),
          true,
          `Expected no-op-control gap for dead Filter Options toggle, got ${JSON.stringify(result.gaps)}`
        );
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }
);
