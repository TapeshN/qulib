/**
 * Fail-closed checks for the deterministic Post-Run Judge and the Red->Green proof gate.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePostRunVerdict } from '../post-run-judge.js';

// ---------------------------------------------------------------------------
// Post-run judge: unexpected 401/403/404 on a passed run is never a clean ship
// ---------------------------------------------------------------------------

test('passed run with an unexpected protected-route 403 does not ship', () => {
  const r = evaluatePostRunVerdict({
    scenarioId: 'admin-dashboard-loads',
    runnerReportedStatus: 'passed',
    httpResponses: [
      { url: 'https://app.example.test/dashboard', status: 200 },
      { url: 'https://app.example.test/api/admin/stats', status: 403 },
    ],
  });
  assert.notEqual(r.shipGate, 'ship');
  assert.notEqual(r.verdict, 'clean_pass');
  assert.ok(r.evidence.some((e) => /403/.test(e)));
});

test('passed run with an unexpected 401 does not ship', () => {
  const r = evaluatePostRunVerdict({
    scenarioId: 'profile-save',
    runnerReportedStatus: 'passed',
    httpResponses: [{ url: 'https://app.example.test/api/profile', status: 401, method: 'PUT' }],
  });
  assert.equal(r.shipGate, 'no_ship');
});

test('an expected 403 in a negative authorization test remains a clean pass', () => {
  const r = evaluatePostRunVerdict({
    scenarioId: 'guest-cannot-open-admin',
    runnerReportedStatus: 'passed',
    expectedHttpStatuses: [403],
    httpResponses: [{ url: 'https://app.example.test/api/admin/stats', status: 403 }],
  });
  assert.equal(r.verdict, 'clean_pass');
  assert.equal(r.shipGate, 'ship');
});

test('a 404 for a static asset (favicon) does not block a clean pass', () => {
  const r = evaluatePostRunVerdict({
    scenarioId: 'home-loads',
    runnerReportedStatus: 'passed',
    httpResponses: [
      { url: 'https://app.example.test/', status: 200 },
      { url: 'https://app.example.test/favicon.ico', status: 404 },
    ],
  });
  assert.equal(r.shipGate, 'ship');
});
