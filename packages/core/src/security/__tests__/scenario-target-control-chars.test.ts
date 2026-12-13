import test from 'node:test';
import assert from 'node:assert/strict';
import { isSafeScenarioNetworkTarget } from '../scenario-sanitizer.js';
import { PlaywrightAdapter } from '../../adapters/playwright-adapter.js';
import { CypressE2EAdapter } from '../../adapters/cypress-e2e-adapter.js';
import type { NeutralScenario } from '../../schemas/gap-analysis.schema.js';

// URL parsing strips ASCII tab/newline anywhere and leading C0 controls, so a raw string that
// looks app-relative ("/\t/host/path") can resolve scheme-relative and leave the origin.

const OFF_ORIGIN = [
  '/\t/evil.example/path',
  '/\t\\evil.example/path',
  '/\x0b/evil.example',
  '/\x1f/evil.example',
  '/\x7f/evil.example',
  '/\t\t/evil.example',
];

test('isSafeScenarioNetworkTarget rejects control-character targets that resolve off origin', () => {
  for (const target of OFF_ORIGIN) {
    assert.equal(isSafeScenarioNetworkTarget(target), false, JSON.stringify(target));
  }
});

test('isSafeScenarioNetworkTarget still accepts ordinary app-relative targets', () => {
  for (const target of ['/', '/app/path', '/api/v1/items?q=1#x', '/a b/c', '/%5C%5Cevil.example']) {
    assert.equal(isSafeScenarioNetworkTarget(target), true, JSON.stringify(target));
  }
});

function scenarioWith(target: string): NeutralScenario {
  return {
    id: 'tab-target',
    title: 'tab target',
    description: 'tab target',
    targetPath: '/',
    steps: [
      { action: 'navigate', target, description: 'go' },
      { action: 'api-call', target, description: 'call' },
    ],
    recommendations: [],
    sourceGapIds: [],
  } as NeutralScenario;
}

test('generated navigate and api-call steps quarantine a tab-prefixed scheme-relative target', () => {
  const pw = new PlaywrightAdapter().renderAll([scenarioWith('/\t/evil.example/path')]);
  const cy = new CypressE2EAdapter().renderAll([scenarioWith('/\t/evil.example/path')]);
  for (const spec of [...pw, ...cy]) {
    assert.doesNotMatch(spec.code, /page\.goto\("\/\\t/);
    assert.doesNotMatch(spec.code, /cy\.(?:visit|request)\("\/\\t/);
    assert.doesNotMatch(spec.code, /request\.(?:get|post)\("\/\\t/);
  }
});
