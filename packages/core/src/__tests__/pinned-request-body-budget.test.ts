/**
 * Read-only browsing permits OPTIONS. A request body handed to the pinned proxy is capped and
 * reserved against the per-context byte budget before the request queues for a proxy slot.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createPinnedProxyBudget,
  installContextSecurityFirewall,
  MAX_PINNED_REQUEST_BODY_BYTES,
} from '../security/network-policy.js';
import { launchBrowser } from '../tools/explorers/browser.js';

async function withSite(
  fn: (origin: string, seen: Array<{ method: string; bytes: number }>) => Promise<void>
): Promise<void> {
  const seen: Array<{ method: string; bytes: number }> = [];
  const server = http.createServer((req, res) => {
    let bytes = 0;
    req.on('data', (c: Buffer) => (bytes += c.length));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', bytes });
      if (req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>t</title>');
        return;
      }
      res.writeHead(204, { 'access-control-allow-origin': '*' });
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  try {
    await fn(`http://127.0.0.1:${port}`, seen);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function fetchStatus(page: import('@playwright/test').Page, body: number): Promise<string> {
  return (await page.evaluate(async (size) => {
    try {
      const r = await fetch('/opt', { method: 'OPTIONS', ...(size > 0 ? { body: 'a'.repeat(size) } : {}) });
      return `status:${r.status}`;
    } catch (e) {
      return `error:${String(e)}`;
    }
  }, body)) as string;
}

describe('pinned proxy request-body budget', () => {
  it('rejects an oversized OPTIONS body before it reaches the proxy, keeps small OPTIONS working', async () => {
    await withSite(async (origin, seen) => {
      const browser = await launchBrowser({});
      try {
        const context = await browser.newContext();
        const budget = createPinnedProxyBudget();
        await installContextSecurityFirewall(context, {
          readOnlyMode: true,
          networkPolicy: { allowPrivateTargets: true },
          proxyBudget: budget,
        });
        const page = await context.newPage();
        await page.goto(`${origin}/`);

        assert.equal(await fetchStatus(page, 0), 'status:204');
        const big = await fetchStatus(page, MAX_PINNED_REQUEST_BODY_BYTES + 1024);
        assert.match(big, /^error:/);
        assert.equal(
          seen.some((s) => s.method === 'OPTIONS' && s.bytes > MAX_PINNED_REQUEST_BODY_BYTES),
          false,
          'oversized OPTIONS body never forwarded'
        );
        assert.equal(budget.inFlightBytes, 0, 'reserved request-body bytes are released');
      } finally {
        await browser.close();
      }
    });
  });

  it('reserves request-body bytes against the aggregate budget', async () => {
    await withSite(async (origin) => {
      const browser = await launchBrowser({});
      try {
        const context = await browser.newContext();
        // Aggregate budget smaller than one bounded body: the request must be refused.
        const budget = createPinnedProxyBudget(16, 64 * 1024);
        await installContextSecurityFirewall(context, {
          readOnlyMode: true,
          networkPolicy: { allowPrivateTargets: true },
          proxyBudget: budget,
        });
        const page = await context.newPage();
        await page.goto(`${origin}/`);
        assert.match(await fetchStatus(page, 128 * 1024), /^error:/);
        assert.equal(await fetchStatus(page, 0), 'status:204');
        assert.equal(budget.inFlightBytes, 0);
      } finally {
        await browser.close();
      }
    });
  });
});
