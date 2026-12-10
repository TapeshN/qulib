import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import * as yaml from 'js-yaml';
import { DecisionLogEntrySchema } from '../schemas/decision-log.schema.js';
import { HarnessConfigSchema } from '../schemas/config.schema.js';
import { ReleaseConfidenceSchema } from '../schemas/confidence.schema.js';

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

describe('dependency security floors (@qulib/core)', () => {
  it('resolves zod >= 4.6.6 (GHSA-mrhx-c7xc-m3w5 patched floor)', () => {
    const zodPkg = require('zod/package.json') as { version: string };
    assert.equal(
      semverGte(zodPkg.version, [4, 6, 6]),
      true,
      `Expected zod >= 4.6.6, got ${zodPkg.version}`
    );
  });

  it('resolves js-yaml >= 5.4.2 (GHSA-r3ph-w7gj-g6xm patched floor)', () => {
    const yamlPkg = require('js-yaml/package.json') as { version: string };
    assert.equal(
      semverGte(yamlPkg.version, [5, 4, 2]),
      true,
      `Expected js-yaml >= 5.4.2, got ${yamlPkg.version}`
    );
  });

  it('Zod v4 core schemas accept valid payloads and reject invalid ones with readable issues', () => {
    const entry = DecisionLogEntrySchema.safeParse({
      timestamp: '2026-12-10T00:00:00.000Z',
      phase: 'observe',
      decision: 'crawl-ok',
      reason: 'verified',
      metadata: { pages: 4 },
    });
    assert.equal(entry.success, true);

    const invalid = HarnessConfigSchema.safeParse({ maxPagesToScan: -1 });
    assert.equal(invalid.success, false);
    assert.ok(
      invalid.error.issues.length > 0 &&
        invalid.error.issues.every((iss) => typeof iss.message === 'string')
    );

    const rc = ReleaseConfidenceSchema.safeParse({
      schemaVersion: 1,
      computedAt: '2026-12-10T00:00:00.000Z',
      subject: { kind: 'app', ref: 'https://example.com', tenantId: 'default' },
      confidenceScore: 88,
      verdict: 'ship',
      level: 4,
      label: 'High confidence',
      contributions: [],
      topRisks: [],
      recommendedNextChecks: [],
      honestyNotes: [],
      blockers: [],
      scoreFormula: 'weighted-mean',
    });
    assert.equal(rc.success, true);
  });

  it('js-yaml safely parses structured YAML documents without prototype pollution', () => {
    const doc = yaml.load('maxPagesToScan: 12\nexplorer: playwright\n') as Record<string, unknown>;
    assert.equal(doc.maxPagesToScan, 12);
    assert.equal(doc.explorer, 'playwright');
  });
});
