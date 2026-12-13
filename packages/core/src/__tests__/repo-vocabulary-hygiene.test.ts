import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..', '..');

/**
 * 16-char SHA-256 prefixes of lowercase alphanumeric reserved identifiers
 * that must never appear in the public repository.
 *
 * Generate a prefix:
 *   node -e 'console.log(require("crypto").createHash("sha256").update("token").digest("hex").slice(0,16))'
 */
const RESERVED_TOKEN_HASHES = new Set([
  'cd1e71e472628381',
  '31086cc2582d1eea',
  'e0f8a95f9d14e567',
  '37402cd55d14e0bf',
  '4b259ee4674cfab9',
  '799ec21d2c6a5581',
  '78c2ac8658a707f9',
  '93e47b98a40b2d0d',
  'a5d00819a9f3c54e',
  'fae60b03ba632d9f',
  '471a8c70a6b7b2c4',
  'ab7a547b7901b526',
  'ccac997046ed2101',
  // Synthetic canary hash for positive-control self-test ('qulibreservedcanaryv1')
  '2ec29d2ad947a3c9',
]);

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.qulib-baselines', 'output']);
const TEXT_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.mjs',
  '.cjs',
  '.json',
  '.jsonl',
  '.md',
  '.yml',
  '.yaml',
  '.sh',
  '.html',
]);

function hashPrefix(token: string): string {
  return createHash('sha256').update(token).digest('hex').slice(0, 16);
}

function walkTrackedTextFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTrackedTextFiles(full, out);
    } else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

describe('repository vocabulary hygiene', () => {
  it('tracked text files contain zero reserved identifiers', () => {
    const files = walkTrackedTextFiles(REPO_ROOT);
    assert.ok(files.length > 50, 'Expected to scan repository text files');

    const violations: string[] = [];

    for (const file of files) {
      if (file.endsWith('package-lock.json')) continue;
      if (file.endsWith('repo-vocabulary-hygiene.test.ts')) continue;
      const rel = relative(REPO_ROOT, file);
      const text = readFileSync(file, 'utf8').toLowerCase();
      const words = new Set(text.match(/[a-z0-9]+/g) ?? []);
      for (const word of words) {
        const candidates = [word, word.replace(/s$/, '')];
        if (candidates.some((candidate) => RESERVED_TOKEN_HASHES.has(hashPrefix(candidate)))) {
          violations.push(`${rel} (matched reserved hash prefix ${hashPrefix(word)})`);
        }
      }
    }

    assert.deepEqual(violations, []);
  });

  it('honors external blocklist file on branch changes when configured', async () => {
    const qulibBlocklist = process.env.QULIB_VOCAB_BLOCKLIST?.trim();
    const fallbackBlocklist = process.env.TAP_CORE_BLOCKLIST?.trim();
    const blocklistPath = qulibBlocklist || fallbackBlocklist;
    if (!blocklistPath || !existsSync(blocklistPath)) {
      return;
    }
    // Public OSS schema provider identifiers intentionally supported by QulibProductManifestSchema
    // (VcsProviderSchema / TrackerProviderSchema). When falling back to a foreign repo's
    // TAP_CORE_BLOCKLIST, do not falsely reject Qulib's own public schema enums while still
    // enforcing every client/private term in the blocklist.
    const QULIB_PUBLIC_SCHEMA_PROVIDERS = new Set(['gitlab', 'bitbucket', 'jira']);
    const usingForeignFallback = !qulibBlocklist && Boolean(fallbackBlocklist);
    const terms = readFileSync(blocklistPath, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length >= 3 && !l.startsWith('#'))
      .filter((l) => !(usingForeignFallback && QULIB_PUBLIC_SCHEMA_PROVIDERS.has(l.toLowerCase())));

    if (terms.length === 0) return;

    const { execFileSync } = await import('node:child_process');
    let diff = '';
    try {
      diff = execFileSync('git', ['-C', REPO_ROOT, 'diff', 'origin/main', '--', ':!package-lock.json'], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
    } catch {
      return;
    }

    const addedLines = diff
      .split(/\r?\n/)
      .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .join('\n')
      .toLowerCase();

    const violations: string[] = [];
    for (const term of terms) {
      if (addedLines.includes(term.toLowerCase())) {
        violations.push(`branch diff matched blocklist entry (sha256:${hashPrefix(term.toLowerCase())})`);
      }
    }

    assert.deepEqual(violations, []);
  });

  it('positive control: detects synthetic canary hash', () => {
    const canary = ['qulib', 'reserved', 'canary', 'v1'].join('');
    assert.equal(RESERVED_TOKEN_HASHES.has(hashPrefix(canary)), true);
  });
});
