import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  buildMcpBrowserNetworkPolicy,
  installContextSecurityFirewall,
  isPrivateOrReservedIp,
  type BrowserNetworkPolicy,
  type DnsLookupFn,
} from '../security/network-policy.js';
import { launchBrowser } from '../tools/explorers/browser.js';

/**
 * Review of #197, item 4. Since #197 every http(s) request goes through the Node pinned transport,
 * so two things Chromium used to do for IP-literal targets are now the transport's job:
 *   - TLS SNI: an IP literal must not be sent as the server name, and never with its brackets
 *     ("[::1]"); certificate checks must use the bare address.
 *   - A context created with ignoreHTTPSErrors (CLI / local use against a self-signed dev server)
 *     must still load over HTTPS. MCP mode never relaxes certificate checks.
 *
 * The self-signed certificate is generated per run with the openssl CLI (no private key is kept
 * in the repository). It covers app.example.test, ::1 and 127.0.0.1.
 */

const HOSTNAME = 'app.example.test';
let certDir = '';
let key: Buffer;
let cert: Buffer;

before(() => {
  certDir = mkdtempSync(join(tmpdir(), 'qulib-tls-'));
  execFileSync(
    'openssl',
    [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem'),
      '-days', '2', '-subj', `/CN=${HOSTNAME}`,
      '-addext', `subjectAltName=DNS:${HOSTNAME},IP:::1,IP:127.0.0.1`,
    ],
    { stdio: 'ignore' }
  );
  key = readFileSync(join(certDir, 'key.pem'));
  cert = readFileSync(join(certDir, 'cert.pem'));
});

after(() => {
  if (certDir) rmSync(certDir, { recursive: true, force: true });
});

interface TlsServer {
  port: number;
  /** Every SNI value a ClientHello carried; empty when no client sent SNI. */
  sni: string[];
  hits: string[];
  close: () => Promise<void>;
}

async function startTlsServer(host: string): Promise<TlsServer> {
  const sni: string[] = [];
  const hits: string[] = [];
  const server = https.createServer(
    {
      key,
      cert,
      SNICallback: (servername, cb) => {
        sni.push(servername);
        cb(null, undefined);
      },
    },
    (req, res) => {
      hits.push(`${req.method} ${req.url}`);
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><p id="ok">served over tls</p></body></html>');
    }
  );
  await new Promise<void>((resolve) => server.listen(0, host, () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    port,
    sni,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const LOCAL_POLICY: BrowserNetworkPolicy = { allowPrivateTargets: true, pinResolvedDns: true };
const LOOPBACK_AS_PUBLIC = (ip: string): boolean => (ip === '::1' || ip === '127.0.0.1' ? false : isPrivateOrReservedIp(ip));

async function load(url: string, policy: BrowserNetworkPolicy, ignoreHTTPSErrors: boolean): Promise<{ text: string | null; error: string }> {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', ignoreHTTPSErrors });
    await installContextSecurityFirewall(context, { readOnlyMode: true, networkPolicy: policy });
    const page = await context.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 8_000 });
      return { text: await page.locator('#ok').textContent({ timeout: 2_000 }).catch(() => null), error: '' };
    } catch (err) {
      return { text: null, error: err instanceof Error ? err.message : String(err) };
    }
  } finally {
    await browser.close();
  }
}

describe('Review of #197 — TLS server name on the pinned transport', () => {
  it('an IPv6 literal target ([::1]) sends no SNI (and never "[::1]")', async () => {
    const server = await startTlsServer('::1');
    try {
      const r = await load(`https://[::1]:${server.port}/`, LOCAL_POLICY, true);
      assert.equal(r.text, 'served over tls', `page did not load: ${r.error}`);
      assert.deepEqual(server.sni, [], `SNI sent for an IP literal: ${JSON.stringify(server.sni)}`);
    } finally {
      await server.close();
    }
  });

  it('an IPv4 literal target (127.0.0.1) sends no SNI', async () => {
    const server = await startTlsServer('127.0.0.1');
    try {
      const r = await load(`https://127.0.0.1:${server.port}/`, LOCAL_POLICY, true);
      assert.equal(r.text, 'served over tls', `page did not load: ${r.error}`);
      assert.deepEqual(server.sni, []);
    } finally {
      await server.close();
    }
  });

  it('control: a hostname target still sends its name as SNI', async () => {
    const server = await startTlsServer('::1');
    const lookupFn: DnsLookupFn = async () => [{ address: '::1', family: 6 }];
    try {
      const r = await load(`https://${HOSTNAME}:${server.port}/`, { ...LOCAL_POLICY, lookupFn }, true);
      assert.equal(r.text, 'served over tls', `page did not load: ${r.error}`);
      assert.deepEqual(server.sni, [HOSTNAME]);
    } finally {
      await server.close();
    }
  });
});

describe('Review of #197 — ignoreHTTPSErrors on the pinned transport (CLI / local only)', () => {
  it('a local context with ignoreHTTPSErrors loads a self-signed HTTPS target', async () => {
    const server = await startTlsServer('::1');
    try {
      const r = await load(`https://[::1]:${server.port}/`, LOCAL_POLICY, true);
      assert.equal(r.text, 'served over tls', `page did not load: ${r.error}`);
      assert.deepEqual(server.hits, ['GET /']);
    } finally {
      await server.close();
    }
  });

  it('control: without ignoreHTTPSErrors the self-signed certificate is refused', async () => {
    const server = await startTlsServer('::1');
    try {
      const r = await load(`https://[::1]:${server.port}/`, LOCAL_POLICY, false);
      assert.equal(r.text, null);
      assert.deepEqual(server.hits, [], 'no request may be sent over an unverified connection');
    } finally {
      await server.close();
    }
  });

  it('MCP mode never honours ignoreHTTPSErrors: the self-signed certificate is refused', async () => {
    const server = await startTlsServer('::1');
    const lookupFn: DnsLookupFn = async () => [{ address: '::1', family: 6 }];
    const mcpPolicy: BrowserNetworkPolicy = { ...buildMcpBrowserNetworkPolicy({}), isPrivateIp: LOOPBACK_AS_PUBLIC, lookupFn };
    try {
      for (const url of [`https://[::1]:${server.port}/`, `https://${HOSTNAME}:${server.port}/`]) {
        const r = await load(url, mcpPolicy, true);
        assert.equal(r.text, null, `${url} loaded in MCP mode with an untrusted certificate`);
      }
      assert.deepEqual(server.hits, [], 'no request may be sent over an unverified connection in MCP mode');
    } finally {
      await server.close();
    }
  });

  it('MCP mode stays strict even with private targets allowed', async () => {
    const server = await startTlsServer('::1');
    const mcpPolicy = buildMcpBrowserNetworkPolicy({ QULIB_MCP_ALLOW_PRIVATE_TARGETS: '1' });
    try {
      const r = await load(`https://[::1]:${server.port}/`, mcpPolicy, true);
      assert.equal(r.text, null);
      assert.deepEqual(server.hits, []);
    } finally {
      await server.close();
    }
  });
});
