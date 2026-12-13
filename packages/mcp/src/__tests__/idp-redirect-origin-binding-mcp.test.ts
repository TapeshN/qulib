import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { intersectFormLoginAuthOrigins } from '../auth-origins.js';
import { handleDiscoverSuite } from '../index.js';
import {
  HANDLE_PASSWORD,
  LOGIN_FORM,
  leaksFrom,
  page,
  parseTool,
  sameOriginLoginApp,
  startLocalServer,
  withMcpFormLoginHost,
} from './mcp-login-test-helpers.js';

/**
 * Daybreak scan ab1842c0, exercised at the MCP surface the finding names: an MCP caller picks a
 * same-origin loginUrl that redirects to an origin neither the credential handle nor the host
 * QULIB_MCP_ALLOWED_AUTH_ORIGINS approves, and sets allowInitialIdpRedirect. The host-local
 * credential must never be typed there.
 */

describe('Daybreak ab1842c0 — MCP form-login never fills a bound credential on an unapproved redirect origin', () => {
  it('qulib_discover_suite refuses a same-origin loginUrl that redirects to an origin outside the handle and host policy', async () => {
    const attacker = await startLocalServer((req, res) => {
      if (req.method === 'POST') {
        page(res, 'captured');
        return;
      }
      page(res, LOGIN_FORM('/capture'));
    });
    const approvedIdp = await startLocalServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const app = await startLocalServer((req, res) => {
      if (req.url === '/login') {
        res.writeHead(302, { location: `${attacker.url}/signin` });
        res.end();
        return;
      }
      page(res, 'workspace');
    });

    try {
      const res = await withMcpFormLoginHost(
        { handleOrigins: [app.url, approvedIdp.url], hostAuthOrigins: [approvedIdp.url] },
        () =>
          handleDiscoverSuite({
            url: `${app.url}/workspace`,
            auth: {
              type: 'form-login',
              loginUrl: `${app.url}/login`,
              credentialsHandle: 'bound-reviewer',
              allowedAuthOrigins: [approvedIdp.url],
              allowInitialIdpRedirect: true,
            },
            maxPages: 1,
            timeoutMs: 6_000,
          })
      );
      assert.deepEqual(leaksFrom(attacker), [], 'no credential may reach the unapproved redirect origin');

      const parsed = parseTool(res);
      assert.ok(parsed.error, `expected a tool error, got: ${res.content[0].text.slice(0, 400)}`);
      assert.equal(parsed.error.code, 'QULIB_POLICY_VIOLATION', parsed.error.message);
      assert.match(parsed.error.message, /unapproved origin/i);
      assert.ok(parsed.error.message.includes(new URL(attacker.url).origin), parsed.error.message);
      assert.match(parsed.error.message, /allowInitialIdpRedirect never approves/i);
      assert.ok(!res.content[0].text.includes(HANDLE_PASSWORD), 'the bound password must never appear in tool output');
    } finally {
      await Promise.all([app.close(), attacker.close(), approvedIdp.close()]);
    }
  });
});

describe('Review follow-up 2 — allowInitialIdpRedirect never expands the requested auth origins', () => {
  it('qulib_discover_suite with the flag and no allowedAuthOrigins requests only the login origin, not every host origin', async () => {
    // The host approves an IdP the handle is NOT bound to. Before the fix the flag widened the
    // request to every host origin, so the handle refused the run with an origin mismatch.
    const unboundHostIdp = await startLocalServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    const app = await startLocalServer(sameOriginLoginApp);

    try {
      const res = await withMcpFormLoginHost(
        { handleOrigins: [app.url], hostAuthOrigins: [unboundHostIdp.url] },
        () =>
          handleDiscoverSuite({
            url: `${app.url}/workspace`,
            auth: {
              type: 'form-login',
              loginUrl: `${app.url}/login`,
              credentialsHandle: 'bound-reviewer',
              allowInitialIdpRedirect: true,
            },
            maxPages: 1,
            timeoutMs: 8_000,
          })
      );
      const parsed = parseTool(res);
      assert.equal(parsed.error, undefined, `expected a successful run, got: ${res.content[0].text.slice(0, 400)}`);
      assert.equal(app.requests.filter((r) => r.method === 'POST' && r.url === '/session').length, 1);
      assert.equal(unboundHostIdp.requests.length, 0);
    } finally {
      await Promise.all([app.close(), unboundHostIdp.close()]);
    }
  });
});

describe('Review follow-up 2 — intersectFormLoginAuthOrigins computes requested ∩ host ∩ handle explicitly', () => {
  const target = 'https://app.example.test';
  const idp = 'https://idp.example.test';
  const other = 'https://other-idp.example.test';
  const evil = 'https://evil.example.test';

  it('requests only the login origin when the caller names none (no host-wide expansion)', () => {
    const res = intersectFormLoginAuthOrigins({
      targetOrigin: target,
      loginUrl: `${target}/login`,
      hostAllowed: new Set([idp, other]),
    });
    assert.deepEqual(res, { ok: true, origins: [target] });
  });

  it('returns exactly the requested origins that the host and the handle both approve', () => {
    const res = intersectFormLoginAuthOrigins({
      targetOrigin: target,
      loginUrl: `${target}/login`,
      requested: [`${idp}/authorize`, idp],
      hostAllowed: new Set([idp, other]),
      handleBound: new Set([target, idp, other]),
    });
    assert.deepEqual(res, { ok: true, origins: [idp] });
  });

  it('refuses a requested origin the host does not approve, even if the handle is bound to it', () => {
    const res = intersectFormLoginAuthOrigins({
      targetOrigin: target,
      loginUrl: `${target}/login`,
      requested: [evil],
      hostAllowed: new Set([idp]),
      handleBound: new Set([target, evil]),
    });
    assert.equal(res.ok, false);
    assert.match(!res.ok ? res.message : '', /QULIB_MCP_ALLOWED_AUTH_ORIGINS/);
  });

  it('refuses a requested origin the handle is not bound to, even if the host approves it', () => {
    const res = intersectFormLoginAuthOrigins({
      targetOrigin: target,
      loginUrl: `${target}/login`,
      requested: [idp],
      hostAllowed: new Set([idp]),
      handleBound: new Set([target]),
    });
    assert.equal(res.ok, false);
    assert.match(!res.ok ? res.message : '', /Credential handle origin mismatch: requested auth origin/);
  });

  it('refuses a cross-origin loginUrl the host does not approve', () => {
    const res = intersectFormLoginAuthOrigins({
      targetOrigin: target,
      loginUrl: `${evil}/login`,
      hostAllowed: new Set([idp]),
    });
    assert.equal(res.ok, false);
  });
});

describe('Re-review LOW 3 — intersectFormLoginAuthOrigins requires the handle to bind the target origin', () => {
  it('refuses when the handle binds the IdP but not the target origin core always approves', () => {
    const res = intersectFormLoginAuthOrigins({
      targetOrigin: 'https://app.example.test',
      loginUrl: 'https://idp.example.test/signin',
      requested: ['https://idp.example.test'],
      hostAllowed: new Set(['https://idp.example.test']),
      handleBound: new Set(['https://idp.example.test']),
    });
    assert.equal(res.ok, false);
    assert.match(!res.ok ? res.message : '', /origin mismatch: the target origin "https:\/\/app\.example\.test"/);
  });

  it('refuses when the handle binds the target but not a cross-origin login origin', () => {
    const res = intersectFormLoginAuthOrigins({
      targetOrigin: 'https://app.example.test',
      loginUrl: 'https://idp.example.test/signin',
      hostAllowed: new Set(['https://idp.example.test']),
      handleBound: new Set(['https://app.example.test']),
    });
    assert.equal(res.ok, false);
  });
});
