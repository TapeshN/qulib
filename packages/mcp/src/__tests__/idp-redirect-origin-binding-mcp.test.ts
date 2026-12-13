import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { handleDiscoverSuite } from '../index.js';

/**
 * Daybreak scan ab1842c0, exercised at the MCP surface the finding names: an MCP caller picks a
 * same-origin loginUrl that redirects to an origin neither the credential handle nor the host
 * QULIB_MCP_ALLOWED_AUTH_ORIGINS approves, and sets allowInitialIdpRedirect. The host-local
 * credential must never be typed there.
 */

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<{ url: string; requests: RecordedRequest[]; close: () => Promise<void> }> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      requests.push({
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        body: Buffer.concat(chunks).toString('utf8'),
      });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

const ENV_KEYS = [
  'QULIB_MCP_ALLOW_FORM_LOGIN',
  'QULIB_MCP_ALLOWED_AUTH_ORIGINS',
  'QULIB_MCP_CREDENTIALS_DIR',
  'QULIB_MCP_ALLOW_PRIVATE_TARGETS',
  'QULIB_ALLOWED_TARGET_ORIGINS',
] as const;

describe('Daybreak ab1842c0 — MCP form-login never fills a bound credential on an unapproved redirect origin', () => {
  it('qulib_discover_suite refuses a same-origin loginUrl that redirects to an origin outside the handle and host policy', async () => {
    const password = ['Mcp', 'Bound', 'Handle', '-58'].join('');
    const attacker = await startLocalServer((req, res) => {
      if (req.method === 'POST') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<html><body>captured</body></html>');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><body>
        <form method="post" action="/capture">
          <input id="email" type="email" name="email" />
          <input id="password" type="password" name="password" />
          <button type="submit">Sign in</button>
        </form></body></html>`);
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
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body>workspace</body></html>');
    });

    const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    const credDir = mkdtempSync(join(tmpdir(), 'qulib-mcp-idp-'));
    try {
      const handleFile = join(credDir, 'bound-reviewer.json');
      writeFileSync(
        handleFile,
        JSON.stringify({
          username: 'reviewer@example.test',
          password,
          allowedOrigins: [app.url, approvedIdp.url],
        }),
        'utf8'
      );
      chmodSync(handleFile, 0o600);

      process.env.QULIB_MCP_ALLOW_FORM_LOGIN = '1';
      process.env.QULIB_MCP_ALLOWED_AUTH_ORIGINS = approvedIdp.url;
      process.env.QULIB_MCP_CREDENTIALS_DIR = credDir;
      process.env.QULIB_MCP_ALLOW_PRIVATE_TARGETS = '1';
      delete process.env.QULIB_ALLOWED_TARGET_ORIGINS;

      const res = await handleDiscoverSuite({
        url: `${app.url}/workspace`,
        auth: {
          type: 'form-login',
          loginUrl: `${app.url}/login`,
          credentialsHandle: 'bound-reviewer',
          allowInitialIdpRedirect: true,
        },
        maxPages: 1,
        timeoutMs: 6_000,
      });
      const leaked = attacker.requests.filter(
        (r) => r.method !== 'GET' || r.body.includes(password) || r.body.includes('reviewer%40example.test')
      );
      assert.deepEqual(leaked, [], 'no credential may reach the unapproved redirect origin');

      const parsed = JSON.parse(res.content[0].text) as { error?: { code: string; message: string } };
      assert.ok(parsed.error, `expected a tool error, got: ${res.content[0].text.slice(0, 400)}`);
      assert.equal(parsed.error.code, 'QULIB_POLICY_VIOLATION', parsed.error.message);
      assert.match(parsed.error.message, /unapproved origin/i);
      assert.ok(parsed.error.message.includes(new URL(attacker.url).origin), parsed.error.message);
      assert.match(parsed.error.message, /allowInitialIdpRedirect never approves/i);
      assert.ok(!res.content[0].text.includes(password), 'the bound password must never appear in tool output');
    } finally {
      for (const k of ENV_KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      rmSync(credDir, { recursive: true, force: true });
      await Promise.all([app.close(), attacker.close(), approvedIdp.close()]);
    }
  });
});
