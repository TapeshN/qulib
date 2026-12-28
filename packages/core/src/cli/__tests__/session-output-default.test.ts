import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_STORAGE_STATE_OUT, resolveSessionOutputPath } from '../session-output.js';

/**
 * `qulib auth init` / `qulib auth login` without `--out` write live cookies to
 * `./qulib-storage-state.json`. A checkout can plant that file as a tracked file, and the capture
 * would then fill it for the next ordinary commit to publish.
 */
describe('default session output path refuses a pre-existing file inside a git checkout', () => {
  it('refuses the default path when the file already exists in a git work tree, leaving it unchanged', () => {
    const repo = mkdtempSync(join(tmpdir(), 'qulib-session-out-'));
    try {
      mkdirSync(join(repo, '.git'));
      mkdirSync(join(repo, 'sub'));
      writeFileSync(join(repo, 'sub', 'qulib-storage-state.json'), 'tracked placeholder', 'utf8');
      assert.throws(() => resolveSessionOutputPath(undefined, join(repo, 'sub')), /--out/);
      assert.equal(readFileSync(join(repo, 'sub', 'qulib-storage-state.json'), 'utf8'), 'tracked placeholder');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps the default when nothing is there yet, or outside a git work tree', () => {
    const repo = mkdtempSync(join(tmpdir(), 'qulib-session-out-'));
    const plain = mkdtempSync(join(tmpdir(), 'qulib-session-plain-'));
    try {
      mkdirSync(join(repo, '.git'));
      assert.equal(resolveSessionOutputPath(undefined, repo), DEFAULT_STORAGE_STATE_OUT);
      writeFileSync(join(plain, 'qulib-storage-state.json'), '{}', 'utf8');
      assert.equal(resolveSessionOutputPath(undefined, plain), DEFAULT_STORAGE_STATE_OUT);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it('an explicit --out is the operator choice and is returned as given', () => {
    assert.equal(resolveSessionOutputPath('/tmp/elsewhere/app.json'), '/tmp/elsewhere/app.json');
  });
});
