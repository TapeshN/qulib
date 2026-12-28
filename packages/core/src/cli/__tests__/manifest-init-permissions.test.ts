import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runManifestInit } from '../manifest-run.js';

/**
 * `qulib manifest init` writes a local client manifest (staging URL, roles, workflows). It was
 * written 0644 inside a 0755 `.qulib` directory, readable by every local account on a shared host.
 */
describe('manifest init writes an owner-only manifest', { skip: process.platform === 'win32' }, () => {
  it('creates .qulib as 0700 and the manifest as 0600, including on a replacement write', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'qulib-manifest-perms-'));
    const prevUmask = process.umask(0o000);
    try {
      writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'example-app', version: '1.0.0' }), 'utf8');
      const quiet = () => {};
      const first = await runManifestInit({ cwd: repo, stagingUrl: 'https://staging.example.test' }, quiet);
      assert.equal(statSync(join(repo, '.qulib')).mode & 0o777, 0o700);
      assert.equal(statSync(first.outPath).mode & 0o777, 0o600);

      const second = await runManifestInit({ cwd: repo, stagingUrl: 'https://staging.example.test' }, quiet);
      assert.equal(statSync(second.outPath).mode & 0o777, 0o600);
    } finally {
      process.umask(prevUmask);
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
