/**
 * A lower-trust journey directory must not exhaust `qulib generate-cypress`: the journey count
 * and aggregate bytes are budgeted before parsing, and duplicate-title filename suffixes are
 * assigned without restarting the search from 2 for every collision.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_JOURNEY_BATCH_LIMITS,
  generateCypressSuite,
  generateCypressSuiteFromDir,
} from '../generate-cypress-suite.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..', '..', '..');
const GOLDEN_JOURNEY = resolve(REPO_ROOT, 'datasets/golden/journeys/smoke-login.json');

async function withDirs(fn: (inDir: string, outDir: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'qulib-journey-budget-'));
  const inDir = join(root, 'in');
  mkdirSync(inDir, { recursive: true });
  try {
    await fn(inDir, join(root, 'out'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test('default journey batch limits are finite and positive', () => {
  assert.ok(DEFAULT_JOURNEY_BATCH_LIMITS.maxJourneys > 0 && Number.isFinite(DEFAULT_JOURNEY_BATCH_LIMITS.maxJourneys));
  assert.ok(
    DEFAULT_JOURNEY_BATCH_LIMITS.maxAggregateBytes > 0 &&
      Number.isFinite(DEFAULT_JOURNEY_BATCH_LIMITS.maxAggregateBytes)
  );
});

test('a directory over the journey-count budget is rejected before any output', async () => {
  await withDirs(async (inDir, outDir) => {
    const golden = readFileSync(GOLDEN_JOURNEY, 'utf8');
    for (let i = 0; i < DEFAULT_JOURNEY_BATCH_LIMITS.maxJourneys + 1; i++) {
      writeFileSync(join(inDir, `j-${String(i).padStart(5, '0')}.json`), golden);
    }
    await assert.rejects(() => generateCypressSuiteFromDir(inDir, outDir), /journey (?:count|file) budget/i);
    assert.equal(existsSync(outDir) && readdirSync(outDir).length > 0, false, 'no specs written');
  });
});

test('a directory over the aggregate-byte budget is rejected before any output', async () => {
  await withDirs(async (inDir, outDir) => {
    const golden = readFileSync(GOLDEN_JOURNEY, 'utf8');
    for (let i = 0; i < 4; i++) writeFileSync(join(inDir, `j-${i}.json`), golden);
    const limit = Buffer.byteLength(golden, 'utf8') * 2 + 1;
    await assert.rejects(
      () => generateCypressSuiteFromDir(inDir, outDir, { maxAggregateBytes: limit }),
      /aggregate (?:byte )?budget/i
    );
    assert.equal(existsSync(outDir) && readdirSync(outDir).length > 0, false, 'no specs written');
  });
});

test('same-title flows get stable, unique suffixes (including a natural "-N" slug)', () => {
  const golden = JSON.parse(readFileSync(GOLDEN_JOURNEY, 'utf8')) as { title: string };
  const entries = Array.from({ length: 300 }, (_, i) => ({
    source: `j-${String(i).padStart(4, '0')}.json`,
    raw: { ...golden, title: 'Same Title' },
  }));
  // A journey whose own slug equals what the 3rd duplicate would get.
  entries.push({ source: 'j-0001a.json', raw: { ...golden, title: 'Same Title 3' } });
  const { specs } = generateCypressSuite(entries);
  const names = specs.map((s) => s.filename);
  assert.equal(new Set(names).size, names.length, 'filenames are unique');
  assert.equal(names.length, 301);
  assert.equal(names[0], 'same-title.cy.ts');
  assert.ok(names.includes('same-title-2.cy.ts'));
});
