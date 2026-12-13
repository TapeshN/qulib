import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  assertAllowedBrowserTargetUrl,
  buildMcpBrowserNetworkPolicy,
  type DnsLookupFn,
} from '../security/network-policy.js';
import { discoverAuthenticatedSuite } from '../tools/suite-router/discover-suite.js';
import { CHROMIUM_SKIP_REASON, chromiumAvailable } from './playwright-available.js';

/**
 * Two properties the 0.16.0 security review asked to be verified rather than assumed:
 *
 *  (a) `discoverAuthenticatedSuite` never lets the login password out, neither in what it
 *      returns nor in the error it throws, even when the application under test echoes the
 *      password back into every place a crawler reads.
 *  (b) `buildMcpBrowserNetworkPolicy()` refuses private, loopback and link-local targets
 *      unless the host operator opts in.
 */

const join = (...parts: string[]): string => parts.join('');

// Synthetic passwords, assembled at runtime. One looks random (mixed case, digits, symbol);
// one is deliberately plain (lower case + digits) so nothing "looks like a token" about it
// and only taint tracking can recognise it.
const PASSWORDS: ReadonlyArray<{ label: string; value: string }> = [
  { label: 'mixed-class password', value: join('Synth', 'Pw', '-', 'Zx81', 'Qv7') },
  { label: 'plain lower-case password', value: join('plain', 'synth', 'pass', '4417') },
];

interface LoginApp {
  url: string;
  sawPasswordInLoginPost: () => boolean;
  echoPageServed: () => boolean;
  close: () => Promise<void>;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });
}

/**
 * A deliberately leaky application: after a successful login it writes the submitted password
 * into the title, headings, button labels, ARIA labels, link text, link paths, link query
 * strings, input attributes, role hints, console errors and XHR paths of the page the crawler
 * lands on. With `denyLogin`, the login POST instead answers with a page that, a moment later,
 * navigates to a URL whose path is the password, so the browser reports that navigation while
 * the login flow is still waiting for a success signal that never comes. (The app does not
 * request a URL with the password in its query during login: the login flow refuses to
 * continue when a page does that, which is covered by its own tests.)
 */
async function startLeakyLoginApp(options: { denyLogin: boolean }): Promise<LoginApp> {
  let received = '';
  let sawPassword = false;
  let echoServed = false;

  const html = (res: ServerResponse, body: string, headers: Record<string, string> = {}): void => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers });
    res.end(body);
  };

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = (req.url ?? '/').split('?')[0]!;

    if (path === '/login' && req.method === 'GET') {
      html(
        res,
        `<!doctype html><html><head><title>Sign in</title></head><body><main>
          <form method="post" action="/login">
            <input id="email" type="email" name="email" />
            <input id="password" type="password" name="password" />
            <button type="submit">Sign in</button>
          </form></main></body></html>`
      );
      return;
    }

    if (path === '/login' && req.method === 'POST') {
      const params = new URLSearchParams(await readBody(req));
      received = params.get('password') ?? '';
      sawPassword = received.length > 0;
      if (options.denyLogin) {
        html(
          res,
          `<!doctype html><html><head><title>Checking</title></head><body><main><p>Checking credentials</p>
            <script>setTimeout(function () { location.assign('/denied/${received}/retry'); }, 600);</script>
          </main></body></html>`
        );
        return;
      }
      res.writeHead(302, { location: '/app', 'set-cookie': 'visited=yes; Path=/' });
      res.end();
      return;
    }

    if (path.startsWith('/denied/')) {
      html(res, `<!doctype html><html><head><title>Denied ${received}</title></head><body><main><h1>Wrong password: ${received}</h1></main></body></html>`);
      return;
    }

    if (path.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [], echo: received }));
      return;
    }

    if (path === '/app' || path.startsWith('/app/')) {
      echoServed = true;
      html(
        res,
        `<!doctype html><html><head><title>Welcome ${received}</title></head><body><main>
          <h1>Signed in with ${received}</h1>
          <p>Your password is ${received}</p>
          <button>Reveal ${received}</button>
          <button aria-label="Copy ${received}">Copy</button>
          <a href="/app/${received}/details">Details for ${received}</a>
          <a href="/app/reports?secret=${received}#${received}">Reports</a>
          <input type="search" placeholder="${received}" aria-label="Search ${received}" />
          <input type="file" accept=".${received}" />
          <span data-role="${received}">Role: ${received}</span>
          <img alt="${received}" src="/missing-${received}.png" />
          <script>
            console.error('login echoed ${received}');
            fetch('/api/items/${received}').catch(function () {});
          </script>
        </main></body></html>`
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  };

  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    sawPasswordInLoginPost: () => sawPassword,
    echoPageServed: () => echoServed,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** JSON paths of every string in `value` that contains `needle` (the paths, never the values). */
function findLeakPaths(value: unknown, needle: string, path = '$', out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (value.includes(needle) || value.includes(encodeURIComponent(needle))) out.push(path);
  } else if (Array.isArray(value)) {
    value.forEach((item, idx) => findLeakPaths(item, needle, `${path}[${idx}]`, out));
  } else if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (key.includes(needle)) out.push(`${path}.<key>`);
      findLeakPaths(child, needle, `${path}.${key}`, out);
    }
  }
  return out;
}

function assertPasswordAbsent(text: string, password: string, where: string): void {
  for (const form of [password, encodeURIComponent(password), password.toLowerCase(), password.toUpperCase()]) {
    assert.equal(text.includes(form), false, `${where} must not contain the login password`);
  }
}

describe('discoverAuthenticatedSuite keeps the login password out of results and errors', () => {
  for (const { label, value: password } of PASSWORDS) {
    it(
      `results carry no trace of a ${label} that the application echoes everywhere`,
      { skip: chromiumAvailable ? false : CHROMIUM_SKIP_REASON, timeout: 120_000 },
      async () => {
        const app = await startLeakyLoginApp({ denyLogin: false });
        try {
          const result = await discoverAuthenticatedSuite({
            url: `${app.url}/app`,
            auth: {
              type: 'form-login',
              loginUrl: `${app.url}/login`,
              credentials: { username: 'qa.reviewer@example.test', password },
            },
            maxPages: 3,
            timeoutMs: 15_000,
            networkPolicy: { allowPrivateTargets: true },
          });

          // The witness is only meaningful if the password really travelled through the app.
          assert.equal(app.sawPasswordInLoginPost(), true, 'the login form must have been submitted');
          assert.equal(app.echoPageServed(), true, 'the echo page must have been served to the crawler');
          assert.ok(result.routeInventory.routes.length >= 1, 'the crawl must have recorded the landing page');

          const serialized = JSON.stringify(result);
          assert.deepEqual(
            findLeakPaths(result, password),
            [],
            'no field of the result may contain the login password'
          );
          assertPasswordAbsent(serialized, password, 'discoverAuthenticatedSuite result');
          assert.ok(
            serialized.includes('[REDACTED_SECRET]'),
            'the echoed password should appear in redacted form, proving the crawler did read it'
          );
        } finally {
          await app.close();
        }
      }
    );

    it(
      `a failed login reports no trace of a ${label} that the application puts in the URL`,
      { skip: chromiumAvailable ? false : CHROMIUM_SKIP_REASON, timeout: 120_000 },
      async () => {
        const app = await startLeakyLoginApp({ denyLogin: true });
        try {
          let thrown: unknown;
          try {
            await discoverAuthenticatedSuite({
              url: `${app.url}/app`,
              auth: {
                type: 'form-login',
                loginUrl: `${app.url}/login`,
                credentials: { username: 'qa.reviewer@example.test', password },
                successIndicator: { urlContains: '/never-reached' },
              },
              maxPages: 2,
              timeoutMs: 4_000,
              networkPolicy: { allowPrivateTargets: true },
            });
          } catch (err) {
            thrown = err;
          }

          assert.ok(thrown instanceof Error, 'the denied login must surface as an error');
          assert.equal(app.sawPasswordInLoginPost(), true, 'the login form must have been submitted');
          assert.match(thrown.message, /Authentication failed/);
          assertPasswordAbsent(thrown.message, password, 'error message');
          assertPasswordAbsent(String(thrown.stack ?? ''), password, 'error stack');
          assertPasswordAbsent(JSON.stringify(thrown, Object.getOwnPropertyNames(thrown)), password, 'serialized error');
        } finally {
          await app.close();
        }
      }
    );
  }
});

describe('buildMcpBrowserNetworkPolicy refuses private, loopback and link-local targets by default', () => {
  const PRIVATE_LITERALS = [
    'http://127.0.0.1:8080/',
    'http://127.8.9.10/',
    'http://localhost:3000/',
    'http://app.localhost/',
    'http://printer.local/',
    'http://db.internal/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://0.0.0.0/',
    'http://10.1.2.3/',
    'http://172.16.0.9/',
    'http://172.31.255.254/',
    'http://192.168.1.10/',
    'http://169.254.10.20/',
    'http://[fe80::1]/',
    'http://[fc00::1]/',
    'http://[fd12:3456::1]/',
    'http://100.64.0.1/',
    // Alternative spellings a URL parser folds back to loopback.
    'http://2130706433/',
    'http://0x7f.0.0.1/',
    'http://127.1/',
  ];

  it('builds a deny-private policy from an environment with no opt-in', async () => {
    for (const env of [{}, { QULIB_MCP_ALLOW_PRIVATE_TARGETS: '0' }, { QULIB_MCP_ALLOW_PRIVATE_TARGETS: 'true' }, { QULIB_MCP_ALLOW_PRIVATE_TARGETS: '' }]) {
      const policy = buildMcpBrowserNetworkPolicy(env);
      assert.equal(policy.allowPrivateTargets, false);
      assert.equal(policy.pinResolvedDns, true);
      for (const target of PRIVATE_LITERALS) {
        await assert.rejects(
          () => assertAllowedBrowserTargetUrl(target, policy),
          /Network policy violation/,
          `${target} must be refused by the default MCP policy`
        );
      }
    }
  });

  it('refuses public-looking hostnames that resolve to private, loopback or link-local addresses', async () => {
    const answers = ['127.0.0.1', '10.0.0.5', '192.168.0.20', '172.20.1.1', '169.254.7.7', '::1', 'fe80::abcd', 'fd00::5', '100.100.1.1'];
    for (const address of answers) {
      const lookupFn: DnsLookupFn = async () => [{ address, family: address.includes(':') ? 6 : 4 }];
      const policy = { ...buildMcpBrowserNetworkPolicy({}), lookupFn };
      await assert.rejects(
        () => assertAllowedBrowserTargetUrl('https://app.example.com/', policy),
        /Network policy violation/,
        `a hostname resolving to ${address} must be refused`
      );
    }

    // One private answer among public ones is enough to refuse.
    const mixed: DnsLookupFn = async () => [
      { address: '203.0.114.10', family: 4 },
      { address: '10.0.0.5', family: 4 },
    ];
    await assert.rejects(
      () => assertAllowedBrowserTargetUrl('https://app.example.com/', { ...buildMcpBrowserNetworkPolicy({}), lookupFn: mixed }),
      /Network policy violation/
    );
  });

  it('still allows a public target, and allows private ones only on the explicit operator opt-in', async () => {
    // The lookup is stubbed: no DNS query is made and nothing is contacted.
    const publicLookup: DnsLookupFn = async () => [{ address: '203.0.114.10', family: 4 }];
    const allowed = await assertAllowedBrowserTargetUrl('https://app.example.com/', {
      ...buildMcpBrowserNetworkPolicy({}),
      lookupFn: publicLookup,
    });
    assert.equal(allowed.hostname, 'app.example.com');

    const optedIn = buildMcpBrowserNetworkPolicy({ QULIB_MCP_ALLOW_PRIVATE_TARGETS: '1' });
    assert.equal(optedIn.allowPrivateTargets, true);
    const loopback = await assertAllowedBrowserTargetUrl('http://127.0.0.1:8080/', optedIn);
    assert.equal(loopback.hostname, '127.0.0.1');

    // The opt-in never reaches cloud metadata endpoints.
    await assert.rejects(
      () => assertAllowedBrowserTargetUrl('http://169.254.169.254/latest/meta-data/', optedIn),
      /cloud metadata/
    );
  });

  it('an origin allowlist does not grant private access on its own', async () => {
    const policy = buildMcpBrowserNetworkPolicy({ QULIB_ALLOWED_TARGET_ORIGINS: 'http://127.0.0.1:8080' });
    assert.equal(policy.allowPrivateTargets, false);
    await assert.rejects(
      () => assertAllowedBrowserTargetUrl('http://127.0.0.1:8080/', policy),
      /Network policy violation/
    );
  });
});
