import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function parseSemver(version: string): [number, number, number] {
  const clean = version.split('-')[0] ?? '0.0.0';
  const [maj = 0, min = 0, pat = 0] = clean.split('.').map((n) => parseInt(n, 10) || 0);
  return [maj, min, pat];
}

function semverGte(actual: string, minimum: [number, number, number]): boolean {
  const [aMaj, aMin, aPat] = parseSemver(actual);
  const [mMaj, mMin, mPat] = minimum;
  if (aMaj !== mMaj) return aMaj > mMaj;
  if (aMin !== mMin) return aMin > mMin;
  return aPat >= mPat;
}

describe('dependency security floors (@qulib/mcp)', () => {
  it('resolves @modelcontextprotocol/sdk >= 1.32.0', () => {
    const sdkEntry = require.resolve('@modelcontextprotocol/sdk/server/mcp.js');
    const sdkRoot = sdkEntry.slice(0, sdkEntry.indexOf('@modelcontextprotocol/sdk') + '@modelcontextprotocol/sdk'.length);
    const sdkPkg = require(`${sdkRoot}/package.json`) as { version: string };
    assert.equal(
      semverGte(sdkPkg.version, [1, 32, 0]),
      true,
      `Expected @modelcontextprotocol/sdk >= 1.32.0, got ${sdkPkg.version}`
    );
  });

  it('resolves zod >= 4.6.6', () => {
    const zodPkg = require('zod/package.json') as { version: string };
    assert.equal(
      semverGte(zodPkg.version, [4, 6, 6]),
      true,
      `Expected zod >= 4.6.6, got ${zodPkg.version}`
    );
  });
});
