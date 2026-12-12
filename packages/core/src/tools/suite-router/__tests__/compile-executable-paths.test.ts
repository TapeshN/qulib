import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createDefaultProductManifest,
  type QulibProductManifest,
} from '../../../schemas/product-manifest.schema.js';
import {
  compileExecutableSpecBundle,
  type ExecutableTargetRunner,
} from '../compile-executable.js';

/**
 * Every compiled file carries a `relativePath` the caller is expected to write under an
 * output directory. The feature path is caller-supplied, so it must not be able to steer a
 * generated file out of that directory or on top of another generated file.
 */

const RUNNERS: ExecutableTargetRunner[] = ['cypress-cucumber', 'playwright'];
const BODY = 'Feature: A\n\n  @p0\n  Scenario: B\n    Given a workspace member opens the page\n';

function manifestFor(runner: ExecutableTargetRunner): QulibProductManifest {
  const defaults = createDefaultProductManifest();
  return createDefaultProductManifest({
    standards: {
      ...defaults.standards,
      fe: { ...defaults.standards.fe, runner: runner === 'playwright' ? 'playwright' : 'cypress-cucumber' },
    },
  });
}

function compile(runner: ExecutableTargetRunner, path: string) {
  return compileExecutableSpecBundle({
    manifest: manifestFor(runner),
    features: [{ path, content: BODY }],
    targetRunner: runner,
  });
}

describe('executable spec compiler — emitted file paths stay inside the bundle', () => {
  it('refuses feature paths with traversal segments, backslashes or control characters', () => {
    const unsafePaths = [
      '../../../outside/evil.feature',
      'FE/../../../../outside/evil.feature',
      // Normalises to a path inside the bundle, on top of a generated support file.
      '../../tests/support/auth-fixture.ts',
      'FE/docs/..\\..\\..\\evil.feature',
      'FE\\docs\\a.feature',
      'FE/docs/a\nb.feature',
      'FE/docs/a\u0000b.feature',
      `FE/docs/a${String.fromCharCode(0x2028)}b.feature`,
    ];
    for (const runner of RUNNERS) {
      for (const path of unsafePaths) {
        assert.throws(
          () => compile(runner, path),
          /Unsafe feature path/,
          `${runner}: ${JSON.stringify(path)} must be refused`
        );
      }
    }
  });

  it('keeps accepting ordinary relative paths and re-roots a leading slash', () => {
    for (const runner of RUNNERS) {
      for (const path of ['FE/docs/a.feature', './FE/docs/a.feature', '/FE/docs/a.feature', 'a.feature']) {
        const bundle = compile(runner, path);
        assert.ok(bundle.files.length >= 4);
        for (const file of bundle.files) {
          assert.equal(file.relativePath.startsWith('/'), false, file.relativePath);
          assert.equal(file.relativePath.split('/').includes('..'), false, file.relativePath);
          assert.doesNotMatch(file.relativePath, /[\\\u0000-\u001f]/);
        }
        const emitted = bundle.files.map((f) => f.relativePath);
        assert.equal(new Set(emitted).size, emitted.length, 'no two emitted files share a path');
      }
    }
  });
});
