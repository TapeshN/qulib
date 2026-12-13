import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAuthenticatedContext } from '../tools/auth/apply.js';
import { launchBrowser } from '../tools/explorers/browser.js';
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
