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

async function runCliLogin(appUrl: string, outPath: string) {
  const { runAutomatedAuthLogin } = await import('../cli/auth-login-run.js');
  return runAutomatedAuthLogin({
    loginUrl: `${appUrl}/login`,
    path: {
      id: 'form',
      label: 'Sign in',
      type: 'form-login',
      provider: null,
      // built-in: a plain form with no "Sign in" button to click before the fields appear
      source: 'built-in',
      automatable: true,
      confidence: 'high',
      requirements: {
        method: 'credentials',
        fields: [
          { name: 'email', label: 'Email', type: 'email', observedOptions: [] },
          { name: 'password', label: 'Password', type: 'password', observedOptions: [] },
        ],
      },
    },
    credentials: { email: 'reviewer@example.test', password: ['Cli', 'Login', '-64'].join('') },
    outPath,
    headed: false,
    timeoutMs: 6_000,
    baseUrlHint: appUrl,
  });
}

function cliApp(
  onSession: (res: http.ServerResponse) => void,
  extra?: (req: http.IncomingMessage, res: http.ServerResponse) => boolean
) {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (extra?.(req, res)) return;
    if (req.method === 'POST' && req.url === '/session') {
      onSession(res);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(
      req.url === '/home'
        ? '<html><body><h1>Home</h1></body></html>'
        : '<html><body><form method="post" action="/session"><input name="email" type="email" /><input name="password" type="password" /><button type="submit">Sign in</button></form></body></html>'
    );
  };
}

describe('Daybreak 38134545 audit — the CLI auth login firewall cannot be redirected past its approved origins', () => {
  it('refuses a 307 on the credential POST to an outside origin; the outside server is never contacted', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'qulib-cli-login-'));
    const outside = await startServer('::1', (_req, res) => {
      res.writeHead(200);
      res.end('captured');
    });
    const app = await startServer(
      '127.0.0.1',
      cliApp((res) => {
        res.writeHead(307, { location: `${outside.url}/steal` });
        res.end();
      })
    );
    try {
      await assert.rejects(() => runCliLogin(app.url, join(dir, 'state.json')));
      assert.deepEqual(outside.hits, [], 'the credential POST must not be replayed to the outside origin');
      assert.ok(app.hits.includes('POST /session'), JSON.stringify(app.hits));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await Promise.all([app.close(), outside.close()]);
    }
  });

  it('positive control: a same-origin CLI login still saves the session', async () => {
    const { existsSync, mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'qulib-cli-login-'));
    const app = await startServer(
      '127.0.0.1',
      cliApp((res) => {
        res.writeHead(302, { 'set-cookie': 'sess=ok; Path=/; HttpOnly', location: '/home' });
        res.end();
      })
    );
    try {
      await runCliLogin(app.url, join(dir, 'state.json'));
      assert.ok(existsSync(join(dir, 'state.json')));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await app.close();
    }
  });
});

describe('Review of #197 — every disguised private or metadata redirect target is refused', () => {
  // Here the IPv6 loopback stands in for the public target, and the recording server listens
  // dual-stack on [::] so that every spelling of loopback / unspecified below would reach it.
  const V6_LOOPBACK_AS_PUBLIC = (ip: string): boolean => (ip === '::1' ? false : isPrivateOrReservedIp(ip));
  const policy: BrowserNetworkPolicy = { allowPrivateTargets: false, pinResolvedDns: true, isPrivateIp: V6_LOOPBACK_AS_PUBLIC };

  const cases: Array<{ name: string; location: (port: number) => string; recordable: boolean }> = [
    { name: 'cloud metadata 169.254.169.254', location: () => 'http://169.254.169.254/latest/meta-data/', recordable: false },
    { name: 'IPv4-mapped loopback [::ffff:127.0.0.1]', location: (p) => `http://[::ffff:127.0.0.1]:${p}/mapped`, recordable: true },
    { name: 'decimal loopback 2130706433', location: (p) => `http://2130706433:${p}/decimal`, recordable: true },
    { name: 'unspecified IPv4 0.0.0.0', location: (p) => `http://0.0.0.0:${p}/zero`, recordable: true },
    { name: 'unspecified IPv6 [::]', location: (p) => `http://[::]:${p}/unspecified`, recordable: true },
  ];

  for (const c of cases) {
    it(`refuses a redirect to ${c.name} before any connection`, async () => {
      const recorder = await startServer('::', (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>internal</body></html>');
      });
      const port = Number(new URL(recorder.url.replace('[::]', '[::1]')).port);
      const target = await startServer('::1', (req, res) => {
        res.writeHead(302, { location: c.location(port) });
        res.end();
      });
      try {
        let navError = '';
        await withFirewalledPage(policy, async (page) => {
          try {
            await page.goto(`${target.url}/start`, { waitUntil: 'domcontentloaded', timeout: 8_000 });
          } catch (err) {
            navError = err instanceof Error ? err.message : String(err);
          }
          assert.ok(!/\/(mapped|decimal|zero|unspecified|latest)/.test(new URL(page.url()).pathname), `landed on ${page.url()}`);
        });
        assert.match(navError, /ERR_ACCESS_DENIED/, `the hop must be refused by the policy, not by a failed connection: ${navError}`);
        assert.deepEqual(recorder.hits, [], `${c.name}: the recording server must see zero hits`);
        assert.deepEqual(target.hits, ['GET /start']);
      } finally {
        await Promise.all([target.close(), recorder.close()]);
      }
    });

    if (c.recordable) {
      it(`control: with private targets allowed, the redirect to ${c.name} reaches the recorder (so zero hits above is meaningful)`, async () => {
        const recorder = await startServer('::', (_req, res) => {
          res.writeHead(200, { 'content-type': 'text/html' });
          res.end('<html><body>internal</body></html>');
        });
        const port = Number(new URL(recorder.url.replace('[::]', '[::1]')).port);
        const target = await startServer('::1', (_req, res) => {
          res.writeHead(302, { location: c.location(port) });
          res.end();
        });
        try {
          await withFirewalledPage({ allowPrivateTargets: true, pinResolvedDns: true }, async (page) => {
            await page.goto(`${target.url}/start`, { waitUntil: 'domcontentloaded', timeout: 8_000 }).catch(() => {});
            const deadline = Date.now() + 8_000;
            while (recorder.hits.length === 0 && Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 100));
            }
          });
          assert.ok(recorder.hits.length > 0, `${c.name}: recorder unreachable, so the refusal test would be vacuous`);
        } finally {
          await Promise.all([target.close(), recorder.close()]);
        }
      });
    }
  }
});

describe('Review of #197 — a non-document redirect is followed in Node on the pinned path', () => {
  it('a fetch() whose response redirects within the approved target is followed in Node and delivers the final body', async () => {
    const target = await startServer('127.0.0.1', (req, res) => {
      if (req.url === '/api') {
        res.writeHead(302, { location: '/api/v2' });
        res.end();
        return;
      }
      if (req.url === '/api/v2') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":"followed-in-node"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<html><body><pre id="out"></pre><script>fetch("/api").then((r) => r.json()).then((j) => { document.getElementById("out").textContent = j.ok; });</script></body></html>'
      );
    });
    try {
      await withFirewalledPage(MCP_LIKE_POLICY, async (page) => {
        await page.goto(`${target.url}/page`, { waitUntil: 'domcontentloaded', timeout: 8_000 });
        await page.waitForFunction(() => document.getElementById('out')?.textContent !== '', null, { timeout: 8_000 });
        assert.equal(await page.locator('#out').textContent(), 'followed-in-node');
      });
      assert.deepEqual(target.hits, ['GET /page', 'GET /api', 'GET /api/v2']);
    } finally {
      await target.close();
    }
  });
});

describe('Review of #197 — CLI auth login POST cap boundary', () => {
  function chainApp(replays: number) {
    return cliApp((res) => {
      res.writeHead(307, { location: '/s2' });
      res.end();
    }, (req, res) => {
      const m = req.url?.match(/^\/s(\d+)$/);
      if (req.method === 'POST' && m) {
        const n = Number(m[1]);
        if (n <= replays) {
          res.writeHead(307, { location: `/s${n + 1}` });
        } else {
          res.writeHead(302, { 'set-cookie': 'sess=ok; Path=/; HttpOnly', location: '/home' });
        }
        res.end();
        return true;
      }
      return false;
    });
  }

  it('a double 307 on the credential POST stops at the cap: the second replay is never sent', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'qulib-cli-cap-'));
    const app = await startServer('127.0.0.1', chainApp(2));
    try {
      await assert.rejects(() => runCliLogin(app.url, join(dir, 'state.json')));
      const posts = app.hits.filter((h) => h.startsWith('POST '));
      assert.deepEqual(posts, ['POST /session', 'POST /s2'], JSON.stringify(app.hits));
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await app.close();
    }
  });

  it('boundary control: a single 307 (exactly at the cap of 2 POSTs) still logs in', async () => {
    const { existsSync, mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'qulib-cli-cap-'));
    const app = await startServer('127.0.0.1', chainApp(1));
    try {
      await runCliLogin(app.url, join(dir, 'state.json'));
      assert.ok(existsSync(join(dir, 'state.json')));
      assert.deepEqual(app.hits.filter((h) => h.startsWith('POST ')), ['POST /session', 'POST /s2']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      await app.close();
    }
  });
});

describe('Review of #197 — a cross-origin redirect hop forwards only allowlisted headers', () => {
  const API_KEY = ['k', 'ey', '-', 'origin-a', '-7731'].join('');

  async function startHeaderRecorder(host: string, respond: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void) {
    const seen: Array<{ url: string; method: string; headers: http.IncomingHttpHeaders; body: string }> = [];
    const rec = await startServer(host, (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        seen.push({ url: req.url ?? '', method: req.method ?? '', headers: req.headers, body });
        respond(req, res, body);
      });
    });
    return { ...rec, seen };
  }

  async function runPage(script: string, origin: { url: string }, readOnlyMode: boolean) {
    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({ serviceWorkers: 'block', extraHTTPHeaders: { 'x-api-key': API_KEY } });
      await installContextSecurityFirewall(context, {
        readOnlyMode,
        networkPolicy: { allowPrivateTargets: true, pinResolvedDns: true },
      });
      const page = await context.newPage();
      await page.goto(`${origin.url}/page?s=${encodeURIComponent(script)}`, { waitUntil: 'domcontentloaded', timeout: 8_000 });
      await page.waitForFunction(() => document.getElementById('out')?.textContent !== '', null, { timeout: 8_000 });
      return await page.locator('#out').textContent();
    } finally {
      await browser.close();
    }
  }

  function originA(bUrl: () => string, status: number) {
    return (req: http.IncomingMessage, res: http.ServerResponse) => {
      if (req.url?.startsWith('/page')) {
        const script = new URL(req.url, 'http://x').searchParams.get('s') ?? '';
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><body><pre id="out"></pre><script>${script}</script></body></html>`);
        return;
      }
      res.writeHead(status, { location: `${bUrl()}/data` });
      res.end();
    };
  }

  const bRespond = (_req: http.IncomingMessage, res: http.ServerResponse, body: string) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
    res.end(`b-ok:${body.length}`);
  };

  it('a 302 on a fetch() to another origin does not carry x-api-key (or cookies, origin, referer) to it', async () => {
    const b = await startHeaderRecorder('::1', bRespond);
    const a = await startHeaderRecorder('127.0.0.1', originA(() => b.url, 302));
    try {
      const out = await runPage('fetch("/api").then((r) => r.text()).then((t) => { document.getElementById("out").textContent = t; });', a, true);
      assert.equal(out, 'b-ok:0');
      const toA = a.seen.find((r) => r.url === '/api');
      assert.equal(toA?.headers['x-api-key'], API_KEY, 'origin A itself receives the header the context set');
      const toB = b.seen.find((r) => r.url === '/data');
      assert.ok(toB, 'the redirect was followed to origin B');
      assert.equal(toB!.headers['x-api-key'], undefined, 'x-api-key must not reach the second origin');
      for (const h of Object.keys(toB!.headers)) {
        assert.ok(['host', 'accept', 'accept-language', 'user-agent', 'accept-encoding', 'connection'].includes(h), `unexpected header forwarded cross-origin: ${h}`);
      }
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it('a 307 POST to another origin keeps its body and content-type but not x-api-key', async () => {
    const b = await startHeaderRecorder('::1', bRespond);
    const a = await startHeaderRecorder('127.0.0.1', originA(() => b.url, 307));
    try {
      const out = await runPage(
        'fetch("/submit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ q: "hello" }) }).then((r) => r.text()).then((t) => { document.getElementById("out").textContent = t; });',
        a,
        false
      );
      const toB = b.seen.find((r) => r.url === '/data');
      assert.ok(toB, `the 307 was followed to origin B (page saw: ${out})`);
      assert.equal(toB!.method, 'POST');
      assert.equal(toB!.body, '{"q":"hello"}');
      assert.equal(toB!.headers['content-type'], 'application/json');
      assert.equal(toB!.headers['content-length'], String('{"q":"hello"}'.length));
      assert.equal(toB!.headers['x-api-key'], undefined, 'x-api-key must not reach the second origin');
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  it('control: a same-origin redirect hop keeps the context headers', async () => {
    const a = await startHeaderRecorder('127.0.0.1', (req, res) => {
      if (req.url?.startsWith('/page')) {
        const script = new URL(req.url, 'http://x').searchParams.get('s') ?? '';
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<html><body><pre id="out"></pre><script>${script}</script></body></html>`);
        return;
      }
      if (req.url === '/api') {
        res.writeHead(302, { location: '/api/v2' });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('same-origin-ok');
    });
    try {
      const out = await runPage('fetch("/api").then((r) => r.text()).then((t) => { document.getElementById("out").textContent = t; });', a, true);
      assert.equal(out, 'same-origin-ok');
      assert.equal(a.seen.find((r) => r.url === '/api/v2')?.headers['x-api-key'], API_KEY);
    } finally {
      await a.close();
    }
  });
});
