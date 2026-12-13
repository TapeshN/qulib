import test from 'node:test';
import assert from 'node:assert/strict';
import { importRecorderFlow, RECORDER_REDACTED_CREDENTIAL_PLACEHOLDER } from '../recorder-import.js';
import { PlaywrightAdapter } from '../../../adapters/playwright-adapter.js';
import { CypressE2EAdapter } from '../../../adapters/cypress-e2e-adapter.js';

/**
 * A Recorder `change` step carries whatever the user typed. When the field is opaque (`#f2`) and
 * the journey looks neutral, nothing marks a low-entropy password as a secret, and it used to be
 * written into the generated test as a literal. A typed value now stays in generated source only
 * when the field is verifiably non-secret (search, quantity, country, email, ...).
 */

const SYNTHETIC_PASSWORD = 'maplesyrup';

test('a password typed into an opaque Recorder field never reaches generated source', () => {
  const { scenario, warnings } = importRecorderFlow({
    title: 'Weekly report',
    steps: [
      { type: 'navigate', url: 'https://app.example.test/reports' },
      { type: 'change', selectors: [['#f2']], value: SYNTHETIC_PASSWORD },
      { type: 'click', selectors: [['#go']] },
    ],
  });

  assert.ok(!JSON.stringify(scenario).includes(SYNTHETIC_PASSWORD), 'scenario steps and descriptions');
  assert.equal(scenario.steps[1]?.value, RECORDER_REDACTED_CREDENTIAL_PLACEHOLDER);
  assert.ok(warnings.some((w) => w.includes('#f2') && w.includes('redacted')));

  for (const adapter of [new PlaywrightAdapter(), new CypressE2EAdapter()]) {
    const { code } = adapter.render(scenario);
    assert.ok(!code.includes(SYNTHETIC_PASSWORD), `${adapter.constructor.name} source must not embed the value`);
  }
});

test('explicitly benign Recorder inputs stay usable in generated source', () => {
  const { scenario } = importRecorderFlow({
    title: 'Shop',
    steps: [
      { type: 'navigate', url: 'https://app.example.test/shop' },
      { type: 'change', selectors: [['aria/Search products'], ['#q']], value: 'blue shoes' },
      { type: 'change', selectors: [['#quantity']], value: '3' },
      { type: 'change', selectors: [['aria/Email'], ['#email']], value: 'buyer@example.test' },
    ],
  });
  assert.equal(scenario.steps[1]?.value, 'blue shoes');
  assert.equal(scenario.steps[2]?.value, '3');
  assert.equal(scenario.steps[3]?.value, 'buyer@example.test');

  const { code } = new PlaywrightAdapter().render(scenario);
  assert.ok(code.includes('blue shoes'));
});
