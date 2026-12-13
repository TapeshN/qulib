/**
 * @module tools/scoring/api-coverage
 *
 * Computes the `api-test-coverage` dimension for the automation maturity score.
 *
 * Weight: 0.15. The six existing dimensions have been rebalanced to sum to 1.0:
 *
 *   Before (sum = 1.0):
 *     test-coverage-breadth   0.28
 *     framework-adoption      0.22
 *     test-id-hygiene         0.18
 *     ci-integration          0.14
 *     auth-test-coverage      0.10
 *     component-test-ratio    0.08
 *                             ────
 *                             1.00
 *
 *   After (sum = 1.0, api-test-coverage added at 0.15):
 *     test-coverage-breadth   0.24   (-0.04)
 *     framework-adoption      0.19   (-0.03)
 *     test-id-hygiene         0.15   (-0.03)
 *     ci-integration          0.12   (-0.02)
 *     auth-test-coverage      0.09   (-0.01)
 *     component-test-ratio    0.06   (-0.02)
 *     api-test-coverage       0.15   (new)
 *                             ────
 *                             1.00
 *
 * Scoring rules:
 *   - If 0 API endpoints discovered → applicability = 'not_applicable' (excluded from denominator)
 *   - POST/PUT/PATCH/DELETE endpoints are covered ONLY by explicit method evidence
 *     (testFiles[].methodEvidence) for that method on a matching path (fail closed).
 *   - A test file "covers" a GET/HEAD endpoint if:
 *       (a) the endpoint path appears verbatim in the file's coveredPaths, OR
 *       (b) the file name contains an endpoint-specific token from the endpoint path
 *           (heuristic fallback; generic segments like `api`, `v1`, `rest` never count)
 *   - Each endpoint that is covered raises the score proportionally.
 *   - POST/PUT/DELETE endpoints are HIGH severity gaps when untested;
 *     GET endpoints are MEDIUM severity gaps when untested.
 *
 * Evidence is per-endpoint and contextual:
 *   "GET /api/users — found in app/api/users/route.ts, covered by tests/api/users.test.ts"
 *   "POST /api/orders — found in app/api/orders/route.ts, NOT covered"
 */

import type { RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
import type {
  AutomationMaturityDimension,
  AutomationMaturityApplicability,
} from '../../schemas/automation-maturity.schema.js';
import type { ApiSurface, DiscoveredEndpoint } from '../repo/api-surface.js';

export const W_API_COVERAGE = 0.15;

/**
 * Rebalanced weights for the original 6 dimensions (sum = 0.85).
 * Export these so automation-maturity.ts can import and use them.
 */
export const REBALANCED_WEIGHTS = {
  TEST_BREADTH: 0.24,
  FRAMEWORK: 0.19,
  TEST_ID: 0.15,
  CI: 0.12,
  AUTH_TESTS: 0.09,
  COMPONENT_RATIO: 0.06,
} as const;

export interface ApiEndpointCoverage {
  method: DiscoveredEndpoint['method'];
  path: string;
  sourceFile: string;
  sourceTier: DiscoveredEndpoint['sourceTier'];
  covered: boolean;
  coveringTestFile?: string;
  severity: 'high' | 'medium' | 'low';
}

export interface ApiCoverageResult {
  dimension: AutomationMaturityDimension;
  endpointCoverage: ApiEndpointCoverage[];
  untestedHighSeverityCount: number;
  untestedMediumSeverityCount: number;
}

/**
 * Pre-indexed O(T * P) lookup structure so matching E endpoints against T test files
 * runs in O(E * depth + T * P) instead of O(E * T * P) Cartesian scans.
 */
interface TestCoverageIndex {
  exactPathToTest: Map<string, string>;
  segmentToTest: Map<string, string>;
  nonSlashPrefixes: Array<{ prefix: string; file: string }>;
}

function buildTestCoverageIndex(testFiles: RepoAnalysis['testFiles']): TestCoverageIndex {
  const exactPathToTest = new Map<string, string>();
  const segmentToTest = new Map<string, string>();
  const nonSlashPrefixes: Array<{ prefix: string; file: string }> = [];
  const seenNonSlash = new Set<string>();

  for (const tf of testFiles) {
    for (const cp of tf.coveredPaths) {
      const norm = cp.toLowerCase();
      if (!exactPathToTest.has(norm)) {
        exactPathToTest.set(norm, tf.file);
      }
      // Track any coveredPath ending with '/' as a prefix candidate too
      const trimmed = norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
      if (!exactPathToTest.has(trimmed)) {
        exactPathToTest.set(trimmed, tf.file);
      }
      if (trimmed.length > 1 && !seenNonSlash.has(trimmed) && nonSlashPrefixes.length < 4000) {
        seenNonSlash.add(trimmed);
        nonSlashPrefixes.push({ prefix: trimmed, file: tf.file });
      }
    }
    const lowerFile = tf.file.toLowerCase();
    for (const token of lowerFile.split(/[^a-z0-9_-]+/)) {
      if (token.length > 2 && !segmentToTest.has(token)) {
        segmentToTest.set(token, tf.file);
      }
    }
    for (const subToken of lowerFile.split(/[^a-z0-9]+/)) {
      if (subToken.length > 2 && !segmentToTest.has(subToken)) {
        segmentToTest.set(subToken, tf.file);
      }
    }
  }
  return { exactPathToTest, segmentToTest, nonSlashPrefixes };
}

/**
 * Path segments shared by many unrelated endpoints (or by test-file naming conventions).
 * They are not endpoint-specific evidence: a test named `tests/api/ping.test.ts` or one that
 * only references `/api` must never mark every `/api/*` endpoint covered.
 */
const GENERIC_SEGMENTS = new Set([
  'api',
  'apis',
  'rest',
  'graphql',
  'internal',
  'public',
  'private',
  'app',
  'src',
  'pages',
  'route',
  'routes',
  'index',
  'test',
  'tests',
  'spec',
  'specs',
  'e2e',
  'integration',
  'unit',
]);

function isGenericSegment(segment: string): boolean {
  return GENERIC_SEGMENTS.has(segment) || /^v\d+$/.test(segment);
}

/** True when every non-empty segment of `prefix` is generic (e.g. `/api`, `/api/v1`). */
function isGenericPrefix(prefix: string): boolean {
  const segs = prefix.split('/').filter(Boolean);
  return segs.length === 0 || segs.every(isGenericSegment);
}

function findCoveringTestFile(
  endpoint: DiscoveredEndpoint,
  index: TestCoverageIndex,
  testFiles: RepoAnalysis['testFiles']
): string | undefined {
  const ep = endpoint.path.toLowerCase();

  // (a) O(1) exact match + O(depth) slash-boundary prefix match
  const exact = index.exactPathToTest.get(ep);
  if (exact) return exact;
  if (ep !== '/') {
    for (let idx = ep.indexOf('/', 1); idx !== -1; idx = ep.indexOf('/', idx + 1)) {
      const prefix = ep.slice(0, idx);
      if (isGenericPrefix(prefix)) continue;
      const prefixHit = index.exactPathToTest.get(prefix);
      if (prefixHit) return prefixHit;
    }
  }

  // (b) O(segments) test filename token match (falls back to substring match only for small test suites)
  const segments = ep
    .split('/')
    .filter((s) => s.length > 2 && !/^\[/.test(s) && !isGenericSegment(s));
  for (const seg of segments) {
    const tokenHit = index.segmentToTest.get(seg);
    if (tokenHit) return tokenHit;
  }
  if (segments.length > 0 && testFiles.length <= 200) {
    for (const tf of testFiles) {
      const lower = tf.file.toLowerCase();
      if (segments.some((seg) => lower.includes(seg))) {
        return tf.file;
      }
    }
  }
  return undefined;
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function splitPathSegments(path: string): string[] {
  return path
    .toLowerCase()
    .split(/[?#]/)[0]!
    .split('/')
    .filter(Boolean);
}

function isDynamicSegment(seg: string): boolean {
  return /^\[.*\]$/.test(seg) || seg.startsWith(':') || /^\{.*\}$/.test(seg) || /^\$\{.*\}$/.test(seg);
}

/** True when a concrete (or templated) request path from a test addresses the endpoint route. */
function requestPathMatchesEndpoint(requestPath: string, endpointPath: string): boolean {
  const req = splitPathSegments(requestPath);
  const ep = splitPathSegments(endpointPath);
  for (let i = 0; i < ep.length; i += 1) {
    const e = ep[i]!;
    if (/^\[\.\.\..*\]$/.test(e) || /^\[\[\.\.\..*\]\]$/.test(e)) return req.length >= i; // catch-all
    const r = req[i];
    if (r === undefined) return false;
    if (isDynamicSegment(e) || isDynamicSegment(r)) continue;
    if (r !== e) return false;
  }
  return req.length === ep.length;
}

/**
 * Fail closed for write methods: POST/PUT/PATCH/DELETE count as covered only when a test file
 * carries explicit method evidence for that method on a path matching the route. Path-only and
 * filename evidence covers GET/HEAD (and unknown-method) endpoints only.
 */
function findWriteMethodEvidence(
  endpoint: DiscoveredEndpoint,
  testFiles: RepoAnalysis['testFiles']
): string | undefined {
  for (const tf of testFiles) {
    for (const ev of tf.methodEvidence ?? []) {
      if (ev.method === endpoint.method && requestPathMatchesEndpoint(ev.path, endpoint.path)) {
        return tf.file;
      }
    }
  }
  return undefined;
}

function classifySeverity(method: DiscoveredEndpoint['method']): ApiEndpointCoverage['severity'] {
  if (method === 'POST' || method === 'PUT' || method === 'DELETE') return 'high';
  if (method === 'PATCH') return 'high';
  return 'medium';
}

export function computeApiCoverage(
  repo: RepoAnalysis,
  apiSurface: ApiSurface
): ApiCoverageResult {
  const endpoints = apiSurface.endpoints;
  const isIncomplete = Boolean(apiSurface.truncated || repo.truncated);
  const totalOmitted = (apiSurface.omittedCount ?? 0) + (repo.omittedCount ?? 0);
  const incompleteWarnings = [
    ...new Set([...(apiSurface.scanWarnings ?? []), ...(repo.scanWarnings ?? [])]),
  ];

  if (endpoints.length === 0 && isIncomplete) {
    const reason = `Repository or API discovery truncated (${Math.max(1, totalOmitted)} item(s) omitted); refusing to score partial inventory as complete coverage.`;
    const dim: AutomationMaturityDimension = {
      dimension: 'api-test-coverage',
      score: 0,
      weight: W_API_COVERAGE,
      evidence: [reason, ...incompleteWarnings],
      recommendations: [
        'Scope scan to a narrower subpackage or raise scan budgets so complete API surface inventory can be witnessed.',
      ],
      applicability: 'unknown' as AutomationMaturityApplicability,
      reason,
      guidance:
        'Incomplete repository/API inventories fail closed as unknown so release gates never treat truncated subsets as full coverage.',
    };
    return { dimension: dim, endpointCoverage: [], untestedHighSeverityCount: 0, untestedMediumSeverityCount: 0 };
  }

  // Not applicable when there are genuinely no API endpoints in a complete scan
  if (endpoints.length === 0) {
    const dim: AutomationMaturityDimension = {
      dimension: 'api-test-coverage',
      score: 0,
      weight: W_API_COVERAGE,
      evidence: ['No API endpoints discovered — api-test-coverage dimension does not apply.'],
      recommendations: [],
      applicability: 'not_applicable' as AutomationMaturityApplicability,
      reason: 'No API endpoints discovered — api-test-coverage dimension does not apply.',
      guidance:
        'No API endpoints were found. If this repo has REST endpoints, ensure they are declared in a supported framework (Next.js route.ts, Express, Fastify, NestJS) or an OpenAPI spec file.',
    };
    return { dimension: dim, endpointCoverage: [], untestedHighSeverityCount: 0, untestedMediumSeverityCount: 0 };
  }

  const coverageIndex = buildTestCoverageIndex(repo.testFiles);
  const endpointCoverage: ApiEndpointCoverage[] = [];
  let coveredCount = 0;
  let untestedHighSeverityCount = 0;
  let untestedMediumSeverityCount = 0;
  const evidence: string[] = [];

  for (const ep of endpoints) {
    const severity = classifySeverity(ep.method);
    const coveringTestFile = WRITE_METHODS.has(ep.method)
      ? findWriteMethodEvidence(ep, repo.testFiles)
      : findCoveringTestFile(ep, coverageIndex, repo.testFiles);

    const covered = coveringTestFile !== undefined;
    if (covered) {
      coveredCount++;
      evidence.push(
        `${ep.method} ${ep.path} — found in ${ep.sourceFile}, covered by ${coveringTestFile}`
      );
    } else {
      if (severity === 'high') untestedHighSeverityCount++;
      else untestedMediumSeverityCount++;
      evidence.push(
        `${ep.method} ${ep.path} — found in ${ep.sourceFile}, NOT covered`
      );
    }

    endpointCoverage.push({
      method: ep.method,
      path: ep.path,
      sourceFile: ep.sourceFile,
      sourceTier: ep.sourceTier,
      covered,
      ...(coveringTestFile !== undefined ? { coveringTestFile } : {}),
      severity,
    });
  }

  const score = Math.round((100 * coveredCount) / endpoints.length);

  const recommendations: string[] = [];
  if (untestedHighSeverityCount > 0) {
    recommendations.push(
      `${untestedHighSeverityCount} high-severity API endpoint(s) (POST/PUT/DELETE/PATCH) have no test coverage — add supertest or API-level tests.`
    );
  }
  if (untestedMediumSeverityCount > 0) {
    recommendations.push(
      `${untestedMediumSeverityCount} GET endpoint(s) have no test coverage — add route smoke tests.`
    );
  }

  const specNote = apiSurface.openApiSpecsFound > 0
    ? ` (${apiSurface.openApiSpecsFound} OpenAPI spec(s) parsed — Tier1 high-confidence)`
    : '';

  const incompleteReason = isIncomplete
    ? `Repository or API discovery hit scan/size/endpoint budget limits (${Math.max(1, totalOmitted)} item(s) omitted); refusing to score partial inventory as complete coverage.`
    : undefined;

  const dim: AutomationMaturityDimension = {
    dimension: 'api-test-coverage',
    score: isIncomplete ? 0 : score,
    weight: W_API_COVERAGE,
    evidence: [
      ...(incompleteReason ? [incompleteReason, ...incompleteWarnings] : []),
      `${coveredCount}/${endpoints.length} retained API endpoints appear covered by test files${specNote}.`,
      ...evidence.slice(0, 10),
      ...(evidence.length > 10 ? [`… and ${evidence.length - 10} more endpoint(s)`] : []),
    ],
    recommendations: isIncomplete
      ? [
          'Scope scan to a narrower subpackage or raise scan budgets so complete API surface inventory can be witnessed.',
          ...recommendations,
        ]
      : recommendations,
    applicability: isIncomplete ? 'unknown' : 'applicable',
    ...(incompleteReason ? { reason: incompleteReason } : {}),
  };

  return { dimension: dim, endpointCoverage, untestedHighSeverityCount, untestedMediumSeverityCount };
}
