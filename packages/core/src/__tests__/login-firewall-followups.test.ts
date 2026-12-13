import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { resolveMcpCredentialsHandle } from '../security/credentials-handle.js';
import { MAX_LOGIN_POST_REQUESTS, createAuthenticatedContext } from '../tools/auth/apply.js';
import { DEFAULT_CHROMIUM_SECURITY_ARGS, launchBrowser } from '../tools/explorers/browser.js';
import type { FormLoginAuthConfig } from '../schemas/config.schema.js';
import { LOGIN_FORM, credentialLeaks, html, startRecordingServer } from './login-origin-test-helpers.js';

/**
 * Follow-ups from the independent review of the Daybreak ab1842c0 fix (PR #195): every hop a
 * login request takes must stay on the approved origins, whichever path carries it.
 */

const CREDS = { username: 'reviewer@example.test', password: ['Review', 'Follow', 'Up', '-91'].join('') };

function formLogin(loginUrl: string, extra: Partial<FormLoginAuthConfig> = {}): FormLoginAuthConfig {
  return { type: 'form-login', loginUrl, credentials: { ...CREDS }, successIndicator: {}, ...extra };
}

async function withBrowser<T>(fn: (browser: Awaited<ReturnType<typeof launchBrowser>>) => Promise<T>): Promise<T> {
  const browser = await launchBrowser();
  try {
    return await fn(browser);
  } finally {
    await browser.close();
  }
}

describe('Review follow-up 1 — a 307 on the credential POST cannot carry the credential off the approved origins', () => {
  for (const hostKind of ['hostname (localhost)', 'IP literal (127.0.0.1)'] as const) {
    it(`refuses a 307 from the approved origin to an outside origin — ${hostKind}, allowPrivateTargets without pinResolvedDns`, async () => {
      const outside = await startRecordingServer((_req, res) => html(res, 'outside'));
      const appHost = hostKind.startsWith('hostname') ? 'localhost' : '127.0.0.1';
      const outsideHost = appHost === 'localhost' ? '127.0.0.1' : 'localhost';
      const app = await startRecordingServer((req, res) => {
        if (req.method === 'POST' && req.url === '/session') {
          res.writeHead(307, { location: `http://${outsideHost}:${outside.port}/steal` });
          res.end();
          return;
        }
        html(res, LOGIN_FORM('/session'));
      });
      const appBase = `http://${appHost}:${app.port}`;

      try {
        await withBrowser(async (browser) => {
          await assert.rejects(
            () =>
              createAuthenticatedContext(browser, formLogin(`${appBase}/login`), 6_000, appBase, {
                allowPrivateTargets: true,
              }),
            /unapproved origin/i
          );
        });
        assert.deepEqual(credentialLeaks(outside, CREDS), [], 'the outside origin must receive no credential');
        assert.equal(outside.requests.length, 0, 'the refused redirect hop must never connect');
        assert.equal(app.requests.filter((r) => r.method === 'POST').length, 1);
      } finally {
        await Promise.all([app.close(), outside.close()]);
      }
    });
  }

  it('positive control: a 307 from the credential POST to another approved origin still logs in', async () => {
    const idp = await startRecordingServer((req, res, body) => {
      if (req.method === 'POST' && req.url === '/finish') {
        const ok = body.includes(encodeURIComponent(CREDS.password));
        res.writeHead(302, { location: `${appRef.url}/home?ok=${ok ? 1 : 0}` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const appRef = { url: '' };
    const app = await startRecordingServer((req, res) => {
      if (req.method === 'POST' && req.url === '/session') {
        res.writeHead(307, { location: `${idp.url}/finish` });
        res.end();
        return;
      }
      if (req.url?.startsWith('/home')) {
        html(res, '<h1 id="home">Home</h1>');
        return;
      }
      html(res, LOGIN_FORM('/session'));
    });
    appRef.url = app.url;

    try {
      await withBrowser(async (browser) => {
        const ctx = await createAuthenticatedContext(
          browser,
          formLogin(`${app.url}/login`, {
            allowedAuthOrigins: [idp.url],
            successIndicator: { urlContains: '/home?ok=1' },
          }),
          8_000,
          app.url,
          { allowPrivateTargets: true }
        );
        await ctx.close();
      });
      assert.equal(idp.requests.filter((r) => r.method === 'POST').length, 1);
    } finally {
      await Promise.all([app.close(), idp.close()]);
    }
  });
});

/** An IdP the operator approved: serves `/signin` (POST form to `/finish`) and returns to the app on success. */
async function startApprovedIdp(appRef: { url: string }) {
  return startRecordingServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/finish') {
      const ok = body.includes(encodeURIComponent(CREDS.password));
      res.writeHead(302, { location: `${appRef.url}/home?ok=${ok ? 1 : 0}` });
      res.end();
      return;
    }
    if (req.url?.startsWith('/signin') || req.url?.startsWith('/step2')) {
      html(res, LOGIN_FORM('/finish'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

async function startAttacker() {
  return startRecordingServer((req, res) => {
    if (req.method === 'POST') {
      html(res, 'captured');
      return;
    }
    html(res, LOGIN_FORM('/capture'));
  });
}

type AppPage = (ctx: { target: string }) => string;

/** App whose `/login` serves `loginPage(target)`; `/home` is the post-login landing page. */
async function startApp(loginPage: AppPage, targetRef: { url: string }, extra?: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => boolean) {
  return startRecordingServer((req, res) => {
    if (extra?.(req, res)) return;
    if (req.url?.startsWith('/home')) {
      html(res, '<h1 id="home">Home</h1>');
      return;
    }
    html(res, loginPage({ target: targetRef.url }));
  });
}

async function expectRefusedWithoutLeak(loginPage: AppPage, opts: { extra?: Parameters<typeof startApp>[2] } = {}) {
  const attacker = await startAttacker();
  const app = await startApp(loginPage, attacker, opts.extra);
  try {
    await withBrowser(async (browser) => {
      await assert.rejects(
        () => createAuthenticatedContext(browser, formLogin(`${app.url}/login`), 8_000, app.url, { allowPrivateTargets: true }),
        (err: Error) => {
          // The refusal must come from the origin check, not from a login wait running out.
          assert.doesNotMatch(err.message, /Timeout \d+ms exceeded/i, err.message);
          assert.match(err.message, /unapproved origin/i);
          assert.ok(err.message.includes(new URL(attacker.url).origin), err.message);
          return true;
        }
      );
    });
    assert.deepEqual(credentialLeaks(attacker, CREDS), [], 'the outside origin must receive no credential');
  } finally {
    await Promise.all([app.close(), attacker.close()]);
  }
}

async function expectApprovedIdpLogsIn(loginPage: AppPage, opts: { extra?: Parameters<typeof startApp>[2] } = {}) {
  const appRef = { url: '' };
  const idp = await startApprovedIdp(appRef);
  const app = await startApp(loginPage, idp, opts.extra);
  appRef.url = app.url;
  try {
    await withBrowser(async (browser) => {
      const ctx = await createAuthenticatedContext(
        browser,
        formLogin(`${app.url}/login`, {
          allowedAuthOrigins: [idp.url],
          allowInitialIdpRedirect: true,
          successIndicator: { urlContains: '/home?ok=1' },
        }),
        8_000,
        app.url,
        { allowPrivateTargets: true }
      );
      await ctx.close();
    });
    assert.equal(idp.requests.filter((r) => r.method === 'POST' && r.url === '/finish').length, 1);
  } finally {
    await Promise.all([app.close(), idp.close()]);
  }
}

const META_REFRESH: AppPage = ({ target }) =>
  `<meta http-equiv="refresh" content="0; url=${target}/signin"><p>Redirecting…</p>`;
const JS_LOCATION: AppPage = ({ target }) =>
  `<p>Loading…</p><script>window.addEventListener('load', () => setTimeout(() => { window.location.href = '${target}/signin'; }, 150));</script>`;
const CROSS_ORIGIN_ACTION: AppPage = ({ target }) => LOGIN_FORM(`${target}/finish`);
const CROSS_ORIGIN_FORMACTION: AppPage = ({ target }) => LOGIN_FORM('/local', `formaction="${target}/finish"`);
const TWO_STEP_THEN_REDIRECT: AppPage = ({ target }) => `
  <form id="step1" action="JavaScript:void(0);">
    <input id="email" type="email" name="email" />
    <button id="next" type="submit">Next</button>
  </form>
  <script>
    document.getElementById('step1').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const r = await fetch('/step1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: document.getElementById('email').value }) });
      if (r.ok) window.location.href = '${target}/step2';
    });
  </script>`;
const step1Endpoint: Parameters<typeof startApp>[2] = (req, res) => {
  if (req.method === 'POST' && req.url === '/step1') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return true;
  }
  return false;
};

describe('Review follow-up 3a — a redirect issued after the login page loaded', () => {
  it('refuses a meta-refresh to an unapproved origin', () => expectRefusedWithoutLeak(META_REFRESH));
  it('refuses a JS location change to an unapproved origin', () => expectRefusedWithoutLeak(JS_LOCATION));
  it('positive control: a meta-refresh to an approved IdP logs in', () => expectApprovedIdpLogsIn(META_REFRESH));
  it('positive control: a JS location change to an approved IdP logs in', () => expectApprovedIdpLogsIn(JS_LOCATION));
});

describe('Review follow-up 3b — a cross-origin form action or formaction', () => {
  it('refuses a form action on an unapproved origin before any field is filled', () => expectRefusedWithoutLeak(CROSS_ORIGIN_ACTION));
  it('refuses a submit-button formaction on an unapproved origin before any field is filled', () =>
    expectRefusedWithoutLeak(CROSS_ORIGIN_FORMACTION));
  it('positive control: a form action on an approved IdP logs in', () => expectApprovedIdpLogsIn(CROSS_ORIGIN_ACTION));
  it('positive control: a formaction on an approved IdP logs in', () => expectApprovedIdpLogsIn(CROSS_ORIGIN_FORMACTION));
});

describe('Review follow-up 3c — a redirect after step 1 of a two-step login', () => {
  it('refuses when step 1 hands off to an unapproved origin for the password', () =>
    expectRefusedWithoutLeak(TWO_STEP_THEN_REDIRECT, { extra: step1Endpoint }));
  it('positive control: step 1 handing off to an approved IdP for the password logs in', () =>
    expectApprovedIdpLogsIn(TWO_STEP_THEN_REDIRECT, { extra: step1Endpoint }));
});

describe('Review follow-up 4 — a raw navigation error is sanitised before it is returned', () => {
  it('strips the query string and credential path tokens of the login URL from a goto failure', async () => {
    const closed = await startRecordingServer((_req, res) => html(res, 'gone'));
    const port = closed.port;
    await closed.close();
    const queryToken = ['qs', 'Tok', 'en', 'Value', '7731'].join('');
    const pathToken = ['9f8e', '7d6c', '5b4a', '3f2e', '1d0c', '9b8a', '7f6e', '5d4c'].join('');
    const loginUrl = `http://127.0.0.1:${port}/reset/${pathToken}/login?session_token=${queryToken}`;

    await withBrowser(async (browser) => {
      await assert.rejects(
        () => createAuthenticatedContext(browser, formLogin(loginUrl), 4_000, `http://127.0.0.1:${port}`, {
          allowPrivateTargets: true,
        }),
        (err: Error) => {
          assert.match(err.message, /ERR_|net::|Timeout/i, err.message);
          assert.ok(!err.message.includes(queryToken), `query token leaked: ${err.message}`);
          assert.ok(!err.message.includes(pathToken), `path token leaked: ${err.message}`);
          assert.ok(err.message.includes(`127.0.0.1:${port}`), 'the host stays visible for diagnosis');
          return true;
        }
      );
    });
  });
});

describe('Re-review LOW 1 — WebTransport is unavailable in the login context', () => {
  it('the login page and later pages of the authenticated context see typeof WebTransport === "undefined"', async () => {
    const app = await startRecordingServer((req, res) => {
      if (req.method === 'POST' && req.url === '/session') {
        res.writeHead(302, { location: '/home' });
        res.end();
        return;
      }
      if (req.url?.startsWith('/home') || req.url?.startsWith('/probe')) {
        html(res, '<h1 id="home">Home</h1><span id="wt"></span><script>document.getElementById("wt").textContent = typeof WebTransport;</script>');
        return;
      }
      html(
        res,
        '<form method="post" action="/session">' +
          '<input id="email" type="email" name="email" />' +
          '<input id="password" type="password" name="password" />' +
          '<input type="hidden" id="wt" name="wt" />' +
          '<button type="submit">Sign in</button></form>' +
          '<script>document.getElementById("wt").value = typeof WebTransport;</script>'
      );
    });
    try {
      await withBrowser(async (browser) => {
        const ctx = await createAuthenticatedContext(
          browser,
          formLogin(`${app.url}/login`, { successIndicator: { urlContains: '/home' } }),
          8_000,
          app.url,
          { allowPrivateTargets: true }
        );
        try {
          const probe = await ctx.newPage();
          await probe.goto(`${app.url}/probe`, { waitUntil: 'domcontentloaded' });
          assert.equal(await probe.locator('#wt').textContent(), 'undefined');
          assert.equal(await probe.evaluate('typeof WebTransport'), 'undefined');
        } finally {
          await ctx.close();
        }
      });
      const post = app.requests.find((r) => r.method === 'POST' && r.url === '/session');
      assert.ok(post, 'the login POST must have been sent');
      assert.match(post!.body, /(?:^|&)wt=undefined(?:&|$)/, `login page saw WebTransport: ${post!.body.replace(/password=[^&]*/, 'password=***')}`);
    } finally {
      await app.close();
    }
  });

  it('browsers qulib launches run without QUIC, so WebTransport cannot connect from workers either', () => {
    assert.ok(DEFAULT_CHROMIUM_SECURITY_ARGS.includes('--disable-quic'));
  });
});

describe('Re-review LOW 2 — 307/308 POST replays count against MAX_LOGIN_POST_REQUESTS', () => {
  it('stops a 307 chain between approved origins at the POST cap and refuses the login', async () => {
    const CHAIN = 8;
    const refs = { app: '', idp: '' };
    const hop = (self: 'app' | 'idp') => (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => {
      const m = req.url?.match(/^\/hop\/(\d+)$/);
      if (req.method === 'POST' && m) {
        const n = Number(m[1]);
        const next = n < CHAIN ? `${self === 'app' ? refs.idp : refs.app}/hop/${n + 1}` : `${refs.app}/home`;
        res.writeHead(n < CHAIN ? 307 : 302, { location: next });
        res.end();
        return true;
      }
      return false;
    };
    const idp = await startRecordingServer((req, res) => {
      if (hop('idp')(req, res)) return;
      res.writeHead(404);
      res.end();
    });
    const app = await startRecordingServer((req, res) => {
      if (req.method === 'POST' && req.url === '/session') {
        res.writeHead(307, { location: `${refs.idp}/hop/1` });
        res.end();
        return;
      }
      if (hop('app')(req, res)) return;
      if (req.url?.startsWith('/home')) {
        html(res, '<h1 id="home">Home</h1>');
        return;
      }
      html(res, LOGIN_FORM('/session'));
    });
    refs.app = app.url;
    refs.idp = idp.url;

    try {
      await withBrowser(async (browser) => {
        await assert.rejects(
          () =>
            createAuthenticatedContext(
              browser,
              formLogin(`${app.url}/login`, { allowedAuthOrigins: [idp.url], successIndicator: { urlContains: '/home' } }),
              8_000,
              app.url,
              { allowPrivateTargets: true }
            ),
          (err: Error) => {
            assert.doesNotMatch(err.message, /Timeout \d+ms exceeded/i, err.message);
            assert.match(err.message, new RegExp(`more than ${MAX_LOGIN_POST_REQUESTS} POST`), err.message);
            return true;
          }
        );
      });
      const posts = [...app.requests, ...idp.requests].filter((r) => r.method === 'POST');
      assert.equal(posts.length, MAX_LOGIN_POST_REQUESTS, `POSTs sent: ${posts.map((p) => p.url).join(', ')}`);
    } finally {
      await Promise.all([app.close(), idp.close()]);
    }
  });

  it('positive control: a short 307 chain within the cap still logs in', async () => {
    const refs = { app: '', idp: '' };
    const idp = await startRecordingServer((req, res) => {
      if (req.method === 'POST' && req.url === '/hop/1') {
        res.writeHead(302, { location: `${refs.app}/home` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    const app = await startRecordingServer((req, res) => {
      if (req.method === 'POST' && req.url === '/session') {
        res.writeHead(307, { location: `${refs.idp}/hop/1` });
        res.end();
        return;
      }
      if (req.url?.startsWith('/home')) {
        html(res, '<h1 id="home">Home</h1>');
        return;
      }
      html(res, LOGIN_FORM('/session'));
    });
    refs.app = app.url;
    refs.idp = idp.url;
    try {
      await withBrowser(async (browser) => {
        const ctx = await createAuthenticatedContext(
          browser,
          formLogin(`${app.url}/login`, { allowedAuthOrigins: [idp.url], successIndicator: { urlContains: '/home' } }),
          8_000,
          app.url,
          { allowPrivateTargets: true }
        );
        await ctx.close();
      });
      assert.equal(idp.requests.filter((r) => r.method === 'POST').length, 1);
    } finally {
      await Promise.all([app.close(), idp.close()]);
    }
  });
});

describe('Re-review LOW 3 — resolveMcpCredentialsHandle refuses a handle that does not bind the target origin', () => {
  it('rejects a handle bound only to the IdP when the target origin is expected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qulib-handle-target-'));
    try {
      const file = join(dir, 'idp-only.json');
      writeFileSync(
        file,
        JSON.stringify({ username: CREDS.username, password: CREDS.password, allowedOrigins: ['https://idp.example.test'] }),
        'utf8'
      );
      chmodSync(file, 0o600);
      await assert.rejects(
        () =>
          resolveMcpCredentialsHandle('idp-only', {
            credentialsDir: dir,
            expectedOrigins: ['https://app.example.test', 'https://idp.example.test'],
          }),
        /origin "https:\/\/app\.example\.test" is not in the handle's immutable allowedOrigins/
      );
      const ok = await resolveMcpCredentialsHandle('idp-only', {
        credentialsDir: dir,
        expectedOrigins: ['https://idp.example.test'],
      });
      assert.deepEqual(ok.allowedOrigins, ['https://idp.example.test']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
