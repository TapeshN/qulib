import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
import type {
  AutomationMaturity,
  AutomationMaturityApplicability,
  AutomationMaturityDimension,
} from '../../schemas/automation-maturity.schema.js';
import { AutomationMaturitySchema } from '../../schemas/automation-maturity.schema.js';
import { REBALANCED_WEIGHTS, type ApiCoverageResult } from './api-coverage.js';

/**
 * Dimension weights (sum = 1).
 *
 * When apiSurface is NOT provided (backward-compat path), the original 6 dimensions
 * continue to use the original weights (sum = 1.0). When apiSurface IS provided, the
 * rebalanced weights from api-coverage.ts are used and the 7th dimension is added.
 *
 * Original weights (no API surface):
 *   test-coverage-breadth  0.28, framework-adoption 0.22, test-id-hygiene 0.18,
 *   ci-integration 0.14, auth-test-coverage 0.10, component-test-ratio 0.08
 *
 * Rebalanced weights (with API surface, sum still = 1.0 across all 7):
 *   test-coverage-breadth  0.24, framework-adoption 0.19, test-id-hygiene 0.15,
 *   ci-integration 0.12, auth-test-coverage 0.09, component-test-ratio 0.06,
 *   api-test-coverage 0.15
 */
const W_TEST_BREADTH_ORIGINAL = 0.28;
const W_FRAMEWORK_ORIGINAL = 0.22;
const W_TEST_ID_ORIGINAL = 0.18;
const W_CI_ORIGINAL = 0.14;
const W_AUTH_TESTS_ORIGINAL = 0.1;
const W_COMPONENT_RATIO_ORIGINAL = 0.08;

function hasCiAtRoot(repoPath: string): { ok: boolean; evidence: string[] } {
  const ev: string[] = [];
  const gh = join(repoPath, '.github', 'workflows');
  if (existsSync(gh) && statSync(gh).isDirectory()) {
    try {
      const files = readdirSync(gh).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'));
      if (files.length > 0) {
        ev.push(`.github/workflows (${files.length} workflow file(s))`);
        return { ok: true, evidence: ev };
      }
    } catch {
      /* ignore */
    }
  }
  if (existsSync(join(repoPath, '.circleci'))) {
    ev.push('.circleci/ present');
    return { ok: true, evidence: ev };
  }
  for (const f of ['.gitlab-ci.yml', 'Jenkinsfile']) {
    if (existsSync(join(repoPath, f))) {
      ev.push(`${f} present`);
      return { ok: true, evidence: ev };
    }
  }
  return { ok: false, evidence: ['No GitHub Actions, CircleCI, GitLab CI, or Jenkinsfile detected at repo root'] };
}

function scoreLevel(overall: number): { level: number; label: string } {
  if (overall < 20) return { level: 1, label: 'L1 — nascent automation' };
  if (overall < 40) return { level: 2, label: 'L2 — emerging coverage' };
  if (overall < 60) return { level: 3, label: 'L3 — building maturity' };
  if (overall < 80) return { level: 4, label: 'L4 — strong automation' };
  return { level: 5, label: 'L5 — advanced QA automation' };
}

/**
 * Compute automation maturity for a repo.
 *
 * @param repo - The scanned repo analysis.
 * @param apiCoverageResult - Optional pre-computed API coverage result. When absent the
 *   6 original dimensions are scored with the original weights (backward-compatible).
 *   When provided, a 7th dimension (`api-test-coverage`) is added and weights are
 *   rebalanced so the total still sums to 1.0 across applicable dimensions.
 */
export function computeAutomationMaturity(
  repo: RepoAnalysis,
  apiCoverageResult?: ApiCoverageResult
): AutomationMaturity {
  // Choose weights based on whether we have an API surface result
  const hasApiDim = apiCoverageResult !== undefined;
  const W_TEST_BREADTH = hasApiDim ? REBALANCED_WEIGHTS.TEST_BREADTH : W_TEST_BREADTH_ORIGINAL;
  const W_FRAMEWORK = hasApiDim ? REBALANCED_WEIGHTS.FRAMEWORK : W_FRAMEWORK_ORIGINAL;
  const W_TEST_ID = hasApiDim ? REBALANCED_WEIGHTS.TEST_ID : W_TEST_ID_ORIGINAL;
  const W_CI = hasApiDim ? REBALANCED_WEIGHTS.CI : W_CI_ORIGINAL;
  const W_AUTH_TESTS = hasApiDim ? REBALANCED_WEIGHTS.AUTH_TESTS : W_AUTH_TESTS_ORIGINAL;
  const W_COMPONENT_RATIO = hasApiDim ? REBALANCED_WEIGHTS.COMPONENT_RATIO : W_COMPONENT_RATIO_ORIGINAL;

  const isRepoTruncated = repo.truncated === true;
  const truncationReason = isRepoTruncated
    ? `Repository scan truncated (${Math.max(1, repo.omittedCount ?? 1)} item(s) omitted); refusing to score partial inventory as complete evidence.`
    : undefined;

  const routePaths = [...new Set(repo.routes.map((r) => r.path))];
  let coveredRoutes = 0;
  for (const p of routePaths) {
    const covered = repo.testFiles.some((tf) =>
      tf.coveredPaths.some((c) => p === c || (c !== '/' && p.startsWith(c)))
    );
    if (covered) coveredRoutes++;
  }
  let breadthScore = 0;
  let breadthApplicability: AutomationMaturityApplicability = 'applicable';
  let breadthReason: string | undefined;
  let breadthGuidance: string | undefined;
  const breadthEvidence: string[] = [];

  if (isRepoTruncated) {
    breadthApplicability = 'unknown';
    breadthReason = truncationReason;
    breadthEvidence.push(truncationReason!, ...(repo.scanWarnings ?? []));
  } else if (routePaths.length === 0) {
    breadthApplicability = 'unknown';
    breadthReason = 'No static routes inferred from repo layout — cannot compute route coverage breadth honestly.';
    breadthGuidance =
      'Run qulib with --url against a deployed instance or use a supported router layout so route coverage breadth can be measured.';
    breadthEvidence.push(breadthReason);
  } else {
    breadthScore = Math.round((100 * coveredRoutes) / routePaths.length);
    breadthEvidence.push(
      `${coveredRoutes}/${routePaths.length} inferred routes appear in at least one test coveredPaths`
    );
  }

  const breadthDim: AutomationMaturityDimension = {
    dimension: 'test-coverage-breadth',
    score: breadthScore,
    weight: W_TEST_BREADTH,
    evidence: breadthEvidence,
    recommendations:
      breadthApplicability === 'applicable' && breadthScore < 80
        ? ['Add route-level smoke tests that assert critical paths referenced in production URLs.']
        : [],
    applicability: breadthApplicability,
    ...(breadthReason && { reason: breadthReason }),
    ...(breadthGuidance && { guidance: breadthGuidance }),
  };

  const types = new Set(repo.testFiles.map((t) => t.type));
  let frameworkScore = 0;
  const fwEvidence: string[] = [`Test runners seen: ${[...types].join(', ') || 'none'}`];
  if (types.has('playwright') || types.has('cypress-e2e') || types.has('cypress-component')) {
    frameworkScore = 100;
    fwEvidence.push('Playwright or Cypress present — good browser harness signal.');
  } else if (types.has('jest') || types.has('vitest')) {
    frameworkScore = 55;
    fwEvidence.push('Jest/Vitest only — add Playwright or Cypress for deployment-facing checks.');
  } else if (repo.testFiles.length > 0) {
    frameworkScore = 30;
    fwEvidence.push('Tests exist but no recognized browser harness in scanned files.');
  } else {
    frameworkScore = 0;
    fwEvidence.push('No test files matched qulib scan globs.');
  }
  const frameworkDim: AutomationMaturityDimension = {
    dimension: 'framework-adoption',
    score: isRepoTruncated ? 0 : frameworkScore,
    weight: W_FRAMEWORK,
    evidence: isRepoTruncated ? [truncationReason!, ...fwEvidence] : fwEvidence,
    recommendations: frameworkScore >= 80 ? [] : ['Standardize on Playwright or Cypress for E2E against deployed URLs.'],
    applicability: isRepoTruncated ? 'unknown' : 'applicable',
    ...(isRepoTruncated && truncationReason ? { reason: truncationReason } : {}),
  };

  const missingIds = repo.missingTestIds.length;
  const interactiveTsxScanned = repo.interactiveTsxFilesScanned ?? missingIds;
  let hygieneScore = 0;
  let hygieneApplicability: AutomationMaturityApplicability = 'applicable';
  let hygieneReason: string | undefined;
  let hygieneGuidance: string | undefined;
  const hygieneEvidence: string[] = [];
  if (isRepoTruncated) {
    hygieneApplicability = 'unknown';
    hygieneReason = truncationReason;
    hygieneEvidence.push(truncationReason!);
  } else if (interactiveTsxScanned === 0) {
    hygieneApplicability = 'unknown';
    hygieneReason = 'No interactive TSX files scanned — cannot compute a missing-id ratio honestly.';
    hygieneGuidance =
      'Qulib could not collect enough signal to score this dimension. Run against a repo with more test files or a larger page scan to improve signal.';
    hygieneEvidence.push(hygieneReason);
  } else {
    const missingRatio = missingIds / interactiveTsxScanned;
    hygieneScore = Math.round(Math.max(0, 100 * (1 - missingRatio)));
    hygieneEvidence.push(
      `${missingIds}/${interactiveTsxScanned} interactive TSX file(s) lacked data-testid (heuristic scan).`
    );
  }
  const hygieneDim: AutomationMaturityDimension = {
    dimension: 'test-id-hygiene',
    score: hygieneScore,
    weight: W_TEST_ID,
    evidence: hygieneEvidence,
    recommendations:
      hygieneApplicability === 'applicable' && hygieneScore < 85
        ? ['Add stable data-testid (or role-based selectors) on interactive components used in tests.']
        : [],
    applicability: hygieneApplicability,
    ...(hygieneReason && { reason: hygieneReason }),
    ...(hygieneGuidance && { guidance: hygieneGuidance }),
  };

  const ci = hasCiAtRoot(repo.repoPath);
  const ciDim: AutomationMaturityDimension = {
    dimension: 'ci-integration',
    score: ci.ok ? 100 : 0,
    weight: W_CI,
    evidence: ci.evidence,
    recommendations: ci.ok ? [] : ['Add a CI workflow that runs unit/E2E tests on every PR.'],
  };

  const authRe = /\/(login|auth|signin)(\/|$)/i;
  const authRouteFileRe = /(login|auth|signin)/i;
  const authCovered = repo.testFiles.some((tf) => tf.coveredPaths.some((c) => authRe.test(c)));
  const repoHasAuthRoute = repo.routes.some((r) => authRe.test(r.path));
  const repoHasAuthTestFile = repo.testFiles.some((tf) => authRouteFileRe.test(tf.file));
  const repoHasAnyAuthSignal = repoHasAuthRoute || repoHasAuthTestFile || authCovered;
  let authScore = 0;
  let authApplicability: AutomationMaturityApplicability = 'applicable';
  let authReason: string | undefined;
  let authGuidance: string | undefined;
  const authEvidence: string[] = [];
  if (isRepoTruncated) {
    authApplicability = 'unknown';
    authReason = truncationReason;
    authEvidence.push(truncationReason!);
  } else if (!repoHasAnyAuthSignal) {
    authApplicability = 'not_applicable';
    authReason = 'No auth routes, auth-named test files, or auth path coverage detected — repo appears auth-free.';
    authGuidance =
      'No auth signal detected in this app. If authentication exists, run qulib with a storage-state file to enable auth-test-coverage scoring.';
    authEvidence.push(authReason);
  } else {
    authScore = authCovered ? 90 : 25;
    authEvidence.push(
      authCovered
        ? 'At least one test references /login, /auth, or /signin in coveredPaths.'
        : 'Repo has auth-shaped routes or test files but no auth-route coverage in extracted test path strings.'
    );
  }
  const authDim: AutomationMaturityDimension = {
    dimension: 'auth-test-coverage',
    score: authScore,
    weight: W_AUTH_TESTS,
    evidence: authEvidence,
    recommendations:
      authApplicability === 'applicable' && !authCovered
        ? ['Add focused tests for sign-in and post-auth landing behavior.']
        : [],
    applicability: authApplicability,
    ...(authReason && { reason: authReason }),
    ...(authGuidance && { guidance: authGuidance }),
  };

  const cypressE2e = repo.testFiles.filter((t) => t.type === 'cypress-e2e').length;
  const cypressComp = repo.testFiles.filter((t) => t.type === 'cypress-component').length;
  const cypressTotal = cypressE2e + cypressComp;
  let compRatioScore = 0;
  let compApplicability: AutomationMaturityApplicability = 'applicable';
  let compReason: string | undefined;
  let compGuidance: string | undefined;
  const compEvidence: string[] = [];
  if (isRepoTruncated) {
    compApplicability = 'unknown';
    compReason = truncationReason;
    compEvidence.push(truncationReason!);
  } else if (cypressTotal === 0) {
    compApplicability = 'not_applicable';
    compReason = 'No Cypress (e2e or component) tests detected — component-test-ratio does not apply.';
    compGuidance =
      'No Cypress component test setup detected. Add cypress/component/ tests and a component config to enable this dimension.';
    compEvidence.push(compReason);
  } else {
    compRatioScore = Math.round((100 * cypressComp) / cypressTotal);
    compEvidence.push(`Cypress e2e files (matched): ${cypressE2e}, component: ${cypressComp}.`);
  }
  const compDim: AutomationMaturityDimension = {
    dimension: 'component-test-ratio',
    score: compRatioScore,
    weight: W_COMPONENT_RATIO,
    evidence: compEvidence,
    recommendations:
      compApplicability === 'applicable' && cypressComp > 0
        ? ['Balance component vs E2E Cypress tests so critical flows stay fast in CI.']
        : [],
    applicability: compApplicability,
    ...(compReason && { reason: compReason }),
    ...(compGuidance && { guidance: compGuidance }),
  };

  const dimensions: AutomationMaturityDimension[] = [breadthDim, frameworkDim, hygieneDim, ciDim, authDim, compDim];

  // Append api-test-coverage dimension when an API surface result was provided
  if (apiCoverageResult) {
    dimensions.push(apiCoverageResult.dimension);
  }

  // Overall score normalizes over applicable dimensions only.
  // overallScore = round( Σ score_i * weight_i / Σ weight_i ) for i ∈ applicable.
  // If no dimension is applicable (degenerate repo), overall = 0 and level = L1.
  const applicableDims = dimensions.filter((d) => (d.applicability ?? 'applicable') === 'applicable');
  const weightSum = applicableDims.reduce((s, d) => s + d.weight, 0);
  const overallScore =
    weightSum > 0
      ? Math.round(applicableDims.reduce((s, d) => s + d.score * d.weight, 0) / weightSum)
      : 0;
  const { level, label } = scoreLevel(overallScore);

  const topRecommendations = [...applicableDims]
    .sort((a, b) => a.score - b.score)
    .flatMap((d) => d.recommendations)
    .filter(Boolean)
    .slice(0, 8);

  const isAnyInventoryTruncated =
    isRepoTruncated || apiCoverageResult?.dimension.applicability === 'unknown' && Boolean(apiCoverageResult?.dimension.reason?.includes('budget') || apiCoverageResult?.dimension.reason?.includes('truncated'));
  const mergedWarnings = [...new Set([...(repo.scanWarnings ?? [])])];

  return AutomationMaturitySchema.parse({
    computedAt: new Date().toISOString(),
    repoPath: repo.repoPath,
    overallScore: isAnyInventoryTruncated ? 0 : overallScore,
    level: isAnyInventoryTruncated ? 1 : level,
    label: isAnyInventoryTruncated ? 'L1 — incomplete truncated inventory (unknown)' : label,
    dimensions,
    topRecommendations,
    scoreFormula:
      'overallScore = round( Σ (score * weight) / Σ weight ) for applicable dimensions only. not_applicable and unknown dimensions are excluded from the denominator.',
    ...(isAnyInventoryTruncated
      ? {
          truncated: true,
          omittedCount: Math.max(1, repo.omittedCount ?? 1),
        }
      : {}),
    ...(mergedWarnings.length > 0 ? { scanWarnings: mergedWarnings } : {}),
  });
}
