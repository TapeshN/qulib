import test from 'node:test';
import assert from 'node:assert/strict';
import { computeApiCoverage, REBALANCED_WEIGHTS, W_API_COVERAGE } from '../api-coverage.js';
import type { RepoAnalysis } from '../../../schemas/repo-analysis.schema.js';
import type { ApiSurface, DiscoveredEndpoint } from '../../repo/api-surface.js';

function baseRepo(overrides: Partial<RepoAnalysis> = {}): RepoAnalysis {
  return {
    scannedAt: new Date().toISOString(),
    repoPath: '/tmp/fake-repo',
    routes: [],
    testFiles: [],
    missingTestIds: [],
    interactiveTsxFilesScanned: 0,
    cypressStructure: {
      detected: false,
      hasCommandsFile: false,
      existingE2eFiles: [],
      existingComponentFiles: [],
    },
    ...overrides,
  };
}

function baseSurface(endpoints: DiscoveredEndpoint[], overrides: Partial<ApiSurface> = {}): ApiSurface {
  return {
    discoveredAt: new Date().toISOString(),
    repoPath: '/tmp/fake-repo',
    endpoints,
    openApiSpecsFound: 0,
    tier3Enabled: false,
    ...overrides,
  };
}

function ep(
  method: DiscoveredEndpoint['method'],
  path: string,
  sourceFile = 'app/api/test/route.ts',
  tier: DiscoveredEndpoint['sourceTier'] = 'framework'
): DiscoveredEndpoint {
  return { method, path, sourceFile, sourceTier: tier, confidence: 'high' };
}

// ---------------------------------------------------------------------------
// Not-applicable: no endpoints
// ---------------------------------------------------------------------------

test('api-test-coverage is not_applicable when no endpoints discovered', () => {
  const result = computeApiCoverage(baseRepo(), baseSurface([]));
  const dim = result.dimension;
  assert.equal(dim.dimension, 'api-test-coverage');
  assert.equal(dim.applicability, 'not_applicable');
  assert.equal(dim.score, 0);
  assert.ok(typeof dim.reason === 'string' && dim.reason.length > 0, 'reason must be set');
  assert.ok(typeof dim.guidance === 'string' && dim.guidance.length > 0, 'guidance must be set');
  assert.equal(result.endpointCoverage.length, 0);
});

// ---------------------------------------------------------------------------
// Score computation
// ---------------------------------------------------------------------------

test('score is 100 when all endpoints are covered', () => {
  const repo = baseRepo({
    testFiles: [
      { file: 'tests/users.test.ts', type: 'vitest', coveredPaths: ['/api/users'] },
    ],
  });
  const surface = baseSurface([ep('GET', '/api/users')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.dimension.score, 100);
  assert.equal(result.untestedHighSeverityCount, 0);
  assert.equal(result.untestedMediumSeverityCount, 0);
});

test('score is 0 when no endpoints are covered', () => {
  const repo = baseRepo({ testFiles: [] });
  const surface = baseSurface([ep('POST', '/api/orders'), ep('DELETE', '/api/orders')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.dimension.score, 0);
  assert.equal(result.untestedHighSeverityCount, 2, 'POST and DELETE are high severity');
  assert.equal(result.untestedMediumSeverityCount, 0);
});

test('score is proportional: 1 of 2 covered = 50', () => {
  const repo = baseRepo({
    testFiles: [
      // users.test.ts covers /api/users (GET), but billing has no test
      { file: 'tests/users.test.ts', type: 'vitest', coveredPaths: ['/api/users'] },
    ],
  });
  const surface = baseSurface([ep('GET', '/api/users'), ep('DELETE', '/api/billing')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.dimension.score, 50);
  assert.equal(result.untestedHighSeverityCount, 1, 'DELETE /api/billing is high severity');
});

// ---------------------------------------------------------------------------
// Coverage matching
// ---------------------------------------------------------------------------

test('direct coveredPath match covers an endpoint', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/ping.test.ts', type: 'vitest', coveredPaths: ['/api/ping'] }],
  });
  const surface = baseSurface([ep('GET', '/api/ping')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.endpointCoverage[0]?.covered, true);
  assert.equal(result.endpointCoverage[0]?.coveringTestFile, 'tests/ping.test.ts');
});

test('heuristic: test filename token match covers endpoint', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/orders.test.ts', type: 'vitest', coveredPaths: [] }],
  });
  // GET: filename heuristics apply to read endpoints only (write methods need method evidence).
  const surface = baseSurface([ep('GET', '/api/orders')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.endpointCoverage[0]?.covered, true,
    'filename token "orders" should match GET /api/orders');
});

test('endpoint is NOT covered when no coveredPaths or filename match', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/auth.test.ts', type: 'vitest', coveredPaths: ['/login'] }],
  });
  const surface = baseSurface([ep('DELETE', '/api/billing')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.endpointCoverage[0]?.covered, false);
  assert.equal(result.untestedHighSeverityCount, 1);
});

// ---------------------------------------------------------------------------
// Severity classification
// ---------------------------------------------------------------------------

test('POST/PUT/DELETE/PATCH endpoints are high severity', () => {
  const surface = baseSurface([
    ep('POST', '/api/x'),
    ep('PUT', '/api/x'),
    ep('DELETE', '/api/x'),
    ep('PATCH', '/api/x'),
  ]);
  const result = computeApiCoverage(baseRepo(), surface);
  for (const cov of result.endpointCoverage) {
    assert.equal(cov.severity, 'high', `expected high for ${cov.method}`);
  }
});

test('GET endpoints are medium severity', () => {
  const surface = baseSurface([ep('GET', '/api/users')]);
  const result = computeApiCoverage(baseRepo(), surface);
  assert.equal(result.endpointCoverage[0]?.severity, 'medium');
});

// ---------------------------------------------------------------------------
// Evidence and recommendations
// ---------------------------------------------------------------------------

test('evidence lists per-endpoint coverage status', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/users.test.ts', type: 'vitest', coveredPaths: ['/api/users'] }],
  });
  const surface = baseSurface([ep('GET', '/api/users'), ep('POST', '/api/orders')]);
  const result = computeApiCoverage(repo, surface);
  const evText = result.dimension.evidence.join(' ');
  assert.ok(evText.includes('/api/users'), 'evidence should mention /api/users');
  assert.ok(evText.includes('/api/orders'), 'evidence should mention /api/orders');
});

test('OpenAPI spec note appears in evidence when specs are found', () => {
  const surface = baseSurface([ep('GET', '/api/ping', 'openapi.yaml', 'openapi')], {
    openApiSpecsFound: 1,
  });
  const result = computeApiCoverage(baseRepo(), surface);
  const evText = result.dimension.evidence[0] ?? '';
  assert.ok(evText.includes('OpenAPI'), `expected "OpenAPI" in evidence[0], got: ${evText}`);
});

test('recommendations list untested high-severity endpoints', () => {
  const surface = baseSurface([ep('DELETE', '/api/users')]);
  const result = computeApiCoverage(baseRepo(), surface);
  assert.ok(result.dimension.recommendations.length > 0, 'should have recommendations');
  assert.ok(
    result.dimension.recommendations[0]?.includes('supertest') ||
    result.dimension.recommendations[0]?.includes('POST/PUT/DELETE'),
    `expected recommendation to mention mutation methods, got: ${result.dimension.recommendations[0]}`
  );
});

// ---------------------------------------------------------------------------
// Weight constants
// ---------------------------------------------------------------------------

test('W_API_COVERAGE is 0.15', () => {
  assert.equal(W_API_COVERAGE, 0.15);
});

test('REBALANCED_WEIGHTS sum to 0.85 (leaving room for api-test-coverage 0.15)', () => {
  const sum = Object.values(REBALANCED_WEIGHTS).reduce((a, b) => a + b, 0);
  assert.ok(
    Math.abs(sum - 0.85) < 0.001,
    `REBALANCED_WEIGHTS should sum to 0.85, got ${sum}`
  );
});

test('all 7 weights sum to 1.0 when combined', () => {
  const combinedSum = Object.values(REBALANCED_WEIGHTS).reduce((a, b) => a + b, 0) + W_API_COVERAGE;
  assert.ok(
    Math.abs(combinedSum - 1.0) < 0.001,
    `All 7 dimension weights should sum to 1.0, got ${combinedSum}`
  );
});

// ---------------------------------------------------------------------------
// Dimension shape
// ---------------------------------------------------------------------------

test('dimension result carries the required schema fields', () => {
  const surface = baseSurface([ep('GET', '/api/test')]);
  const result = computeApiCoverage(baseRepo(), surface);
  assert.equal(result.dimension.dimension, 'api-test-coverage');
  assert.equal(result.dimension.weight, 0.15);
  assert.ok(Array.isArray(result.dimension.evidence));
  assert.ok(Array.isArray(result.dimension.recommendations));
});

// ---------------------------------------------------------------------------
// Fail closed — generic path segments are not endpoint-specific evidence
// ---------------------------------------------------------------------------

test('generic tests/api/ping.test.ts does not cover unrelated /api/orders GET or POST', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/api/ping.test.ts', type: 'vitest', coveredPaths: [] }],
  });
  const surface = baseSurface([ep('GET', '/api/orders'), ep('POST', '/api/orders')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.endpointCoverage.filter((e) => e.covered).length, 0);
  assert.equal(result.dimension.score, 0);
  assert.equal(result.untestedHighSeverityCount, 1);
  assert.equal(result.untestedMediumSeverityCount, 1);
});

test('versioned generic segments (/api/v1) in a test filename do not cover every /api/v1 endpoint', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/api/v1/health.test.ts', type: 'vitest', coveredPaths: [] }],
  });
  const surface = baseSurface([ep('DELETE', '/api/v1/accounts')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.endpointCoverage[0]?.covered, false);
});

test('a test that only references the generic /api prefix does not cover /api/orders', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/smoke.test.ts', type: 'vitest', coveredPaths: ['/api'] }],
  });
  const surface = baseSurface([ep('POST', '/api/orders')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.endpointCoverage[0]?.covered, false);
});

test('an endpoint-specific filename still covers its endpoint under /api', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/api/orders.test.ts', type: 'vitest', coveredPaths: [] }],
  });
  const surface = baseSurface([ep('GET', '/api/orders')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.endpointCoverage[0]?.covered, true);
});

// ---------------------------------------------------------------------------
// Method evidence — write methods need explicit matching method evidence
// ---------------------------------------------------------------------------

test('a test with path evidence but no method evidence covers GET only, never POST', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/orders.test.ts', type: 'vitest', coveredPaths: ['/api/orders'] }],
  });
  const surface = baseSurface([ep('GET', '/api/orders'), ep('POST', '/api/orders')]);
  const result = computeApiCoverage(repo, surface);
  const byMethod = new Map(result.endpointCoverage.map((e) => [e.method, e.covered]));
  assert.equal(byMethod.get('GET'), true);
  assert.equal(byMethod.get('POST'), false, 'POST needs explicit POST evidence');
  assert.equal(result.untestedHighSeverityCount, 1);
});

test('a filename heuristic match never covers a write method', () => {
  const repo = baseRepo({
    testFiles: [{ file: 'tests/orders.test.ts', type: 'vitest', coveredPaths: [] }],
  });
  const result = computeApiCoverage(repo, baseSurface([ep('DELETE', '/api/orders')]));
  assert.equal(result.endpointCoverage[0]?.covered, false);
});

test('explicit POST evidence covers POST but not DELETE on the same route', () => {
  const repo = baseRepo({
    testFiles: [
      {
        file: 'tests/orders.test.ts',
        type: 'vitest',
        coveredPaths: ['/api/orders'],
        methodEvidence: [{ method: 'POST', path: '/api/orders' }],
      },
    ],
  });
  const surface = baseSurface([ep('POST', '/api/orders'), ep('DELETE', '/api/orders')]);
  const result = computeApiCoverage(repo, surface);
  const byMethod = new Map(result.endpointCoverage.map((e) => [e.method, e.covered]));
  assert.equal(byMethod.get('POST'), true);
  assert.equal(byMethod.get('DELETE'), false);
});

test('method evidence on a concrete path covers the matching dynamic route', () => {
  const repo = baseRepo({
    testFiles: [
      {
        file: 'tests/orders.test.ts',
        type: 'vitest',
        coveredPaths: ['/api/orders/42'],
        methodEvidence: [{ method: 'PATCH', path: '/api/orders/42' }],
      },
    ],
  });
  const surface = baseSurface([ep('PATCH', '/api/orders/[id]'), ep('PATCH', '/api/users/[id]')]);
  const result = computeApiCoverage(repo, surface);
  assert.equal(result.endpointCoverage.find((e) => e.path === '/api/orders/[id]')?.covered, true);
  assert.equal(result.endpointCoverage.find((e) => e.path === '/api/users/[id]')?.covered, false);
});
