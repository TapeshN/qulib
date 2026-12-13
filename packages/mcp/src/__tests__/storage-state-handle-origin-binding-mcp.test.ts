import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleAnalyzeApp } from '../index.js';

/**
 * An MCP caller names a host-owned session handle and picks the target URL. A session holding a
 * parent-domain cookie must not be loaded for a sibling host the caller selected: the refusal has
 * to happen before any DNS lookup or browser navigation, and without echoing the cookie value.
 *
 * The hosts use the reserved `.invalid` TLD, which never resolves on any platform: if anything
 * resolved or navigated to the target before the binding check, the result would be a DNS
 * failure rather than the wrong-origin refusal asserted here.
 */
describe('MCP storage-state handles are bound to their exact captured origin', () => {
  it('refuses a parent-domain session handle for a caller-selected sibling host', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qulib-mcp-ss-bind-'));
    const saved = process.env.QULIB_MCP_STORAGE_STATE_DIR;
    try {
      const file = join(dir, 'staging.json');
      writeFileSync(
        file,
        JSON.stringify({
          cookies: [
            {
              name: 'session_id',
              value: 'mcp-parent-domain-cookie-value',
              domain: '.example.invalid',
              path: '/',
              expires: -1,
              httpOnly: true,
              secure: true,
              sameSite: 'Lax',
            },
          ],
          origins: [],
        }),
        'utf8'
      );
      chmodSync(file, 0o600);
      process.env.QULIB_MCP_STORAGE_STATE_DIR = dir;

      const res = await handleAnalyzeApp({
        url: 'https://evil.example.invalid/',
        enableLlmScenarios: false,
        includeFullReport: true,
        maxPagesToScan: 1,
        auth: { type: 'storage-state', path: 'staging' },
      });
      const text = res.content[0].text;
      assert.match(text, /wrong-origin/);
      assert.doesNotMatch(text, /DNS lookup failed|getaddrinfo|ENOTFOUND/, 'refused before any DNS lookup');
      assert.match(text, /parent-domain cookie/i);
      assert.ok(!text.includes('mcp-parent-domain-cookie-value'), 'cookie value must not appear in the tool result');
    } finally {
      if (saved === undefined) delete process.env.QULIB_MCP_STORAGE_STATE_DIR;
      else process.env.QULIB_MCP_STORAGE_STATE_DIR = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
