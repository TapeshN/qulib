/**
 * qulib-native adapter — maps qulib collector outputs to EvidenceItem[].
 *
 * P3 — qulib Confidence Layer v1.
 *
 * This is the THIN WIRING layer, not the pure scorer. It translates:
 *   AnalyzeResult   → live-app-quality + accessibility + crawl-coverage EvidenceItems
 *   AutomationMaturity → test-automation EvidenceItem
 *   ApiCoverageResult  → api-coverage EvidenceItem
 *
 * Honesty rules (mirrors agent-summary.ts and the spec §2.5):
 * - auth-required scan → applicability='unknown' (never silent pass)
 * - blocked scan       → blocking=true (hard blocker)
 * - low-coverage       → crawl-coverage applicability='unknown'
 * - analyze present    → crawl-coverage is added to policy.requiredSources (thin crawl ≠ ship)
 * - 0-endpoint API     → api-coverage carries its own not_applicable (passed through verbatim)
 *
 * Pure function: no I/O.
 */

import type { AnalyzeResult } from '../../analyze.js';
import type { AutomationMaturity } from '../../schemas/automation-maturity.schema.js';
import type { BlastRadiusResult } from '../../schemas/blast-radius.schema.js';
import { attachEvidenceReceipt } from '../../security/provenance-receipt.js';
import type { ApiCoverageResult } from './api-coverage.js';
import type { PostRunJudgeResult, RedToGreenProofResult } from '../judge/index.js';
import type {
  EvidenceItem,
  ConfidenceInput,
  ConfidenceSubject,
  EvidenceSourceKind,
} from '../../schemas/confidence.schema.js';
import { ConfidencePolicySchema } from '../../schemas/confidence.schema.js';

// Default weights for the qulib-native sources (match confidence.ts DEFAULT_WEIGHTS).
const W_LIVE_APP = 0.30;
const W_TEST_AUTOMATION = 0.22;
const W_API_COVERAGE = 0.15;
const W_ACCESSIBILITY = 0.13;
const W_CRAWL_COVERAGE = 0.10;

/** Disclosure line for an incomplete blast radius (scan budgets skipped sources). */
function incompleteBlastRadiusNote(br: BlastRadiusResult | undefined): string | undefined {
  if (!br?.truncated) return undefined;
  return (
    `PR blast radius (${br.diffRef}) INCOMPLETE — ${br.omittedCount ?? 0} source file(s) skipped; ` +
    'affected routes may be missing from targeted coverage (treat the affected-route list as a lower bound).'
  );
}

/**
 * Build a ConfidenceInput from qulib's own collector outputs.
 * Pass whichever collectors you have; omitted collectors produce no evidence item.
 */
export function buildConfidenceInputFromQulib(args: {
  analyze?: AnalyzeResult;
  maturity?: AutomationMaturity;
  apiCoverage?: ApiCoverageResult;
  blastRadius?: BlastRadiusResult;
  postRunJudge?: PostRunJudgeResult;
  redGreenProof?: RedToGreenProofResult;
  subject: ConfidenceSubject;
  /**
   * Server-derived identity of the target the collectors actually observed (e.g. the
   * scanned URL or repo path). When set, execution receipts are bound to THIS identity
   * instead of `subject`, so a caller-supplied release/tenant label is never signed as
   * witnessed. Defaults to `subject` for in-process library callers.
   */
  receiptSubject?: ConfidenceSubject;
  policy?: ConfidenceInput['policy'];
}): ConfidenceInput {
  const items: EvidenceItem[] = [];
  const now = new Date().toISOString();

  // ------------------------------------------------------------------
  // AnalyzeResult → live-app-quality + accessibility + crawl-coverage
  // ------------------------------------------------------------------
  if (args.analyze) {
    const r = args.analyze;
    const g = r.gapAnalysis;

    // Determine if auth-required or if zero HTTP documents actually loaded (honest: never silently pass).
    const authRequired = g.mode === 'auth-required' || g.coverageWarning === 'auth-required';
    const allNavigationsFailed =
      !authRequired &&
      ((r.routeInventory.routes.length > 0 &&
        r.routeInventory.routes.every((rt) => rt.statusCode === undefined)) ||
        (r.routeInventory.routes.length === 0 && g.coveragePagesScanned === 0));
    const isBlocked = r.status === 'blocked' || allNavigationsFailed;

    // --- live-app-quality ---
    const appRecs: string[] = [];
    if (authRequired) {
      appRecs.push('Provide auth credentials (form login or storage state) and re-run to evaluate the protected surface.');
    }
    const criticalGaps = r.gaps.filter((gap) => gap.severity === 'critical');
    const highGaps = r.gaps.filter((gap) => gap.severity === 'high');
    if (criticalGaps.length > 0) {
      appRecs.push(`Fix ${criticalGaps.length} critical gap(s) before shipping.`);
    } else if (highGaps.length > 0) {
      appRecs.push(`Address ${highGaps.length} high-severity gap(s).`);
    }

    const appEvidence: string[] = [];
    if (allNavigationsFailed) {
      appEvidence.push('All page navigations failed; zero HTTP documents could be evaluated.');
    } else if (isBlocked) {
      appEvidence.push('Scan was blocked before producing a meaningful evaluation.');
    } else if (authRequired) {
      appEvidence.push('Auth wall prevented scanning the protected surface.');
    } else {
      appEvidence.push(
        `releaseConfidence=${r.releaseConfidence ?? 'null'}, status=${r.status}, gaps=${r.gaps.length}`
      );
      if (criticalGaps.length > 0) {
        appEvidence.push(`Critical gaps: ${criticalGaps.map((g2) => g2.path).join(', ')}`);
      }
    }

    const liveAppItem: EvidenceItem = {
      source: 'live-app-quality',
      score: isBlocked ? null : (authRequired ? null : (r.releaseConfidence ?? null)),
      weight: W_LIVE_APP,
      applicability: authRequired ? 'unknown' : 'applicable',
      blocking: isBlocked || criticalGaps.length > 0,
      evidence: appEvidence,
      recommendations: appRecs,
      reason: authRequired
        ? 'Auth wall prevented scanning — confidence score would be dishonest without the protected surface.'
        : allNavigationsFailed
        ? 'All page navigations failed; zero HTTP documents could be evaluated.'
        : isBlocked
        ? 'Scan was blocked; no evaluable surface.'
        : undefined,
      collectedAt: g.analyzedAt,
      collector: {
        tool: 'analyze_app',
        inputRef: undefined,
      },
    };
    items.push(liveAppItem);

    // --- accessibility ---
    const a11yGaps = r.gaps.filter((gap) => gap.category === 'a11y');
    const a11yPenalty = a11yGaps.reduce((acc, gap) => {
      const penalties: Record<string, number> = { critical: 30, high: 20, medium: 10, low: 5 };
      return acc + (penalties[gap.severity] ?? 5);
    }, 0);
    const a11yScore = !isBlocked && !authRequired
      ? Math.max(0, 100 - a11yPenalty)
      : null;

    const a11yItem: EvidenceItem = {
      source: 'accessibility',
      score: a11yScore,
      weight: W_ACCESSIBILITY,
      applicability: isBlocked || authRequired ? 'unknown' : 'applicable',
      blocking: false,
      evidence:
        isBlocked || authRequired
          ? ['Accessibility could not be evaluated (scan blocked or auth-required).']
          : a11yGaps.length === 0
          ? ['No a11y gaps detected.']
          : [`${a11yGaps.length} a11y gap(s) — penalty ${a11yPenalty} pts.`],
      recommendations:
        a11yGaps.length > 0
          ? ['Fix a11y violations flagged by the qulib scan (see gaps[].category=\'a11y\').']
          : [],
      reason: authRequired
        ? 'Auth wall prevented a11y evaluation.'
        : isBlocked
        ? 'Scan blocked; no a11y signal.'
        : undefined,
      collectedAt: g.analyzedAt,
      collector: {
        tool: 'analyze_app',
        inputRef: undefined,
      },
    };
    items.push(a11yItem);

    // --- crawl-coverage ---
    const lowCoverage = g.coverageWarning === 'low-coverage';
    const degradedCoverage =
      lowCoverage ||
      g.coverageWarning === 'navigation-failures' ||
      g.coverageWarning === 'budget-exceeded' ||
      g.coverageBudgetExceeded === true;
    const crawlScore = !isBlocked && !authRequired && !degradedCoverage
      ? (r.coverageScore ?? null)
      : null;

    const crawlEvidence: string[] = [
      `coverageScore=${r.coverageScore ?? 'null'}, pagesScanned=${g.coveragePagesScanned}`,
      ...(g.coverageWarning ? [`coverageWarning: ${g.coverageWarning}`] : []),
    ];
    const crawlRecs: string[] = degradedCoverage
      ? ['Increase crawl budget, fix navigation errors, or supply deeper entry URLs to raise coverage above the floor.']
      : [];
    const crawlBlastNote = incompleteBlastRadiusNote(args.blastRadius);
    if (crawlBlastNote) {
      crawlEvidence.push(crawlBlastNote);
      crawlRecs.push('Raise repo scan budgets or narrow the scan so the PR blast radius is complete before relying on it.');
    }

    if (args.blastRadius && args.blastRadius.affectedRoutes.length > 0) {
      const crawledPaths = new Set(r.routeInventory.routes.map((rt) => rt.path));
      const concreteAffected = args.blastRadius.affectedRoutes.filter(
        (p) => !p.includes('[') && !p.includes(':')
      );
      if (concreteAffected.length > 0) {
        const exercised = concreteAffected.filter((p) => crawledPaths.has(p));
        const missed = concreteAffected.filter((p) => !crawledPaths.has(p));
        crawlEvidence.push(
          `PR blast radius (${args.blastRadius.diffRef}): ${exercised.length}/${concreteAffected.length} affected routes exercised by crawl`
        );
        if (missed.length > 0) {
          crawlRecs.push(
            `Exercise remaining PR-affected routes in crawl or E2E tests: ${missed.slice(0, 4).join(', ')}`
          );
        }
      }
    }

    const crawlItem: EvidenceItem = {
      source: 'crawl-coverage',
      score: crawlScore,
      weight: W_CRAWL_COVERAGE,
      applicability: isBlocked || authRequired || degradedCoverage ? 'unknown' : 'applicable',
      blocking: false,
      evidence: crawlEvidence,
      recommendations: crawlRecs,
      reason: authRequired
        ? 'Auth-required scan; coverage limited to pre-auth pages.'
        : isBlocked
        ? 'Scan blocked or all navigations failed; no crawl coverage signal.'
        : degradedCoverage
        ? `Coverage degraded (${g.coverageWarning ?? 'budget-exceeded'}); treating as unknown signal.`
        : undefined,
      collectedAt: g.analyzedAt,
      collector: {
        tool: 'analyze_app',
        inputRef: undefined,
      },
    };
    items.push(crawlItem);
  }

  // ------------------------------------------------------------------
  // AutomationMaturity → test-automation
  // ------------------------------------------------------------------
  if (args.maturity) {
    const m = args.maturity;
    const matTruncated = m.truncated === true;
    const matEvidence = [
      `Automation maturity: ${m.label} (score ${m.overallScore})`,
      ...(m.scanWarnings ?? []),
    ];
    const matRecs = [...m.topRecommendations.slice(0, 3)];
    const matBlastNote = incompleteBlastRadiusNote(args.blastRadius);
    if (matBlastNote) {
      matEvidence.push(matBlastNote);
      matRecs.unshift('Raise repo scan budgets or narrow the scan so the PR blast radius is complete before relying on it.');
    }
    if (args.blastRadius && args.blastRadius.untestedAffectedRoutes.length > 0) {
      matEvidence.push(
        `PR blast radius: ${args.blastRadius.untestedAffectedRoutes.length} changed route(s) lack automated test coverage (${args.blastRadius.untestedAffectedRoutes.slice(0, 3).join(', ')})`
      );
      matRecs.unshift(
        `Add automated tests for changed PR route(s): ${args.blastRadius.untestedAffectedRoutes.slice(0, 3).join(', ')}`
      );
    }
    const maturityItem: EvidenceItem = {
      source: 'test-automation',
      score: matTruncated ? null : m.overallScore,
      weight: W_TEST_AUTOMATION,
      applicability: matTruncated ? 'unknown' : 'applicable',
      blocking: false,
      evidence: matEvidence,
      recommendations: matRecs.slice(0, 4),
      ...(matTruncated
        ? {
            reason:
              'Repository inventory hit scan/size/time budget limits; refusing to treat truncated inventory as complete test-automation evidence.',
          }
        : {}),
      collectedAt: m.computedAt,
      collector: {
        tool: 'qulib_score_automation',
        inputRef: m.repoPath,
      },
    };
    items.push(maturityItem);
  }

  // ------------------------------------------------------------------
  // ApiCoverageResult → api-coverage
  // ------------------------------------------------------------------
  if (args.apiCoverage) {
    const d = args.apiCoverage.dimension;
    const apiApplicability = d.applicability === 'not_applicable'
      ? 'not_applicable' as const
      : d.applicability === 'unknown'
      ? 'unknown' as const
      : 'applicable' as const;

    const apiItem: EvidenceItem = {
      source: 'api-coverage',
      score: apiApplicability === 'unknown' ? null : d.score,
      weight: W_API_COVERAGE,
      applicability: apiApplicability,
      blocking: false,
      evidence: d.evidence,
      recommendations: d.recommendations,
      reason: d.reason,
      collectedAt: new Date().toISOString(),
      collector: {
        tool: 'qulib_score_api',
        inputRef: undefined,
      },
    };
    items.push(apiItem);
  }

  // ------------------------------------------------------------------
  // PostRunJudge / Red->Green Proof → agent-evidence (hard Ship/No-Ship gate)
  // ------------------------------------------------------------------
  if (args.postRunJudge) {
    const j = args.postRunJudge;
    const judgeScore =
      j.verdict === 'clean_pass'
        ? 100
        : j.verdict === 'false_failure_suite_drift'
        ? 50
        : 0;
    const judgeItem: EvidenceItem = {
      source: 'agent-evidence',
      score: judgeScore,
      weight: 0.25,
      applicability: 'applicable',
      blocking: j.shipGate === 'no_ship',
      evidence: [
        `Post-run judge (${j.scenarioId}): verdict=${j.verdict}, shipGate=${j.shipGate}`,
        ...j.evidence,
      ],
      recommendations: j.recommendedActions,
      collectedAt: now,
      collector: {
        tool: 'qulib_evaluate_post_run_judge',
        inputRef: j.scenarioId,
      },
    };
    items.push(judgeItem);
  }

  if (args.redGreenProof) {
    const rg = args.redGreenProof;
    const rgItem: EvidenceItem = {
      source: 'ci-results',
      score: rg.proven ? 100 : 0,
      weight: 0.25,
      applicability: 'applicable',
      blocking: rg.shipGate === 'no_ship',
      evidence: [
        `Red->Green remediation (${rg.targetScenarioId}): proven=${rg.proven}, siblingRegressions=${rg.siblingRegressions.length}`,
        ...rg.reasons,
      ],
      recommendations: rg.proven
        ? []
        : ['Verify target scenario flips Red->Green with zero sibling regressions before shipping.'],
      collectedAt: now,
      collector: {
        tool: 'qulib_verify_red_to_green',
        inputRef: rg.targetScenarioId,
      },
    };
    items.push(rgItem);
  }

  // Fail closed: when an app URL was analyzed, a usable crawl-coverage signal is required
  // for `ship`. A thin, degraded, blocked or auth-limited crawl marks crawl-coverage unknown;
  // making it a required source keeps the fused verdict at caution or worse instead of
  // renormalizing over the remaining positive evidence.
  let policy = args.policy;
  if (args.analyze) {
    const required = new Set<EvidenceSourceKind>(args.policy?.requiredSources ?? []);
    required.add('crawl-coverage');
    policy = ConfidencePolicySchema.parse({ ...(args.policy ?? {}), requiredSources: [...required] });
  }

  const blastNote = incompleteBlastRadiusNote(args.blastRadius);
  return {
    subject: args.subject,
    evidence: items.map((item) => attachEvidenceReceipt(item, args.receiptSubject ?? args.subject)),
    policy,
    // An incomplete/truncated blast radius forces at least 'caution' (never 'ship').
    ...(blastNote ? { incompleteInputs: [blastNote] } : {}),
  };
}
