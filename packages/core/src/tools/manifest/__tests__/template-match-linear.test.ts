import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultProductManifest, validateArtifactAgainstStandards } from '../../../index.js';

// Caller-supplied branch / ticket templates must be matched in linear time: repeated adjacent
// placeholders or wildcards followed by an absent suffix must not trigger regex backtracking.

const BUDGET_MS = 1_500;

function manifestWith(fixBranchPattern: string, titleTemplate: string) {
  return createDefaultProductManifest({
    standards: {
      codeAndPr: {
        commitConvention: 'conventional-commits',
        allowedCommitTypes: ['feat', 'fix'],
        fixBranchPattern,
        targetBranch: 'main',
        agentRulesMarkdown: '',
      },
      tickets: {
        titleTemplate,
        severityMapping: { critical: 'P0', high: 'P1', medium: 'P2', low: 'P3' },
        defaultLabels: [],
        includeCodeDiffInTicket: false,
      },
    },
  } as Parameters<typeof createDefaultProductManifest>[0]);
}

function timed<T>(fn: () => T): { value: T; ms: number } {
  const t0 = performance.now();
  const value = fn();
  return { value, ms: performance.now() - t0 };
}

describe('standards template matching is linear', () => {
  it('repeated branch placeholders followed by an absent suffix complete promptly', () => {
    const m = manifestWith(`fix/${'{a}'.repeat(30)}#`, '[{severity}] {area}: {summary}');
    const { value, ms } = timed(() =>
      validateArtifactAgainstStandards(m, { kind: 'branch_name', content: `fix/${'a'.repeat(240)}` })
    );
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)}ms`);
    assert.equal(value.violations[0]?.code, 'BRANCH_PATTERN_MISMATCH');
  });

  it('repeated branch wildcards followed by an absent suffix complete promptly', () => {
    const m = manifestWith(`fix/${'*'.repeat(1)}${'?*'.repeat(30)}#`, '[{severity}] {area}: {summary}');
    const { value, ms } = timed(() =>
      validateArtifactAgainstStandards(m, { kind: 'branch_name', content: `fix/${'a'.repeat(240)}` })
    );
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)}ms`);
    assert.equal(value.violations[0]?.code, 'BRANCH_PATTERN_MISMATCH');
  });

  it('repeated ticket placeholders followed by an absent suffix complete promptly', () => {
    const m = manifestWith('fix/*', `${'{x}'.repeat(30)}]`);
    const { value, ms } = timed(() =>
      validateArtifactAgainstStandards(m, { kind: 'bug_ticket', content: `${'a'.repeat(499)}\n\nbody` })
    );
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)}ms`);
    assert.ok(value.violations.some((v) => v.code === 'TICKET_TITLE_TEMPLATE_MISMATCH'));
  });

  it('separated ticket placeholders over many delimiters complete promptly', () => {
    const m = manifestWith('fix/*', `${'{x}:'.repeat(12)}#`);
    const { value, ms } = timed(() =>
      validateArtifactAgainstStandards(m, { kind: 'bug_ticket', content: `${':'.repeat(499)}\n` })
    );
    assert.ok(ms < BUDGET_MS, `took ${ms.toFixed(0)}ms`);
    assert.ok(value.violations.some((v) => v.code === 'TICKET_TITLE_TEMPLATE_MISMATCH'));
  });

  it('keeps ordinary branch template semantics', () => {
    const cases: Array<[string, string, boolean]> = [
      ['fix/*', 'fix/a-b', true],
      ['fix/*', 'fix/scope/a-b', true],
      ['fix/*', 'feat/a-b', false],
      ['fix/*/x', 'fix/a/x', true],
      ['fix/*/x', 'fix/a/b/x', false],
      ['fix/{ticket}-{slug}', 'fix/QA-42-checkout-button', true],
      ['fix/{ticket}-{slug}', 'fix/QA42', false],
      ['fix/<id>', 'fix/abc', true],
      ['fix/**', 'fix/a/b/c', true],
      ['fix/v?', 'fix/v1', true],
      ['fix/v?', 'fix/v12', false],
      ['release.1', 'release.1', true],
      ['release.1', 'releasex1', false],
    ];
    for (const [pattern, branch, ok] of cases) {
      const res = validateArtifactAgainstStandards(manifestWith(pattern, '{summary}'), {
        kind: 'branch_name',
        content: branch,
      });
      assert.equal(res.ok, ok, `${pattern} vs ${branch}`);
    }
  });

  it('keeps ordinary ticket template semantics, including the severity capture', () => {
    const m = manifestWith('fix/*', '[{severity}] {area}: {summary}');
    assert.equal(
      validateArtifactAgainstStandards(m, { kind: 'bug_ticket', content: '# [P1] Checkout: Button stays disabled\n' }).ok,
      true
    );
    const badSev = validateArtifactAgainstStandards(m, { kind: 'bug_ticket', content: '[P9] Checkout: x\n' });
    assert.ok(badSev.violations.some((v) => v.code === 'TICKET_SEVERITY_MISMATCH'));
    const badShape = validateArtifactAgainstStandards(m, { kind: 'bug_ticket', content: 'P1 Checkout x\n' });
    assert.ok(badShape.violations.some((v) => v.code === 'TICKET_TITLE_TEMPLATE_MISMATCH'));
    // The severity placeholder never spans a closing bracket: "[P1] x] y: z" captures "P1".
    const lazy = validateArtifactAgainstStandards(m, { kind: 'bug_ticket', content: '[P1] a] b: c\n' });
    assert.ok(!lazy.violations.some((v) => v.code === 'TICKET_SEVERITY_MISMATCH'));
  });
});
