import { randomUUID } from 'node:crypto';
import { GapSchema, type GapAnalysis, type Gap } from '../../schemas/gap-analysis.schema.js';
import type { RouteInventory } from '../../schemas/route-inventory.schema.js';
import type { RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
import type { HarnessConfig } from '../../schemas/config.schema.js';
import { redactSecretsInText, sanitizeUrlPathname } from '../../security/url-safety.js';

// TODO: Add category-specific weight overrides (e.g., auth-surface gaps should cost more than untested-route gaps by default).
// Requires a 2D weight matrix: { [severity]: { [category]: number } }.
// Deferred until there is empirical data from real scan runs to calibrate.

export const DEFAULT_SCORING_WEIGHTS = { critical: 25, high: 20, medium: 8, low: 3 } as const;
const GLOBAL_REPEAT_DECAY = 0.25;
const MAX_DECAYED_REPEATS_PER_RULE = 4;

/**
 * Extract a stable global defect key for defects that commonly repeat identically
 * across every route via a shared layout/header/footer (e.g. a11y rule IDs).
 * Returns null for route-specific categories so each route retains full penalty.
 */
function extractRecurringGlobalRuleKey(gap: Gap): string | null {
  if (gap.category === 'a11y') {
    const match = gap.reason.match(/^A11y violation\s+([^\s(]+)/i);
    return `a11y:${(match?.[1] ?? gap.reason).toLowerCase()}:${gap.severity}`;
  }
  if (gap.category === 'prompt-leakage') {
    return `prompt-leakage:${gap.severity}`;
  }
  if (gap.category === 'layout-geometry') {
    const match = gap.reason.match(/^Layout geometry \[([^\]]+)\] \(([^)]+)\)/i);
    return `layout-geometry:${(match?.[1] ?? gap.reason).toLowerCase()}:${(match?.[2] ?? 'any').toLowerCase()}`;
  }
  return null;
}

export function computeQualityScoreFromGaps(
  gaps: Gap[],
  scoringWeights?: HarnessConfig['scoringWeights']
): number {
  const w = {
    critical: scoringWeights?.critical ?? DEFAULT_SCORING_WEIGHTS.critical,
    high: scoringWeights?.high ?? DEFAULT_SCORING_WEIGHTS.high,
    medium: scoringWeights?.medium ?? DEFAULT_SCORING_WEIGHTS.medium,
    low: scoringWeights?.low ?? DEFAULT_SCORING_WEIGHTS.low,
  };

  const seenGlobalRuleCounts = new Map<string, number>();
  let penalty = 0;

  for (const g of gaps) {
    const baseWeight =
      g.severity === 'critical'
        ? w.critical
        : g.severity === 'high'
          ? w.high
          : g.severity === 'medium'
            ? w.medium
            : w.low;

    const ruleKey = extractRecurringGlobalRuleKey(g);
    if (!ruleKey) {
      penalty += baseWeight;
      continue;
    }

    const priorCount = seenGlobalRuleCounts.get(ruleKey) ?? 0;
    seenGlobalRuleCounts.set(ruleKey, priorCount + 1);

    if (priorCount === 0) {
      penalty += baseWeight;
    } else if (priorCount <= MAX_DECAYED_REPEATS_PER_RULE) {
      penalty += baseWeight * GLOBAL_REPEAT_DECAY;
    }
  }

  return Math.max(0, Math.round(100 - penalty));
}

export function computeCoverageScore(routes: RouteInventory): number | null {
  const scanned = routes.routes.length;
  const skipped = routes.pagesSkipped;
  const denom = scanned + skipped;
  // TODO: return null here once the explorer exposes an explicit "discovered-but-unknown" signal
  //       (i.e. routes were found but the full set couldn't be confirmed — a low score is misleading)
  if (denom === 0) {
    if (routes.budgetExceeded) {
      return 0;
    }
    return scanned === 0 ? 0 : 100;
  }
  return Math.round((100 * scanned) / denom);
}

export function analyzeGaps(
  routes: RouteInventory,
  repo: RepoAnalysis | null,
  mode: 'url-only' | 'url-repo',
  config: HarnessConfig
): Omit<GapAnalysis, 'scenarios' | 'generatedTests'> {
  const coveredPaths = new Set<string>();
  if (repo) {
    for (const testFile of repo.testFiles) {
      for (const path of testFile.coveredPaths) {
        coveredPaths.add(path);
      }
    }
  }

  const gaps: Gap[] = [];
  const addGap = (gap: Gap): void => {
    const validated = GapSchema.parse(gap);
    gaps.push(validated);
  };

  let hasNavigationFailures = false;

  for (const route of routes.routes) {
    const safeRoutePath = sanitizeUrlPathname(route.path);
    if (repo && !coveredPaths.has(safeRoutePath) && !coveredPaths.has(route.path)) {
      const highRisk = /checkout|payment|auth|login|order/i.test(safeRoutePath);
      addGap({
        id: randomUUID(),
        path: safeRoutePath,
        severity: highRisk ? 'high' : 'medium',
        reason: `Route is not covered by existing tests: ${safeRoutePath}`,
        category: 'untested-route',
      });
    }

    const navErrors = route.consoleErrors.filter((e) => e.startsWith('Navigation error:'));
    if (navErrors.length > 0) {
      hasNavigationFailures = true;
      addGap({
        id: randomUUID(),
        path: safeRoutePath,
        severity: 'high',
        reason: `Navigation failed: ${redactSecretsInText(navErrors.join('; '))}`,
        category: 'console-error',
      });
    } else if (route.consoleErrors.length > 0) {
      addGap({
        id: randomUUID(),
        path: safeRoutePath,
        severity: 'high',
        reason: `Console errors detected (${route.consoleErrors.length})`,
        category: 'console-error',
      });
    }

    if (route.brokenLinks.length > 0) {
      addGap({
        id: randomUUID(),
        path: safeRoutePath,
        severity: 'medium',
        reason: `Broken or invalid links detected (${route.brokenLinks.length})`,
        category: 'broken-link',
      });
    }

    for (const violation of route.a11yViolations) {
      const impact = violation.impact.toLowerCase();
      const severity: Gap['severity'] =
        impact === 'critical'
          ? 'critical'
          : impact === 'serious'
            ? 'high'
            : impact === 'moderate'
              ? 'medium'
              : 'low';
      addGap({
        id: randomUUID(),
        path: safeRoutePath,
        severity,
        reason: `A11y violation ${violation.id} (${violation.impact}): ${violation.helpUrl}`,
        category: 'a11y',
      });
    }

    for (const lv of route.layoutViolations ?? []) {
      const severity: Gap['severity'] =
        lv.kind === 'broken-media' || lv.kind === 'sticky-overlap'
          ? 'high'
          : lv.kind === 'horizontal-overflow' && lv.viewport === 'mobile-390x844'
            ? 'high'
            : lv.kind === 'undersized-touch-target'
              ? 'low'
              : 'medium';
      addGap({
        id: randomUUID(),
        path: safeRoutePath,
        severity,
        reason: `Layout geometry [${lv.kind}] (${lv.viewport}): ${redactSecretsInText(lv.detail)}`,
        category: 'layout-geometry',
      });
    }

    for (const noop of route.noOpControls ?? []) {
      addGap({
        id: randomUUID(),
        path: safeRoutePath,
        severity: 'medium',
        reason: `No-op interactive control (${noop.triggerKind}): clicking "${redactSecretsInText(noop.label)}" (${redactSecretsInText(noop.selector)}) produced no observable DOM, ARIA, or network state change`,
        category: 'no-op-control',
      });
    }
  }

  const releaseConfidence = computeQualityScoreFromGaps(gaps, config.scoringWeights);

  const pagesScanned = routes.routes.length;
  let coverageWarning: GapAnalysis['coverageWarning'];
  if (routes.budgetExceeded) {
    coverageWarning = 'budget-exceeded';
  } else if (hasNavigationFailures) {
    coverageWarning = 'navigation-failures';
  } else if (pagesScanned < config.minPagesForConfidence) {
    coverageWarning = 'low-coverage';
  }

  return {
    analyzedAt: new Date().toISOString(),
    mode,
    releaseConfidence,
    coveragePagesScanned: pagesScanned,
    coverageBudgetExceeded: routes.budgetExceeded,
    coverageWarning,
    gaps,
  };
}
