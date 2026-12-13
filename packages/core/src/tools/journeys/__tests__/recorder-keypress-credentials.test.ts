import test from 'node:test';
import assert from 'node:assert/strict';
import { importRecorderFlow } from '../recorder-import.js';
import { CypressE2EAdapter } from '../../../adapters/cypress-e2e-adapter.js';
import { PlaywrightAdapter } from '../../../adapters/playwright-adapter.js';
import type { NeutralScenario } from '../../../schemas/gap-analysis.schema.js';

/**
 * A password typed as printable keyDown events becomes one key-press step per character. Each
 * single character passes every whole-value secret check, so the Cypress adapter used to write the
 * password out as an ordered series of `.type("x")` calls.
 */

const PASSWORD = 'Hunter42';

function keyDowns(value: string) {
  return [...value].flatMap((key) => [
    { type: 'keyDown', key },
    { type: 'keyUp', key },
  ]);
}

/** True when the characters of `secret` appear, in order, as single-key literals in `code`. */
function reassembles(code: string, secret: string): boolean {
  const chars = [...code.matchAll(/\.(?:type|press)\("((?:[^"\\]|\\.){1})"\)/g)].map((m) => m[1]).join('');
  return chars.includes(secret);
}

test('printable keyDown events on an opaque auth field never reconstruct the password in generated source', () => {
  const { scenario } = importRecorderFlow({
    title: 'Sign in',
    steps: [
      { type: 'navigate', url: 'https://app.example.test/login' },
      { type: 'change', selectors: [['#email']], value: 'user@example.test' },
      { type: 'click', selectors: [['#f2']] },
      ...keyDowns(PASSWORD),
      { type: 'keyDown', key: 'Enter' },
    ],
  });
  for (const adapter of [new CypressE2EAdapter(), new PlaywrightAdapter()]) {
    const { code } = adapter.render(scenario);
    assert.ok(!reassembles(code, PASSWORD), `${adapter.constructor.name} source reconstructs the password:\n${code}`);
  }
  // The Enter that submits the form is not a typed character and is kept.
  assert.ok(scenario.steps.some((s) => s.action === 'key-press' && s.value === 'Enter'));
});

test('a direct NeutralScenario key-press sequence is redacted the same way', () => {
  const scenario: NeutralScenario = {
    id: 'direct-keypress',
    title: 'Neutral flow',
    description: 'typing',
    targetPath: '/reports',
    steps: [...PASSWORD].map((ch) => ({
      action: 'key-press' as const,
      target: '#x9',
      value: ch,
      description: `Press ${ch} on #x9`,
    })),
    tags: [],
    recommendations: [],
    sourceGapIds: [],
  };
  const { code } = new CypressE2EAdapter().render(scenario);
  assert.ok(!reassembles(code, PASSWORD), `direct key-press path reconstructs the password:\n${code}`);
});

test('non-secret shortcut keys outside a credential context are preserved', () => {
  const { scenario } = importRecorderFlow({
    title: 'Mail shortcuts',
    steps: [
      { type: 'navigate', url: 'https://app.example.test/inbox' },
      { type: 'click', selectors: [['aria/Inbox']] },
      { type: 'keyDown', key: 'j' },
      { type: 'keyUp', key: 'j' },
      { type: 'keyDown', key: 'k' },
      { type: 'keyUp', key: 'k' },
    ],
  });
  const keys = scenario.steps.filter((s) => s.action === 'key-press').map((s) => s.value);
  assert.deepEqual(keys, ['j', 'k']);
  const { code } = new CypressE2EAdapter().render(scenario);
  assert.ok(code.includes('.type("j")') && code.includes('.type("k")'));
});
