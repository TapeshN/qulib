import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAuthenticatedContext, urlCarriesCredentialInQuery } from '../tools/auth/apply.js';
import { launchBrowser } from '../tools/explorers/browser.js';
import type { FormLoginAuthConfig } from '../schemas/config.schema.js';
import { html, startRecordingServer } from './login-origin-test-helpers.js';

/**
 * A native `<form>` with neither `method` nor `action` submits with GET to the current URL. The
 * login firewall recognised a credential in a GET query by field name or by a password value of at
 * least three characters, so a one- or two-character password under an arbitrary field name (`p`)
 * reached the URL, and with it application and proxy logs.
 */

const SHORT_PASSWORD = 'q7';

describe('a short password never reaches a GET URL during login', () => {
  it('detects a one- or two-character password as an exact query value under any field name', () => {
    assert.equal(
      urlCarriesCredentialInQuery(new URL(`https://app.example.test/login?u=someone&p=${SHORT_PASSWORD}`), [SHORT_PASSWORD]),
      true
    );
    assert.equal(urlCarriesCredentialInQuery(new URL('https://app.example.test/login?u=someone&p=x'), ['x']), true);
    // A short password is matched as a whole value only, so unrelated values that merely contain it pass.
    assert.equal(urlCarriesCredentialInQuery(new URL('https://app.example.test/list?page=q77'), [SHORT_PASSWORD]), false);
  });

  it('refuses the native GET submission of an actionless, method-less form', async () => {
    const app = await startRecordingServer((req, res) => {
      if (req.url?.startsWith('/home')) {
        html(res, '<h1>home</h1>');
        return;
      }
      html(
        res,
        '<form><input id="u" name="u" /><input id="p" type="password" name="p" /><button id="go" type="submit">Go</button></form>'
      );
    });
    const browser = await launchBrowser();
    try {
      const auth: FormLoginAuthConfig = {
        type: 'form-login',
        loginUrl: `${app.url}/login`,
        credentials: { username: 'someone', password: SHORT_PASSWORD },
        selectors: { username: '#u', password: '#p', submit: '#go' },
        successIndicator: { urlContains: '/home' },
      };
      await assert.rejects(
        () => createAuthenticatedContext(browser, auth, 4_000, app.url, { allowPrivateTargets: true }),
        /GET\/HEAD request carrying credential data/
      );
    } finally {
      await browser.close();
      await app.close();
    }
    const leaked = app.requests.filter((r) => new URL(r.url, app.url).searchParams.get('p') === SHORT_PASSWORD);
    assert.deepEqual(leaked, [], 'the password must never reach a request URL');
  });
});
