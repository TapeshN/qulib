/**
 * Link probes run against a page the scanned site controls. A probe needs only the status line and
 * Location header, so it must not wait for (or buffer) a response body, and every probe carries an
 * absolute deadline that a trickling response cannot extend.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { probePinnedHttpUrl } from '../security/network-policy.js';
import { PlaywrightExplorer } from '../tools/explorers/playwright.js';
import { HarnessConfigSchema } from '../schemas/config.schema.js';

const POLICY = { allowPrivateTargets: true };

function within<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${label} still pending after ${ms}ms`)), ms).unref()),
  ]);
}

async function listen(server: http.Server | net.Server): Promise<number> {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return (server.address() as net.AddressInfo).port;
}

describe('pinned link probe limits', () => {
  it('a 405 HEAD followed by a trickling GET resolves from the status line', async () => {
    const timers: NodeJS.Timeout[] = [];
    const server = http.createServer((req, res) => {
      if (req.method === 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      const t = setInterval(() => res.write('x'), 200);
      timers.push(t);
      res.on('close', () => clearInterval(t));
    });
    const port = await listen(server);
    try {
      const url = `http://127.0.0.1:${port}/slow`;
      const head = await within(probePinnedHttpUrl(url, 'HEAD', POLICY), 5_000, 'HEAD');
      assert.equal(head.status, 405);
      const t0 = performance.now();
      const get = await within(probePinnedHttpUrl(url, 'GET', POLICY), 5_000, 'GET');
      assert.equal(get.status, 200);
      assert.ok(performance.now() - t0 < 3_000);
    } finally {
      timers.forEach(clearInterval);
      server.closeAllConnections();
      server.close();
    }
  });

  it('a response whose headers trickle in stops at the absolute deadline', async () => {
    const sockets: net.Socket[] = [];
    const server = net.createServer((sock) => {
      sockets.push(sock);
      sock.once('data', () => {
        sock.write('HTTP/1.1 200 OK\r\n');
        const t = setInterval(() => sock.write('X-Drip: a\r\n'), 100);
        sock.on('close', () => clearInterval(t));
        sock.on('error', () => clearInterval(t));
      });
    });
    const port = await listen(server);
    try {
      const t0 = performance.now();
      await assert.rejects(
        within(
          probePinnedHttpUrl(`http://127.0.0.1:${port}/drip`, 'GET', POLICY, undefined, {
            deadlineAt: Date.now() + 1_000,
          }),
          8_000,
          'trickling probe'
        ),
        /deadline/i
      );
      assert.ok(performance.now() - t0 < 3_000, 'stopped near the deadline');
    } finally {
      sockets.forEach((s) => s.destroy());
      server.close();
    }
  });

  it('an IP-literal crawl does not download large link bodies', async () => {
    let bodyBytesSent = 0;
    const server = http.createServer((req, res) => {
      if (req.url === '/' || req.url === '/index.html') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<!doctype html><title>home</title><a href="/big">big</a>');
        return;
      }
      if (req.method === 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(256 * 1024, 0x61);
      const pump = () => {
        while (bodyBytesSent < 512 * 1024 * 1024) {
          bodyBytesSent += chunk.length;
          if (!res.write(chunk)) {
            res.once('drain', pump);
            return;
          }
        }
        res.end();
      };
      res.on('close', () => res.removeAllListeners('drain'));
      pump();
    });
    const port = await listen(server);
    try {
      const config = HarnessConfigSchema.parse({
        maxPagesToScan: 1,
        maxDepth: 1,
        timeoutMs: 10_000,
        retryCount: 0,
        llmTokenBudget: 1024,
        testGenerationLimit: 1,
        readOnlyMode: true,
        requireHumanReview: false,
        failOnConsoleError: false,
        exploreStatefulUi: false,
        checkLayoutGeometry: false,
        networkPolicy: POLICY,
      });
      await within(
        new PlaywrightExplorer().explore(`http://127.0.0.1:${port}/`, config),
        60_000,
        'crawl'
      );
      assert.ok(bodyBytesSent < 64 * 1024 * 1024, `server pushed ${bodyBytesSent} body bytes to the probe`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
