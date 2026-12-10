import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { attributeSemanticDrift } from '../semantic-drift.js';
import { analyzeRunDiff, formatAnalyzeDiffMarkdown } from '../../../cli/analyze-diff-run.js';
import { GapAnalysisSchema } from '../../../schemas/gap-analysis.schema.js';
import type { RouteSemanticSnapshot } from '../../../schemas/route-inventory.schema.js';

describe('accessibility-tree semantic vs. selector-drift attribution', () => {
  const priorSnapshots: RouteSemanticSnapshot[] = [
    {
      path: '/login',
      elements: [
        { role: 'main', name: '', tag: 'main', landmark: 'main' },
        {
          role: 'button',
          name: 'Sign in',
          tag: 'button',
          landmark: 'form',
          testId: 'login-submit-v1',
        },
        {
          role: 'button',
          name: 'Start free trial',
          tag: 'button',
          landmark: 'main',
          testId: 'cta-trial',
        },
        {
          role: 'link',
          name: 'Reset password',
          tag: 'a',
          landmark: 'form',
          testId: 'forgot-pw-link',
          hrefPath: '/forgot-password',
        },
      ],
    },
  ];

  const currentSnapshots: RouteSemanticSnapshot[] = [
    {
      path: '/login',
      elements: [
        { role: 'main', name: '', tag: 'main', landmark: 'main' },
        // 1. Selector drift: same button "Sign in" in <form>, testId renamed
        {
          role: 'button',
          name: 'Sign in',
          tag: 'button',
          landmark: 'form',
          testId: 'auth-submit-btn',
        },
        // 2. Copy drift: same testId "cta-trial", label changed
        {
          role: 'button',
          name: 'Get started free',
          tag: 'button',
          landmark: 'main',
          testId: 'cta-trial',
        },
        // 3. Structural removal: "Reset password" link disappeared completely
      ],
    },
  ];

  it('classifies selector-drift (with self-heal patch), copy-drift, and structural-removal accurately', () => {
    const drift = attributeSemanticDrift(priorSnapshots, currentSnapshots);
    assert.ok(drift, 'Expected drift summary');
    assert.equal(drift.routesCompared, 1);
    assert.equal(drift.selectorDriftCount, 1);
    assert.equal(drift.copyDriftCount, 1);
    assert.equal(drift.structuralRemovalCount, 1);

    const selItem = drift.items.find((i) => i.kind === 'selector-drift');
    assert.ok(selItem?.suggestedSelectorPatch);
    assert.equal(selItem.suggestedSelectorPatch.fromSelector, '[data-testid="login-submit-v1"]');
    assert.equal(selItem.suggestedSelectorPatch.toSelector, '[data-testid="auth-submit-btn"]');
    assert.equal(
      selItem.suggestedSelectorPatch.fallbackRoleSelector,
      "getByRole('button', { name: 'Sign in' })"
    );

    const copyItem = drift.items.find((i) => i.kind === 'copy-drift');
    assert.equal(copyItem?.priorName, 'Start free trial');
    assert.equal(copyItem?.currentName, 'Get started free');

    const remItem = drift.items.find((i) => i.kind === 'structural-removal');
    assert.equal(remItem?.priorName, 'Reset password');
  });

  it('clean identical-snapshot twin produces 0 drift items', () => {
    const clean = attributeSemanticDrift(priorSnapshots, priorSnapshots);
    assert.ok(clean);
    assert.equal(clean.selectorDriftCount, 0);
    assert.equal(clean.copyDriftCount, 0);
    assert.equal(clean.structuralRemovalCount, 0);
    assert.deepEqual(clean.items, []);
  });

  it('flows through analyzeRunDiff and formatAnalyzeDiffMarkdown cleanly', () => {
    const fromReport = GapAnalysisSchema.parse({
      analyzedAt: '2026-12-10T01:00:00.000Z',
      mode: 'url-only',
      releaseConfidence: 92,
      coveragePagesScanned: 1,
      coverageBudgetExceeded: false,
      gaps: [],
      scenarios: [],
      generatedTests: [],
      semanticSnapshots: priorSnapshots,
    });
    const toReport = GapAnalysisSchema.parse({
      analyzedAt: '2026-12-10T02:00:00.000Z',
      mode: 'url-only',
      releaseConfidence: 92,
      coveragePagesScanned: 1,
      coverageBudgetExceeded: false,
      gaps: [],
      scenarios: [],
      generatedTests: [],
      semanticSnapshots: currentSnapshots,
    });

    const diff = analyzeRunDiff(fromReport, toReport);
    assert.equal(diff.semanticDrift?.selectorDriftCount, 1);
    const md = formatAnalyzeDiffMarkdown(diff);
    assert.ok(md.includes('Semantic & Selector Drift Attribution'));
    assert.ok(md.includes('[data-testid="auth-submit-btn"]'));
  });
});
