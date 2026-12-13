/**
 * The Ollama base URL is origin-only (no userinfo, path, query or fragment), MCP callers may only
 * name the host-configured origin, and a remote Ollama host (operator opt-in) is contacted on the
 * address the network policy validated, never re-resolved.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  OllamaProvider,
  isHostConfiguredOllamaBaseUrl,
  normalizeOllamaBaseUrl,
} from '../providers/ollama.js';
import type { BrowserNetworkPolicy, DnsLookupFn } from '../../security/network-policy.js';

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void> | void): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function fakeOllama(): Promise<{ port: number; paths: string[]; close: () => void }> {
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(`${req.method} ${req.url}`);
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'm', message: { content: 'ok' }, prompt_eval_count: 1, eval_count: 1 }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    port: (server.address() as { port: number }).port,
    paths,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

describe('Ollama base URL', () => {
  it('rejects base URLs with userinfo, path, query or fragment', () => {
    for (const bad of [
      'http://127.0.0.1:6379/?x=',
      'http://127.0.0.1:11434/api/other',
      'http://user:pw@127.0.0.1:11434',
      'http://127.0.0.1:11434/#frag',
    ]) {
      assert.throws(() => normalizeOllamaBaseUrl(bad), /origin-only/, bad);
      assert.throws(() => new OllamaProvider({ baseUrl: bad }), /origin-only/, bad);
    }
    assert.equal(normalizeOllamaBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  });

  it('only the host-configured origin is accepted from an MCP caller', async () => {
    await withEnv({ QULIB_OLLAMA_BASE_URL: undefined }, () => {
      assert.equal(isHostConfiguredOllamaBaseUrl('http://127.0.0.1:11434'), true);
      assert.equal(isHostConfiguredOllamaBaseUrl('http://127.0.0.1:11434/'), true);
      assert.equal(isHostConfiguredOllamaBaseUrl('http://127.0.0.1:6379'), false);
      assert.equal(isHostConfiguredOllamaBaseUrl('http://127.0.0.1:11434/?x='), false);
      assert.equal(isHostConfiguredOllamaBaseUrl('http://localhost:11434/admin'), false);
    });
    await withEnv({ QULIB_OLLAMA_BASE_URL: 'http://127.0.0.1:5555' }, () => {
      assert.equal(isHostConfiguredOllamaBaseUrl('http://127.0.0.1:5555'), true);
      assert.equal(isHostConfiguredOllamaBaseUrl('http://127.0.0.1:11434'), false);
    });
  });

  it('posts to exactly /api/chat on the configured origin', async () => {
    const srv = await fakeOllama();
    try {
      const p = new OllamaProvider({ baseUrl: `http://127.0.0.1:${srv.port}/`, noEgress: true });
      await p.call('hello', 16);
      assert.deepEqual(srv.paths, ['POST /api/chat']);
    } finally {
      srv.close();
    }
  });
});

describe('remote Ollama is bound to the validated address', () => {
  // 127.0.0.1 stands in for a public address through the classifier seam.
  const treatLoopbackAsPublic = (ip: string) => ip !== '127.0.0.1';

  it('connects to the address the policy validated, without a second DNS lookup', async () => {
    const srv = await fakeOllama();
    let lookups = 0;
    const lookupFn: DnsLookupFn = async () => {
      lookups += 1;
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const networkPolicy: BrowserNetworkPolicy = { allowPrivateTargets: false, isPrivateIp: treatLoopbackAsPublic, lookupFn };
    try {
      await withEnv({ QULIB_ALLOW_REMOTE_OLLAMA: '1', QULIB_NO_EGRESS: undefined }, async () => {
        const p = new OllamaProvider({
          baseUrl: `http://ollama.example.test:${srv.port}`,
          noEgress: false,
          networkPolicy,
        });
        const res = await p.call('hello', 16);
        assert.equal(res.text, 'ok');
      });
      assert.deepEqual(srv.paths, ['POST /api/chat']);
      assert.equal(lookups, 1, 'one validated lookup, no re-resolution');
    } finally {
      srv.close();
    }
  });

  it('refuses a private answer and cloud metadata even with remote Ollama enabled', async () => {
    await withEnv({ QULIB_ALLOW_REMOTE_OLLAMA: '1', QULIB_NO_EGRESS: undefined }, async () => {
      const toPrivate = new OllamaProvider({
        baseUrl: 'http://ollama.example.test:11434',
        noEgress: false,
        networkPolicy: { allowPrivateTargets: false, lookupFn: async () => [{ address: '10.0.0.7', family: 4 }] },
      });
      await assert.rejects(() => toPrivate.call('hello', 16), /private or reserved/);
      const toMetadata = new OllamaProvider({
        baseUrl: 'http://ollama.example.test:11434',
        noEgress: false,
        networkPolicy: { allowPrivateTargets: true, lookupFn: async () => [{ address: '169.254.169.254', family: 4 }] },
      });
      await assert.rejects(() => toMetadata.call('hello', 16), /cloud metadata/);
    });
  });
});
