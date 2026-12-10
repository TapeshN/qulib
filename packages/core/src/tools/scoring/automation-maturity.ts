import { lstatSync, opendirSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { CiProbeResult, RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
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

const MAX_FALLBACK_CI_WORKFLOW_ENTRIES = 64;
const FALLBACK_CI_DEADLINE_MS = 500;

function checkContainedNonSymlinkSync(
  absPath: string,
  canonicalRoot: string,
  expectedKind: 'dir' | 'file'
): 'match' | 'missing' | 'rejected' {
  let st;
  try {
    st = lstatSync(absPath);
  } catch {
    return 'missing';
  }
  if (st.isSymbolicLink()) return 'rejected';
  if (expectedKind === 'dir' && !st.isDirectory()) return 'missing';
  if (expectedKind === 'file' && !st.isFile()) return 'missing';
  try {
    const real = realpathSync(absPath);
    if (real !== canonicalRoot && !real.startsWith(canonicalRoot + sep)) {
      return 'rejected';
    }
  } catch {
    return 'rejected';
  }
  return 'match';
}

/**
 * Fallback bounded, symlink-safe CI probe used ONLY when a caller invokes
 * `computeAutomationMaturity` with a synthetic `RepoAnalysis` that omitted `ciProbe`.
 * Never follows symlinks outside `realpath(repoPath)` and uses capped `opendirSync`.
 */
function probeCiAtRootSafeSync(repoPath: string): CiProbeResult {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(repoPath);
  } catch {
    return {
      status: 'none',
      evidence: ['No GitHub Actions, CircleCI, Azure Pipelines, or Jenkinsfile detected at repo root'],
    };
  }

  const startedAt = Date.now();
  let rejectedSymlink = false;

  const ghDir = join(canonicalRoot, '.github');
  const ghState = checkContainedNonSymlinkSync(ghDir, canonicalRoot, 'dir');
  if (ghState === 'rejected') {
    rejectedSymlink = true;
  } else if (ghState === 'match') {
    const wfDir = join(ghDir, 'workflows');
    const wfState = checkContainedNonSymlinkSync(wfDir, canonicalRoot, 'dir');
    if (wfState === 'rejected') {
      rejectedSymlink = true;
    } else if (wfState === 'match') {
      let workflowFiles = 0;
      let inspected = 0;
      let dirHandle;
      try {
        dirHandle = opendirSync(wfDir);
        while (true) {
          if (Date.now() - startedAt > FALLBACK_CI_DEADLINE_MS) {
            return {
              status: 'unknown',
              truncated: true,
              reason: 'CI workflow directory exceeded bounded fallback deadline.',
              evidence: ['CI workflow directory probe exceeded time budget.'],
            };
          }
          const entry = dirHandle.readSync();
          if (entry === null) break;
          inspected += 1;
          if (inspected > MAX_FALLBACK_CI_WORKFLOW_ENTRIES) {
            return {
              status: 'unknown',
              truncated: true,
              reason: `CI workflow directory exceeded bounded enumeration cap (${MAX_FALLBACK_CI_WORKFLOW_ENTRIES} entries).`,
              evidence: [
                `.github/workflows exceeded bounded enumeration cap (${MAX_FALLBACK_CI_WORKFLOW_ENTRIES} entries).`,
              ],
            };
          }
          if (entry.isSymbolicLink() || !entry.isFile()) continue;
          if (entry.name.endsWith('.yml') || entry.name.endsWith('.yaml')) {
            workflowFiles += 1;
          }
        }
      } catch {
        /* ignore unreadable directory */
      } finally {
        try {
          dirHandle?.closeSync();
        } catch {
          /* ignore */
        }
      }
      if (workflowFiles > 0) {
        return {
          status: 'detected',
          evidence: [`.github/workflows (${workflowFiles} workflow file(s))`],
        };
      }
    }
  }

  const circleState = checkContainedNonSymlinkSync(join(canonicalRoot, '.circleci'), canonicalRoot, 'dir');
  if (circleState === 'rejected') {
    rejectedSymlink = true;
  } else if (circleState === 'match') {
    return { status: 'detected', evidence: ['.circleci/ present'] };
  }

  for (const f of ['Jenkinsfile', 'azure-pipelines.yml']) {
    const fileState = checkContainedNonSymlinkSync(join(canonicalRoot, f), canonicalRoot, 'file');
    if (fileState === 'rejected') {
      rejectedSymlink = true;
    } else if (fileState === 'match') {
      return { status: 'detected', evidence: [`${f} present`] };
    }
  }

  if (rejectedSymlink) {
    return {
      status: 'unknown',
      reason: 'Rejected symlinked CI configuration path outside canonical repository root.',
      evidence: ['Skipped symlinked CI path outside canonical repository containment boundary.'],
    };
  }

  return {
    status: 'none',
    evidence: ['No GitHub Actions, CircleCI, Azure Pipelines, or Jenkinsfile detected at repo root'],
  };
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
  if (!isRepoTruncated && routePaths.length > 0 && repo.testFiles.length > 0) {
    // Pre-index exact covered paths and unique non-root prefixes once in O(T * P)
    // so route matching avoids O(R * T * P) Cartesian comparisons.
    const exactCovered = new Set<string>();
    const prefixCovered = new Set<string>();
    for (const tf of repo.testFiles) {
      for (const c of tf.coveredPaths) {
        exactCovered.add(c);
        if (c !== '/') prefixCovered.add(c);
      }
    }
    const prefixList = [...prefixCovered];
    const MAX_PREFIX_CHECKS = 500_000;
    let prefixChecks = 0;
    for (const p of routePaths) {
      if (exactCovered.has(p)) {
        coveredRoutes++;
        continue;
      }
      // Fast slash-boundary prefix lookup via exactCovered / prefixCovered first (O(depth))
      let matched = false;
      for (let idx = p.indexOf('/', 1); idx !== -1; idx = p.indexOf('/', idx + 1)) {
        if (prefixCovered.has(p.slice(0, idx))) {
          matched = true;
          break;
        }
      }
      if (!matched && prefixChecks < MAX_PREFIX_CHECKS) {
        for (const c of prefixList) {
          prefixChecks++;
          if (p.startsWith(c)) {
            matched = true;
            break;
          }
          if (prefixChecks >= MAX_PREFIX_CHECKS) break;
        }
      }
      if (matched) coveredRoutes++;
    }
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

  const ci = repo.ciProbe ?? (isRepoTruncated ? { status: 'unknown' as const, truncated: true, reason: truncationReason, evidence: [truncationReason!] } : probeCiAtRootSafeSync(repo.repoPath));
  const ciUnknown = isRepoTruncated || ci.status === 'unknown' || ci.truncated === true;
  const ciDetected = !ciUnknown && ci.status === 'detected';
  const ciReason = ciUnknown ? (ci.reason ?? truncationReason) : undefined;
  const ciDim: AutomationMaturityDimension = {
    dimension: 'ci-integration',
    score: ciDetected ? 100 : 0,
    weight: W_CI,
    evidence: ciUnknown && truncationReason && !ci.evidence.includes(truncationReason)
      ? [truncationReason, ...ci.evidence]
      : ci.evidence,
    recommendations:
      ciUnknown || ciDetected ? [] : ['Add a CI workflow that runs unit/E2E tests on every PR.'],
    applicability: ciUnknown ? 'unknown' : 'applicable',
    ...(ciReason ? { reason: ciReason } : {}),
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
    isRepoTruncated ||
    ci.truncated === true ||
    (apiCoverageResult?.dimension.applicability === 'unknown' &&
      Boolean(
        apiCoverageResult?.dimension.reason?.includes('budget') ||
          apiCoverageResult?.dimension.reason?.includes('truncated')
      ));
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
