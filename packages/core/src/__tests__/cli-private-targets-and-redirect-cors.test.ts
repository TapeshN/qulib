/**
 * Default CLI scans of a public site must not reach private / loopback addresses through a DNS
 * rebind or a redirect hop, and a redirected subresource from another origin must not be handed to
 * the page as if it came from the page's own origin unless that origin's CORS allows it.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  buildCliBrowserNetworkPolicy,
  installContextSecurityFirewall,
  resolveAndValidateBrowserTarget,
  type DnsLookupFn,
} from '../security/network-policy.js';
import { applyCliNetworkPolicyDefault } from '../cli/config-loader.js';
import { DEFAULT_HARNESS_CONFIG } from '../cli/config-loader.js';
import { launchBrowser } from '../tools/explorers/browser.js';

function rebindingLookup(): DnsLookupFn {
  let calls = 0;
  return async () => {
    calls += 1;
    return calls === 1 ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }];
  };
}

describe('CLI private-target default', () => {
  it('a public base URL blocks private addresses by default', () => {
    assert.equal(buildCliBrowserNetworkPolicy('https://app.example.com/', { env: {} }).allowPrivateTargets, false);
  });

  it('an operator-chosen local base URL keeps local scanning working', () => {
    for (const base of ['http://127.0.0.1:3000/', 'http://localhost:3000/', 'http://[::1]:8080/', 'http://app.localhost/', 'http://10.0.0.5/']) {
      assert.equal(buildCliBrowserNetworkPolicy(base, { env: {} }).allowPrivateTargets, true, base);
    }
  });

  it('explicit opt-in and opt-out are honoured', () => {
    assert.equal(
      buildCliBrowserNetworkPolicy('https://app.example.com/', { allowPrivateTargets: true, env: {} }).allowPrivateTargets,
      true
    );
    assert.equal(
      buildCliBrowserNetworkPolicy('https://app.example.com/', { env: { QULIB_ALLOW_PRIVATE_TARGETS: '1' } })
        .allowPrivateTargets,
      true
    );
    assert.equal(
      buildCliBrowserNetworkPolicy('http://127.0.0.1:3000/', { env: { QULIB_BLOCK_PRIVATE_TARGETS: '1' } })
        .allowPrivateTargets,
      false
    );
  });

  it('a public-to-loopback DNS rebind is blocked under the default CLI policy, allowed only with opt-in', async () => {
    const base = 'http://rebind.example.com/';
    const policy = { ...buildCliBrowserNetworkPolicy(base, { env: {} }), lookupFn: rebindingLookup() };
    await resolveAndValidateBrowserTarget(base, policy);
    await assert.rejects(() => resolveAndValidateBrowserTarget(`${base}secret`, policy), /private or reserved/);

    const optIn = {
      ...buildCliBrowserNetworkPolicy(base, { allowPrivateTargets: true, env: {} }),
      lookupFn: rebindingLookup(),
    };
    await resolveAndValidateBrowserTarget(base, optIn);
    await resolveAndValidateBrowserTarget(`${base}secret`, optIn);
  });

  it('the CLI config gets the default unless it already states allowPrivateTargets', () => {
    const applied = applyCliNetworkPolicyDefault({ ...DEFAULT_HARNESS_CONFIG }, 'https://app.example.com/', {
      env: {},
    });
    assert.equal(applied.networkPolicy?.allowPrivateTargets, false);
    const kept = applyCliNetworkPolicyDefault(
      { ...DEFAULT_HARNESS_CONFIG, networkPolicy: { allowPrivateTargets: true } },
      'https://app.example.com/',
      { env: {} }
    );
    assert.equal(kept.networkPolicy?.allowPrivateTargets, true);
    // Cloud metadata stays blocked whatever the private-target policy says.
    return assert.rejects(
      () => resolveAndValidateBrowserTarget('http://169.254.169.254/', { allowPrivateTargets: true }),
      /cloud metadata/
    );
  });
});

async function serve(handler: http.RequestListener): Promise<{ origin: string; close: () => void }> {
  const server = http.createServer(handler);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as { port: number }).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe('redirected subresources and CORS', () => {
  it('a page cannot read a cross-origin redirect target without CORS approval', async () => {
    const other = await serve((req, res) => {
      const headers: Record<string, string> = { 'content-type': 'text/plain' };
      if (req.url === '/open') headers['access-control-allow-origin'] = '*';
      res.writeHead(200, headers);
      res.end('INTERNAL-BODY');
    });
    const main = await serve((req, res) => {
      if (req.url === '/to-closed' || req.url === '/to-open') {
        res.writeHead(302, { location: `${other.origin}${req.url === '/to-open' ? '/open' : '/closed'}` });
        res.end();
        return;
      }
      if (req.url === '/same') {
        res.writeHead(302, { location: '/plain' });
        res.end();
        return;
      }
      if (req.url === '/plain') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('SAME-ORIGIN');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<!doctype html><title>t</title>');
    });
    const browser = await launchBrowser({});
    try {
      const context = await browser.newContext();
      await installContextSecurityFirewall(context, {
        readOnlyMode: true,
        networkPolicy: { allowPrivateTargets: true },
      });
      const page = await context.newPage();
      await page.goto(`${main.origin}/`);
      const read = (path: string) =>
        page.evaluate(async (p) => {
          try {
            const r = await fetch(p);
            return `read:${await r.text()}`;
          } catch (e) {
            return `error:${String(e)}`;
          }
        }, path) as Promise<string>;
      assert.doesNotMatch(await read('/to-closed'), /INTERNAL-BODY/);
      assert.equal(await read('/to-open'), 'read:INTERNAL-BODY');
      assert.equal(await read('/same'), 'read:SAME-ORIGIN');
    } finally {
      await browser.close();
      main.close();
      other.close();
    }
  });
});
