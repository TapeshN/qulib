import test from 'node:test';
import assert from 'node:assert/strict';
import { importRecorderFlow } from '../recorder-import.js';
import { generateCypressSuite } from '../generate-cypress-suite.js';
import { CypressE2EAdapter } from '../../../adapters/cypress-e2e-adapter.js';
import { PlaywrightAdapter } from '../../../adapters/playwright-adapter.js';
import type { NeutralScenario } from '../../../schemas/gap-analysis.schema.js';

/**
 * A recorded navigation can carry a reusable token under any query name. A fixed list of
 * credential names (`token`, `api_key`, ...) misses `apiToken`, and the value used to be written
 * into `cy.visit(...)`. Only query parameters on an explicit non-secret list survive into source.
 */

const URL_VALUE = 'fake-reusable-url-value';

test('a Recorder navigation token under an unlisted query name never reaches generated source', () => {
  const flow = {
    title: 'Open billing',
    steps: [
      { type: 'navigate', url: `https://app.example.test/billing?apiToken=${URL_VALUE}&tab=invoices&page=2` },
      { type: 'click', selectors: [['aria/Invoices']] },
    ],
  };
  const { scenario, warnings } = importRecorderFlow(flow);
  assert.equal(scenario.steps[0]?.target, '/billing?tab=invoices&page=2');
  assert.ok(!JSON.stringify(scenario).includes(URL_VALUE));
  assert.ok(warnings.some((w) => /stripped credential\/token URL components/.test(w)));

  const suite = generateCypressSuite([{ source: 'billing.json', raw: flow }]);
  assert.ok(suite.specs.length > 0);
  for (const spec of suite.specs) {
    assert.ok(!spec.code.includes(URL_VALUE), `written Cypress spec embeds the token:\n${spec.code}`);
  }
  assert.ok(!new PlaywrightAdapter().render(scenario).code.includes(URL_VALUE));
});

test('the scenario sanitizer drops credential-shaped query names it has no exact entry for', () => {
  const scenario: NeutralScenario = {
    id: 'direct-nav',
    title: 'Direct navigation',
    description: 'visit',
    targetPath: '/billing',
    steps: [
      { action: 'navigate', target: `/billing?apiToken=${URL_VALUE}&tab=invoices`, description: 'Navigate to billing' },
      { action: 'navigate', target: `/files?accessKey=${URL_VALUE}`, description: 'Navigate to files' },
    ],
    tags: [],
    recommendations: [],
    sourceGapIds: [],
  };
  const { code } = new CypressE2EAdapter().render(scenario);
  assert.ok(!code.includes(URL_VALUE), `direct scenario embeds the token:\n${code}`);
  assert.ok(code.includes('cy.visit("/billing?tab=invoices")'), code);
});
