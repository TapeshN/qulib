#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import glob from 'fast-glob';

const pkgRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const testFiles = (
  await glob(['src/**/__tests__/*.test.ts', 'evals/**/__tests__/*.test.ts'], {
    cwd: pkgRoot,
    onlyFiles: true,
    ignore: [
      'src/__tests__/analyze.integration.test.ts',
      'src/__tests__/fixtures/**',
      '**/node_modules/**',
      '**/dist/**',
    ],
  })
).sort();

if (testFiles.length === 0) {
  console.error('[qulib] No unit test files discovered.');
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
