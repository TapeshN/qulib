import assert from 'node:assert/strict';
import type http from 'node:http';
import { describe, it } from 'node:test';
import { handleAnalyzeApp } from '../index.js';
import {
  HANDLE_PASSWORD,
  LOGIN_FORM,
  leaksFrom,
  page,
  parseTool,
  startLocalServer,
  withMcpFormLoginHost,
} from './mcp-login-test-helpers.js';

/**
 * Review follow-ups 3d and 3e on PR #195 (Daybreak ab1842c0): the qulib_analyze_app entry point
 * refuses the redirect attack with a typed policy error, and a caller cannot name an attacker
 * origin in allowedAuthOrigins past the host-owned QULIB_MCP_ALLOWED_AUTH_ORIGINS check.
 */

async function startAttacker() {
  return startLocalServer((req, res) => {
    if (req.method === 'POST') {
      page(res, 'captured');
      return;
    }
    page(res, LOGIN_FORM('/capture'));
  });
}

/** IdP the host approved: `/signin` serves the form, `/finish` checks the password and returns to the app. */
async function startApprovedIdp(appRef: { url: string }) {
  return startLocalServer((req, res, body) => {
    if (req.method === 'POST' && req.url === '/finish') {
      const ok = body.includes(encodeURIComponent(HANDLE_PASSWORD));
      res.writeHead(302, { location: `${appRef.url}/callback?ok=${ok ? 1 : 0}` });
      res.end();
      return;
    }
    if (req.url?.startsWith('/signin')) {
      page(res, LOGIN_FORM('/finish'));
      return;
    }
    res.writeHead(404);
    res.end();
  });
}

/** App whose /login 302s to `loginTarget()`; /callback?ok=1 sets the session cookie. */
function redirectingApp(loginTarget: () => string) {
  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (req.url === '/login') {
      res.writeHead(302, { location: loginTarget() });
      res.end();
      return;
    }
    if (req.url?.startsWith('/callback')) {
      res.writeHead(302, {
        ...(req.url.includes('ok=1') ? { 'set-cookie': 'app_session=authenticated; Path=/; HttpOnly' } : {}),
        location: '/workspace',
      });
      res.end();
      return;
    }
    page(res, '<h1>Workspace</h1><a href="/workspace">Home</a>');
  };
}

const analyzeOptions = {
  enableLlmScenarios: false,
  noEgress: true,
  maxPagesToScan: 1,
  timeoutMs: 8_000,
} as const;

describe('Review follow-up 3d — qulib_analyze_app refuses the redirect attack', () => {
  it('returns QULIB_POLICY_VIOLATION and fills nothing when a same-origin loginUrl redirects to an unapproved origin', async () => {
    const attacker = await startAttacker();
    const approvedIdp = await startApprovedIdp({ url: '' });
    const app = await startLocalServer(redirectingApp(() => `${attacker.url}/signin`));
    try {
      const res = await withMcpFormLoginHost(
        { handleOrigins: [app.url, approvedIdp.url], hostAuthOrigins: [approvedIdp.url] },
        () =>
          handleAnalyzeApp({
            url: `${app.url}/workspace`,
            ...analyzeOptions,
            auth: {
              type: 'form-login',
              loginUrl: `${app.url}/login`,
              credentialsHandle: 'bound-reviewer',
              allowedAuthOrigins: [approvedIdp.url],
              allowInitialIdpRedirect: true,
            },
          })
      );
      assert.deepEqual(leaksFrom(attacker), [], 'no credential may reach the unapproved redirect origin');
      const parsed = parseTool(res);
      assert.equal(parsed.error?.code, 'QULIB_POLICY_VIOLATION', res.content[0].text.slice(0, 400));
      assert.ok(!res.content[0].text.includes(HANDLE_PASSWORD));
    } finally {
      await Promise.all([app.close(), attacker.close(), approvedIdp.close()]);
    }
  });

  it('positive control: the same redirect to the approved IdP logs in through qulib_analyze_app', async () => {
    const appRef = { url: '' };
    const approvedIdp = await startApprovedIdp(appRef);
    const app = await startLocalServer(redirectingApp(() => `${approvedIdp.url}/signin`));
    appRef.url = app.url;
    try {
      const res = await withMcpFormLoginHost(
        { handleOrigins: [app.url, approvedIdp.url], hostAuthOrigins: [approvedIdp.url] },
        () =>
          handleAnalyzeApp({
            url: `${app.url}/workspace`,
            ...analyzeOptions,
            auth: {
              type: 'form-login',
              loginUrl: `${app.url}/login`,
              credentialsHandle: 'bound-reviewer',
              allowedAuthOrigins: [approvedIdp.url],
              allowInitialIdpRedirect: true,
              successUrlContains: '/workspace',
            },
          })
      );
      const parsed = parseTool(res);
      assert.equal(parsed.error, undefined, res.content[0].text.slice(0, 400));
      const posts = approvedIdp.requests.filter((r) => r.method === 'POST' && r.url === '/finish');
      assert.equal(posts.length, 1);
      assert.ok(posts[0]!.body.includes(encodeURIComponent(HANDLE_PASSWORD)));
      assert.ok(app.requests.some((r) => r.url === '/callback?ok=1'));
    } finally {
      await Promise.all([app.close(), approvedIdp.close()]);
    }
  });
});
