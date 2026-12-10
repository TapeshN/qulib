#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testsDir = join(pkgRoot, 'src', '__tests__');

const testFiles = readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort()
  .map((f) => join('src', '__tests__', f));

if (testFiles.length === 0) {
  console.error('[qulib-mcp] No unit test files discovered.');
  process.exit(1);
}

const res = spawnSync(
  process.execPath,
  ['--import', 'tsx/esm', '--test', ...testFiles],
  {
    cwd: pkgRoot,
    stdio: 'inherit',
  }
);

process.exit(res.status ?? 1);
