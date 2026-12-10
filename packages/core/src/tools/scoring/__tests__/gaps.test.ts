import test from 'node:test';
import assert from 'node:assert/strict';
import { computeCoverageScore, computeQualityScoreFromGaps } from '../gaps.js';
import type { RouteInventory, Route } from '../../../schemas/route-inventory.schema.js';
import type { Gap } from '../../../schemas/gap-analysis.schema.js';

function routesInv(partial: Partial<RouteInventory> & Pick<RouteInventory, 'routes'>): RouteInventory {
  return {
    scannedAt: new Date().toISOString(),
    baseUrl: 'https://example.com',
    pagesSkipped: 0,
    budgetExceeded: false,
    ...partial,
  };
}

test('computeCoverageScore is 100 when all discovered routes were scanned', () => {
  assert.equal(computeCoverageScore(routesInv({ routes: [{ path: '/' } as Route], pagesSkipped: 0 })), 100);
});

test('computeCoverageScore is proportional when some routes were skipped', () => {
  assert.equal(
    computeCoverageScore(
      routesInv({
        routes: [{ path: '/a' } as Route, { path: '/b' } as Route, { path: '/c' } as Route],
        pagesSkipped: 7,
      })
    ),
    30
  );
});

test('computeCoverageScore is 0 when nothing was scanned and nothing skipped', () => {
  assert.equal(computeCoverageScore(routesInv({ routes: [], pagesSkipped: 0 })), 0);
});

test('computeQualityScoreFromGaps is 100 for no gaps', () => {
  assert.equal(computeQualityScoreFromGaps([]), 100);
});

test('computeQualityScoreFromGaps reflects high-severity weighting', () => {
  const g: Gap[] = [{ id: '1', path: '/', severity: 'high', reason: 'x', category: 'console-error' }];
  assert.equal(computeQualityScoreFromGaps(g), 80);
});

test('computeQualityScoreFromGaps penalizes critical findings', () => {
  const g: Gap[] = [{ id: '1', path: '/', severity: 'critical', reason: 'c', category: 'a11y' }];
  assert.equal(computeQualityScoreFromGaps(g), 75);
});

test('computeQualityScoreFromGaps applies diminishing penalty for identical global a11y rule across routes', () => {
  const repeatedGlobalHeaderViolation: Gap[] = ['/a', '/b', '/c', '/d', '/e', '/f'].map((path, idx) => ({
    id: String(idx + 1),
    path,
    severity: 'high',
    reason: 'A11y violation color-contrast (serious): https://dequeuniversity.com/rules/axe/4.9/color-contrast',
    category: 'a11y',
  }));
  // First route: -20; next 4 routes: -5 each (0.25x); 6th route capped -> 100 - 40 = 60 (instead of crashing to 0)
  assert.equal(computeQualityScoreFromGaps(repeatedGlobalHeaderViolation), 60);

  // Distinct route-specific console errors still incur full per-route penalty
  const distinctRouteCrashes: Gap[] = ['/a', '/b', '/c'].map((path, idx) => ({
    id: String(idx + 10),
    path,
    severity: 'high',
    reason: 'Console errors detected (1)',
    category: 'console-error',
  }));
  assert.equal(computeQualityScoreFromGaps(distinctRouteCrashes), 40);
});
