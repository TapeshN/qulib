import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  filterAndSaveStorageState,
  inspectAndFilterStorageState,
  loadAuthorizedStorageState,
} from '../security/storage-state-guard.js';

/**
 * A saved session must only ever reach the exact origin it was captured for. A parent-domain
 * cookie (`.example.test`) would otherwise be sent by the browser to every sibling host
 * (`evil.example.test`), and an MCP caller who names a session handle could pick that sibling
 * as the target.
 */

const PARENT_DOMAIN_STATE = {
  cookies: [
    {
      name: 'session_id',
      value: 'parent-domain-session-value-1',
      domain: '.example.test',
      path: '/',
      expires: -1,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax' as const,
    },
  ],
  origins: [],
};

async function writeSessionFile(dir: string, name: string, state: unknown): Promise<string> {
  const p = join(dir, name);
  await writeFile(p, JSON.stringify(state), { mode: 0o600 });
  await chmod(p, 0o600);
  return p;
}

describe('storage-state cookies are scoped to the exact approved origin', () => {
  it('narrows a parent-domain cookie to a host-only cookie for the exact target host', () => {
    const res = inspectAndFilterStorageState(PARENT_DOMAIN_STATE, 'https://app.example.test/home');
    assert.equal(res.hasTargetEntry, true);
    assert.equal(res.filtered.cookies.length, 1);
    // No leading dot: Playwright treats a dot-less domain as host-only, so siblings never receive it.
    assert.equal(res.filtered.cookies[0]!.domain, 'app.example.test');
  });

  it('a captured session is saved bound to the captured host, never the parent domain', async () => {
    const work = await mkdtemp(join(tmpdir(), 'qulib-ss-exact-'));
    try {
      const saved = await filterAndSaveStorageState(PARENT_DOMAIN_STATE, {
        outPath: join(work, 'sessions', 'app.json'),
        targetUrl: 'https://app.example.test',
      });
      const raw = JSON.parse(await readFile(saved.savedPath, 'utf8')) as {
        cookies: Array<{ domain: string }>;
      };
      assert.deepEqual(
        raw.cookies.map((c) => c.domain),
        ['app.example.test']
      );

      // The captured origin can still use the session (the parent-domain cookie was narrowed, not lost).
      const ok = await loadAuthorizedStorageState('app', {
        allowedRootDir: join(work, 'sessions'),
        requireOwnerOnly: true,
        targetUrl: 'https://app.example.test/dashboard',
        requireExactCookieHosts: true,
      });
      assert.equal(ok.state?.cookies[0]?.value, 'parent-domain-session-value-1');

      // A sibling host selected by the caller gets nothing.
      await assert.rejects(
        () =>
          loadAuthorizedStorageState('app', {
            allowedRootDir: join(work, 'sessions'),
            requireOwnerOnly: true,
            targetUrl: 'https://evil.example.test/',
            requireExactCookieHosts: true,
          }),
        /no cookies or localStorage matching the target origin/i
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('rejects an unbound parent-domain session handle when a caller selects a sibling host', async () => {
    const work = await mkdtemp(join(tmpdir(), 'qulib-ss-sibling-'));
    try {
      await writeSessionFile(work, 'legacy.json', PARENT_DOMAIN_STATE);
      await assert.rejects(
        () =>
          loadAuthorizedStorageState('legacy', {
            allowedRootDir: work,
            requireOwnerOnly: true,
            targetUrl: 'https://evil.example.test/',
            strictAllEntriesApproved: true,
          }),
        (err: Error) => {
          assert.match(err.message, /parent-domain cookie/i);
          assert.ok(!err.message.includes('parent-domain-session-value-1'), 'cookie value must not be echoed');
          return true;
        }
      );

      // Non-strict handle loads drop the unbound cookie rather than loading it for the sibling.
      await assert.rejects(
        () =>
          loadAuthorizedStorageState('legacy', {
            allowedRootDir: work,
            requireOwnerOnly: true,
            targetUrl: 'https://evil.example.test/',
            strictAllEntriesApproved: false,
          }),
        /no cookies or localStorage matching the target origin/i
      );
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });

  it('a trusted direct path load (no handle root) keeps working, but only for the exact host', async () => {
    const work = await mkdtemp(join(tmpdir(), 'qulib-ss-direct-'));
    try {
      const p = await writeSessionFile(work, 'direct.json', PARENT_DOMAIN_STATE);
      const loaded = await loadAuthorizedStorageState(p, {
        requireOwnerOnly: true,
        targetUrl: 'https://app.example.test/',
      });
      assert.equal(loaded.state?.cookies.length, 1);
      assert.equal(loaded.state?.cookies[0]?.domain, 'app.example.test');
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
});
