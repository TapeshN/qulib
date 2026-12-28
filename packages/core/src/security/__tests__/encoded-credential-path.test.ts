import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertCredentialFreeCliUrl, sanitizeUrlForOutput, sanitizeUrlPathname } from '../url-safety.js';

/**
 * Credential routes are recognised by their parent segment (`/reset/<token>`). The check compared
 * the raw, still percent-encoded segment, so `/%72eset/<token>` (which a server decodes to
 * `/reset/<token>`) kept a short lowercase token in crawl links, MCP reports and CLI input checks.
 */

const PATH_VALUE = 'abcdefghijklmnop';

describe('credential path parents are recognised after percent-decoding', () => {
  it('templates a token under an encoded or plain reset parent', () => {
    assert.equal(sanitizeUrlPathname(`/reset/${PATH_VALUE}`), '/reset/:redacted-token');
    assert.equal(sanitizeUrlPathname(`/%72eset/${PATH_VALUE}`), '/%72eset/:redacted-token');
    assert.equal(sanitizeUrlPathname(`/%2572eset/${PATH_VALUE}`), '/%2572eset/:redacted-token');
    assert.equal(sanitizeUrlPathname(`/magic%2Dlink/${PATH_VALUE}`), '/magic%2Dlink/:redacted-token');
    assert.equal(sanitizeUrlPathname(`/%52%45%53%45%54/${PATH_VALUE}`), '/%52%45%53%45%54/:redacted-token');
    assert.equal(sanitizeUrlPathname(`/password-reset/%65mail/${PATH_VALUE}`), '/password-reset/%65mail/:redacted-token');
  });

  it('applies at the output and CLI/MCP input boundaries', () => {
    assert.ok(!sanitizeUrlForOutput(`https://app.example.test/%72eset/${PATH_VALUE}`).includes(PATH_VALUE));
    assert.throws(
      () => assertCredentialFreeCliUrl(`https://app.example.test/%72eset/${PATH_VALUE}`, '--url'),
      /credential or token path segment/
    );
  });

  it('redacts a segment whose percent-encoding is malformed after a credential parent', () => {
    assert.equal(sanitizeUrlPathname(`/reset/%ZZ${PATH_VALUE}`), '/reset/:redacted-token');
  });

  it('keeps ordinary encoded route names readable', () => {
    assert.equal(sanitizeUrlPathname('/caf%C3%A9/menu'), '/caf%C3%A9/menu');
    assert.equal(sanitizeUrlPathname('/docs/getting%20started'), '/docs/getting%20started');
    assert.equal(sanitizeUrlPathname('/%72eports/weekly'), '/%72eports/weekly');
    assert.equal(sanitizeUrlPathname('/reset/new'), '/reset/new');
  });
});
