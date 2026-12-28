/**
 * detect_auth / explore_auth walk DOM collections a scanned page controls. Every inspected control
 * counts toward a fixed budget, and the whole operation races an overall deadline that closes the
 * browser.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { detectAuth } from '../detect.js';
import { exploreAuth } from '../explore.js';
import { authOperationBudgetMs, withBrowserDeadline } from '../operation-deadline.js';

const POLICY = { allowPrivateTargets: true };

async function serve(body: string): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><html><body>${body}</body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/login`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

describe('auth tool control budgets', () => {
  it('detect_auth returns promptly on a page with many empty and overlong buttons', async () => {
    const body =
      '<h1>Sign in</h1>' +
      '<button></button>'.repeat(6000) +
      `<button>${'x'.repeat(200)}</button>`.repeat(300);
    const srv = await serve(body);
    try {
      const t0 = performance.now();
      const res = await detectAuth(srv.url, 5000, undefined, POLICY);
      const ms = performance.now() - t0;
      assert.ok(ms < 10_000, `detect_auth took ${ms.toFixed(0)}ms`);
      assert.equal(res.authOptions?.filter((o) => o.type === 'form-login').length ?? 0, 0);
    } finally {
      await srv.close();
    }
  });

  it('detect_auth still reveals a click-to-reveal form on a small login page', async () => {
    const body = `<h1>Sign in</h1>
      <button id="reveal" onclick="document.getElementById('f').style.display='block'">Use email</button>
      <form id="f" style="display:none"><input type="email" name="email"><input type="password" name="password"><button type="submit">Sign in</button></form>`;
    const srv = await serve(body);
    try {
      const res = await detectAuth(srv.url, 5000, undefined, POLICY);
      assert.ok(
        (res.authOptions ?? []).some((o) => o.type === 'form-login' && /email/i.test(o.label)),
        JSON.stringify(res.authOptions)
      );
    } finally {
      await srv.close();
    }
  });

  it('explore_auth returns a bounded label set for a page with many SSO-like controls', async () => {
    const body =
      '<h1>Sign in</h1>' +
      Array.from({ length: 1500 }, (_, i) => `<button>Continue with Corp${i} SSO</button>`).join('');
    const srv = await serve(body);
    try {
      const res = await exploreAuth(srv.url, 5000, undefined, POLICY);
      assert.ok(res.unrecognizedButtons.length <= 100, `got ${res.unrecognizedButtons.length} labels`);
    } finally {
      await srv.close();
    }
  });

  it('withBrowserDeadline rejects and closes the browser when the work overruns', async () => {
    let closed = false;
    const browser = { close: async () => { closed = true; } };
    const t0 = performance.now();
    await assert.rejects(
      withBrowserDeadline(browser, 100, 'detect_auth', () => new Promise(() => {})),
      /overall 100ms deadline/
    );
    assert.ok(performance.now() - t0 < 2_000);
    assert.equal(closed, true);
    assert.ok(authOperationBudgetMs(15_000) <= 300_000 && authOperationBudgetMs(15_000) >= 15_000);
  });
});
