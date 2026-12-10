import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AuthPath } from '../../schemas/config.schema.js';
import {
  assertExactlyOneCredentialSource,
  assertCredentialsCoverFields,
  loadOwnerOnlyCredentialsFile,
  parseCredentialsJsonString,
  resolveAuthLoginConfig,
  resolveFormLoginPath,
} from '../auth-login-resolve.js';

function sampleFormPath(id: string): AuthPath {
  return {
    id,
    label: id,
    type: 'form-login',
    provider: id,
    source: 'heuristic',
    automatable: true,
    confidence: 'medium',
    requirements: {
      method: 'credentials',
      fields: [
        { name: 'username', label: 'Username', type: 'text', observedOptions: [] },
        { name: 'password', label: 'Password', type: 'password', observedOptions: [] },
      ],
    },
  };
}

test('assertExactlyOneCredentialSource rejects inline argv --credentials to protect shell history and process table', () => {
  assert.throws(
    () => assertExactlyOneCredentialSource('{"username":"u","password":"p"}', undefined),
    /argv is disabled/
  );
  assert.throws(
    () => assertExactlyOneCredentialSource('{}', '/tmp/x.json'),
    /argv is disabled/
  );
});

test('assertExactlyOneCredentialSource rejects when no credentials file is set', () => {
  assert.throws(() => assertExactlyOneCredentialSource(undefined, undefined), /Missing credentials file/);
});

test('loadOwnerOnlyCredentialsFile reads 0600 JSON credentials and rejects group/world-readable files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qulib-creds-'));
  try {
    const okPath = join(dir, 'ok-creds.json');
    writeFileSync(okPath, JSON.stringify({ username: 'u@example.com', password: 's3cret-value' }), { mode: 0o600 });
    chmodSync(okPath, 0o600);
    const loaded = await loadOwnerOnlyCredentialsFile(okPath);
    assert.equal(loaded.username, 'u@example.com');
    assert.equal(loaded.password, 's3cret-value');

    if (process.platform !== 'win32') {
      const leakyPath = join(dir, 'leaky-creds.json');
      writeFileSync(leakyPath, JSON.stringify({ username: 'u@example.com', password: 's3cret-value' }), { mode: 0o644 });
      chmodSync(leakyPath, 0o644);
      await assert.rejects(
        () => loadOwnerOnlyCredentialsFile(leakyPath),
        /group or world permissions/
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveFormLoginPath errors when multiple form-login paths without --auth-path', () => {
  const a = sampleFormPath('nq-login');
  const b = sampleFormPath('other-form');
  assert.throws(() => resolveFormLoginPath('https://x.com', [a, b], undefined), /Multiple form-login options found:/);
});

test('assertCredentialsCoverFields lists missing credential field names', () => {
  const path = sampleFormPath('sync');
  assert.throws(
    () => assertCredentialsCoverFields({ username: 'u' }, path),
    /Missing credential value.*password/
  );
});

test('parseCredentialsJsonString rejects invalid JSON', () => {
  assert.throws(() => parseCredentialsJsonString('{'), /Invalid JSON/);
});

test('resolveAuthLoginConfig picks the only form-login path when credentials are complete', () => {
  const path = sampleFormPath('only');
  const { path: chosen } = resolveAuthLoginConfig({
    baseUrl: 'https://x.com',
    authOptions: [path],
    credentials: { username: 'u', password: 'p' },
  });
  assert.equal(chosen.id, 'only');
});
