import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { analyzeApp } from '../analyze.js';
import { validateStorageState } from '../tools/auth/detect.js';
import type { HarnessConfig } from '../schemas/config.schema.js';
import type { BrowserNetworkPolicy } from '../security/network-policy.js';

/**
 * A storage-state handle that is not bound to the caller-selected target must be refused from
 * local host files alone: before any DNS lookup for the target and before any navigation. The
 * injected resolver records every lookup; it must never be called on this path, on any platform.
 */

const PARENT_DOMAIN_STATE = {
  cookies: [
    {
      name: 'session_id',
      value: 'binding-before-dns-cookie-value',
      domain: '.example.test',
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
  ],
  origins: [],
};

function recordingPolicy(): { policy: BrowserNetworkPolicy; lookups: string[] } {
  const lookups: string[] = [];
  const policy: BrowserNetworkPolicy = {
    lookupFn: (async (host: string) => {
      lookups.push(host);
      throw new Error(`unexpected DNS lookup for ${host}`);
    }) as unknown as NonNullable<BrowserNetworkPolicy['lookupFn']>,
  };
  return { policy, lookups };
}

async function withSessionRoot<T>(fn: (root: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), 'qulib-binding-dns-'));
  try {
    const file = join(root, 'staging.json');
    await writeFile(file, JSON.stringify(PARENT_DOMAIN_STATE), { mode: 0o600 });
    await chmod(file, 0o600);
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe('storage-state binding is refused before any DNS lookup', () => {
  it('validateStorageState refuses wrong-origin without resolving the target', async () => {
    await withSessionRoot(async (root) => {
      const { policy, lookups } = recordingPolicy();
      const res = await validateStorageState('https://evil.example.test/', 'staging', 5000, {
        allowedRootDir: root,
        requireOwnerOnly: true,
        networkPolicy: policy,
      });
      assert.equal(res.valid, false);
      assert.equal(res.reasonCode, 'wrong-origin');
      assert.deepEqual(lookups, [], 'no DNS lookup may happen before the binding refusal');
    });
  });

  it('analyzeApp returns the wrong-origin block without resolving or navigating to the target', async () => {
    await withSessionRoot(async (root) => {
      const { policy, lookups } = recordingPolicy();
      const config: HarnessConfig = {
        maxPagesToScan: 1,
        maxDepth: 1,
        minPagesForConfidence: 1,
        timeoutMs: 5000,
        retryCount: 0,
        llmTokenBudget: 256,
        testGenerationLimit: 1,
        enableLlmScenarios: false,
        readOnlyMode: true,
        requireHumanReview: false,
        failOnConsoleError: false,
        explorer: 'playwright',
        defaultAdapter: 'playwright',
        adapters: ['playwright'],
        networkPolicy: policy,
        auth: {
          type: 'storage-state',
          path: 'staging',
          allowedRootDir: root,
          requireOwnerOnly: true,
          strictAllEntriesApproved: true,
        },
      };
      const result = await analyzeApp({ url: 'https://evil.example.test/', writeArtifacts: false, config });
      assert.equal(result.status, 'blocked');
      assert.deepEqual(result.routeInventory.routes, [], 'nothing was crawled');
      const decision = result.decisionLog.find((d) => d.decision === 'storage-state-invalid');
      assert.ok(decision, 'storage-state-invalid decision is recorded');
      assert.match(decision.reason, /^wrong-origin:/);
      assert.ok(!JSON.stringify(result).includes('binding-before-dns-cookie-value'));
      assert.deepEqual(lookups, [], 'no DNS lookup may happen before the binding refusal');
    });
  });
});
