/**
 * Suite consolidation runs synchronously on the MCP event loop, so its work must be bounded by
 * aggregate scenario / step budgets and must not grow quadratically with distinct scenarios.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { consolidateFeatureSuite, CONSOLIDATE_SUITE_LIMITS } from '../router.js';
import { createDefaultProductManifest } from '../../../schemas/product-manifest.schema.js';

const manifest = createDefaultProductManifest();

function featureWith(scenarios: number, stepsPerScenario: number, offset = 0, layer = 'fe') {
  const lines = [`@${layer}`, `Feature: generated ${offset}`];
  for (let i = 0; i < scenarios; i++) {
    const id = offset + i;
    lines.push(`  Scenario: distinct case q${id}z w${id}k`);
    for (let s = 0; s < stepsPerScenario; s++) {
      const kw = s === 0 ? 'Given' : s === stepsPerScenario - 1 ? 'Then' : 'When';
      lines.push(`    ${kw} shopper opens panel p${id}x${s} r${id}y${s} t${id}v${s}`);
    }
  }
  return { path: `FE/generated-${offset}.feature`, content: lines.join('\n') + '\n' };
}

describe('consolidateFeatureSuite work budget', () => {
  it('rejects a bundle over the aggregate scenario budget before consolidating', () => {
    const features = [featureWith(CONSOLIDATE_SUITE_LIMITS.maxScenarios + 1, 1)];
    assert.throws(() => consolidateFeatureSuite({ features, manifest }), /consolidation budget exceeded/i);
  });

  it('rejects a bundle over the aggregate step budget before consolidating', () => {
    const per = 50;
    const scenarios = Math.ceil((CONSOLIDATE_SUITE_LIMITS.maxSteps + 1) / per);
    const features = [featureWith(scenarios, per)];
    assert.throws(() => consolidateFeatureSuite({ features, manifest }), /consolidation budget exceeded/i);
  });

  it('consolidates a within-budget bundle of many distinct scenarios promptly', () => {
    const features = Array.from({ length: 10 }, (_, f) => featureWith(150, 6, f * 1000));
    const t0 = performance.now();
    const res = consolidateFeatureSuite({ features, manifest });
    const ms = performance.now() - t0;
    assert.equal(res.allAssertionsPreserved, true);
    assert.ok(ms < 6_000, `consolidation took ${ms.toFixed(0)}ms`);
  });
});
