import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  installContextSecurityFirewall,
  isPrivateOrReservedIp,
  type BrowserNetworkPolicy,
} from '../security/network-policy.js';
import { launchBrowser } from '../tools/explorers/browser.js';

/**
 * Daybreak scan 38134545 (0.16.0 @ 6dba3bd6), HIGH: "Redirect from a public IP bypasses MCP
 * browser network restrictions". installContextSecurityFirewall only used the pinned transport
 * for non-IP hostnames; an IP-literal request went to route.continue(), Chromium followed the
 * 3xx itself and the hop never met the private-target / allowlist policy.
 *
 * A "public" IP literal is simulated with the policy's isPrivateIp seam: 127.0.0.1 is classified
 * public, everything else keeps the real classification. The private recording server listens on
 * the IPv6 loopback [::1], which stays private.
 */

interface Recorder {
  url: string;
  hits: string[];
  close: () => Promise<void>;
}

async function startServer(host: string, handler: http.RequestListener, hits: string[] = []): Promise<Recorder> {
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: host.includes(':') ? `http://[${host}]:${port}` : `http://${host}:${port}`,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const LOOPBACK_V4_AS_PUBLIC = (ip: string): boolean => (ip === '127.0.0.1' ? false : isPrivateOrReservedIp(ip));

const MCP_LIKE_POLICY: BrowserNetworkPolicy = {
  allowPrivateTargets: false,
  pinResolvedDns: true,
  isPrivateIp: LOOPBACK_V4_AS_PUBLIC,
};

async function startPrivateRecorder(): Promise<Recorder> {
  return startServer('::1', (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><body><h1 id="internal">internal-metadata</h1></body></html>');
  });
}

/** "Public" IP-literal target: `/start` redirects with `status` to `location`; `/page` loads subresources that redirect. */
async function startPublicTarget(status: number, location: () => string): Promise<Recorder> {
  return startServer('127.0.0.1', (req, res) => {
    if (req.url === '/start' || req.url === '/pix' || req.url === '/api') {
      res.writeHead(status, { location: location() });
      res.end();
      return;
    }
    if (req.url === '/page') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<html><body><h1 id="page">public page</h1><img src="/pix"><script>fetch("/api").catch(() => {});</script></body></html>'
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

async function withFirewalledPage<T>(
  policy: BrowserNetworkPolicy,
  fn: (page: import('@playwright/test').Page) => Promise<T>
): Promise<T> {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    await installContextSecurityFirewall(context, { readOnlyMode: true, networkPolicy: policy });
    const page = await context.newPage();
    return await fn(page);
  } finally {
    await browser.close();
  }
}

describe('Daybreak 38134545 — an IP-literal target cannot redirect the browser past the network policy', () => {
  for (const status of [302, 307] as const) {
    it(`refuses a ${status} from a public IP-literal target to a private address; the private server is never contacted`, async () => {
      const internal = await startPrivateRecorder();
      const target = await startPublicTarget(status, () => `${internal.url}/latest/meta-data/`);
      try {
        await withFirewalledPage(MCP_LIKE_POLICY, async (page) => {
          let landed = '';
          try {
            await page.goto(`${target.url}/start`, { waitUntil: 'domcontentloaded', timeout: 8_000 });
            landed = page.url();
          } catch {
            landed = '(navigation refused)';
          }
          assert.ok(!landed.startsWith(internal.url), `browser landed on the private target: ${landed}`);
        });
        assert.deepEqual(internal.hits, [], 'the private server must never be contacted');
        assert.deepEqual(target.hits, ['GET /start'], 'the public target itself is reached');
      } finally {
        await Promise.all([target.close(), internal.close()]);
      }
    });
  }

  it('refuses redirects on subresource and fetch requests from a public IP-literal page too', async () => {
    const internal = await startPrivateRecorder();
    const target = await startPublicTarget(307, () => `${internal.url}/latest/meta-data/`);
    try {
      await withFirewalledPage(MCP_LIKE_POLICY, async (page) => {
        await page.goto(`${target.url}/page`, { waitUntil: 'load', timeout: 8_000 });
        await page.waitForLoadState('networkidle', { timeout: 3_000 }).catch(() => {});
        assert.equal(await page.locator('#page').textContent(), 'public page');
      });
      assert.ok(target.hits.includes('GET /pix') && target.hits.includes('GET /api'), JSON.stringify(target.hits));
      assert.deepEqual(internal.hits, [], 'no subresource or fetch may follow a redirect to the private server');
    } finally {
      await Promise.all([target.close(), internal.close()]);
    }
  });

  it('refuses a redirect from an allowlisted IP-literal origin to an origin outside QULIB_ALLOWED_TARGET_ORIGINS', async () => {
    const outside = await startServer('127.0.0.1', (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>outside</body></html>');
    });
    const target = await startPublicTarget(302, () => `${outside.url}/x`);
    try {
      await withFirewalledPage(
        { allowPrivateTargets: true, pinResolvedDns: true, allowedTargetOrigins: [target.url] },
        async (page) => {
          await page.goto(`${target.url}/start`, { waitUntil: 'domcontentloaded', timeout: 8_000 }).catch(() => {});
          assert.ok(!page.url().startsWith(outside.url), `browser landed outside the allowlist: ${page.url()}`);
        }
      );
      assert.deepEqual(outside.hits, [], 'the non-allowlisted origin must never be contacted');
    } finally {
      await Promise.all([target.close(), outside.close()]);
    }
  });

  it('positive control: with private targets allowed, an IP-literal redirect to a private target still works', async () => {
    const internal = await startPrivateRecorder();
    const target = await startPublicTarget(302, () => `${internal.url}/dashboard`);
    try {
      await withFirewalledPage({ allowPrivateTargets: true, pinResolvedDns: true }, async (page) => {
        await page.goto(`${target.url}/start`, { waitUntil: 'domcontentloaded', timeout: 8_000 });
        await page.waitForURL(`${internal.url}/dashboard`, { timeout: 8_000 });
        assert.equal(await page.locator('#internal').textContent(), 'internal-metadata');
      });
      assert.ok(internal.hits.includes('GET /dashboard'), JSON.stringify(internal.hits));
    } finally {
      await Promise.all([target.close(), internal.close()]);
    }
  });

  it('positive control: a private IP-literal target loads directly when private targets are allowed', async () => {
    const internal = await startPrivateRecorder();
    try {
      await withFirewalledPage({ allowPrivateTargets: true }, async (page) => {
        await page.goto(`${internal.url}/home`, { waitUntil: 'domcontentloaded', timeout: 8_000 });
        assert.equal(await page.locator('#internal').textContent(), 'internal-metadata');
      });
      assert.deepEqual(internal.hits, ['GET /home']);
    } finally {
      await internal.close();
    }
  });
});
