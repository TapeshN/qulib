import {
  redactSecretsInText,
  sanitizeHeadersForRetention,
  sanitizeUrlForOutput,
  sanitizeUrlPathname,
  type AnalyzeResult,
} from '@qulib/core';

function sanitizeLinkForMcpExport(link: string): string {
  if (link.startsWith('/') && !link.startsWith('//')) {
    const clean = link.split('?')[0]!.split('#')[0]!;
    return sanitizeUrlPathname(clean);
  }
  return sanitizeUrlForOutput(link);
}

function sanitizeSemanticElementForMcpExport(
  el: NonNullable<AnalyzeResult['routeInventory']['routes'][number]['semanticElements']>[number]
) {
  return {
    ...el,
    name: redactSecretsInText(el.name),
    ...(el.testId ? { testId: redactSecretsInText(el.testId) } : {}),
    ...(el.elemId ? { elemId: redactSecretsInText(el.elemId) } : {}),
    ...(el.hrefPath ? { hrefPath: sanitizeUrlPathname(el.hrefPath) } : {}),
  };
}

function sanitizeRouteForMcpExport(
  route: AnalyzeResult['routeInventory']['routes'][number]
): AnalyzeResult['routeInventory']['routes'][number] {
  const safeHeaders = sanitizeHeadersForRetention(route.headers);
  const { bodySnippet: _omittedBody, headers: _omittedHeaders, ...rest } = route;
  return {
    ...rest,
    path: sanitizeUrlPathname(rest.path),
    pageTitle: redactSecretsInText(rest.pageTitle),
    links: rest.links.map(sanitizeLinkForMcpExport),
    buttonLabels: rest.buttonLabels.map((b) => redactSecretsInText(b)),
    consoleErrors: rest.consoleErrors.map((e) => redactSecretsInText(e)),
    brokenLinks: rest.brokenLinks.map((bl) => ({
      ...bl,
      url: sanitizeLinkForMcpExport(bl.url),
      ...(bl.reason ? { reason: redactSecretsInText(bl.reason) } : {}),
    })),
    ...(rest.noOpControls
      ? {
          noOpControls: rest.noOpControls.map((n) => ({
            ...n,
            selector: redactSecretsInText(n.selector),
            label: redactSecretsInText(n.label),
          })),
        }
      : {}),
    ...(rest.semanticElements
      ? {
          semanticElements: rest.semanticElements.map(sanitizeSemanticElementForMcpExport),
        }
      : {}),
    ...(rest.layoutViolations
      ? {
          layoutViolations: rest.layoutViolations.map((lv) => ({
            ...lv,
            selector: redactSecretsInText(lv.selector),
            detail: redactSecretsInText(lv.detail),
          })),
        }
      : {}),
    ...(safeHeaders ? { headers: safeHeaders } : {}),
  };
}

function sanitizeGapForMcpExport(
  gap: AnalyzeResult['gaps'][number]
): AnalyzeResult['gaps'][number] {
  return {
    ...gap,
    path: sanitizeUrlPathname(gap.path),
    reason: redactSecretsInText(gap.reason),
    ...(gap.description !== undefined ? { description: redactSecretsInText(gap.description) } : {}),
    ...(gap.recommendation !== undefined
      ? { recommendation: redactSecretsInText(gap.recommendation) }
      : {}),
  };
}

function sanitizeFullAnalyzeResultForMcp(result: AnalyzeResult): AnalyzeResult {
  const safeBaseUrl = sanitizeUrlForOutput(result.routeInventory.baseUrl);
  const nextRoutes = result.routeInventory.routes.map(sanitizeRouteForMcpExport);
  const nextPublicPages = result.publicSurface
    ? result.publicSurface.pages.map(sanitizeRouteForMcpExport)
    : undefined;
  const nextGaps = result.gaps.map(sanitizeGapForMcpExport);
  const nextAnalysisGaps = result.gapAnalysis.gaps.map(sanitizeGapForMcpExport);
  const nextSemanticSnapshots = result.gapAnalysis.semanticSnapshots
    ? result.gapAnalysis.semanticSnapshots.map((snap) => ({
        path: sanitizeUrlPathname(snap.path),
        elements: snap.elements.map(sanitizeSemanticElementForMcpExport),
      }))
    : undefined;

  return {
    ...result,
    gaps: nextGaps,
    gapAnalysis: {
      ...result.gapAnalysis,
      gaps: nextAnalysisGaps,
      ...(nextSemanticSnapshots ? { semanticSnapshots: nextSemanticSnapshots } : {}),
    },
    routeInventory: {
      ...result.routeInventory,
      baseUrl: safeBaseUrl,
      routes: nextRoutes,
    },
    ...(result.publicSurface && nextPublicPages
      ? {
          publicSurface: {
            ...result.publicSurface,
            pages: nextPublicPages,
            gaps: result.publicSurface.gaps.map(sanitizeGapForMcpExport),
          },
        }
      : {}),
  };
}

const severityOrder = { critical: 0, high: 1, medium: 2, low: 3 } as const;

function topGapsBySeverity(gaps: AnalyzeResult['gaps'], limit: number) {
  return [...gaps].sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]).slice(0, limit);
}

function nextDeterministicChecks(gaps: AnalyzeResult['gaps'], conversion: string[]): string[] {
  const out: string[] = [];
  const byCat = new Map<string, number>();
  for (const g of gaps) {
    byCat.set(g.category, (byCat.get(g.category) ?? 0) + 1);
  }
  for (const [cat, n] of [...byCat.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)) {
    out.push(`Add or tighten deterministic coverage for **${cat}** (${n} gap(s) in this scan).`);
  }
  out.push(...conversion.slice(0, 2));
  return out.slice(0, 5);
}

export function summarizeAnalyzeResult(result: AnalyzeResult, includeFullReport: boolean) {
  if (includeFullReport) {
    return sanitizeFullAnalyzeResultForMcp(result);
  }
  const g = result.gapAnalysis;
  const ci = g.costIntelligence;
  const top = topGapsBySeverity(result.gaps, 5);
  const costSummary = ci
    ? {
        maxOutputTokensPerLlmCall: ci.maxOutputTokensPerLlmCall,
        usageDataQuality: ci.usageSummary.dataQuality,
        totalInputTokens: ci.usageSummary.totalInputTokens,
        totalOutputTokens: ci.usageSummary.totalOutputTokens,
        budgetWarningCount: ci.budgetWarnings.length,
        maturityLevel: ci.deterministicMaturity.level,
        maturityLabel: ci.deterministicMaturity.label,
      }
    : null;

  const ps = result.publicSurface;

  const repo = result.repoInventory;
  const repoInventorySummary = repo
    ? {
        repoPath: repo.repoPath,
        scannedAt: repo.scannedAt,
        routeCount: repo.routes.length,
        testFileCount: repo.testFiles.length,
        missingTestIdCount: repo.missingTestIds.length,
        interactiveTsxFilesScanned: repo.interactiveTsxFilesScanned ?? null,
        cypressDetected: repo.cypressStructure.detected,
        ...(repo.framework && {
          framework: {
            primary: repo.framework.primary,
            confidence: repo.framework.confidence,
            testFrameworks: repo.framework.testFrameworks,
            evidenceCount: repo.framework.evidence.length,
          },
        }),
      }
    : null;

  return {
    summary: {
      status: result.status,
      coverageScore: result.coverageScore,
      releaseConfidence: g.releaseConfidence,
      mode: g.mode,
      coveragePagesScanned: g.coveragePagesScanned,
      coverageBudgetExceeded: g.coverageBudgetExceeded,
      coverageWarning: g.coverageWarning ?? null,
      gapCount: g.gaps.length,
      scenarioCount: g.scenarios.length,
      generatedTestCount: g.generatedTests.length,
      publicSurface:
        ps === null
          ? null
          : {
              pageCount: ps.pages.length,
              gapCount: ps.gaps.length,
              accessibilityViolationCount: ps.accessibilityViolations.length,
              brokenLinkCount: ps.brokenLinks.length,
            },
    },
    topGaps: top.map((x) => ({
      path: sanitizeUrlPathname(x.path),
      category: x.category,
      severity: x.severity,
      reason: redactSecretsInText(x.reason),
    })),
    costIntelligenceSummary: costSummary,
    costIntelligence: ci ?? null,
    nextDeterministicChecks: ci
      ? nextDeterministicChecks(result.gaps, ci.conversionRecommendations)
      : nextDeterministicChecks(result.gaps, []),
    gapAnalysisPreview: {
      analyzedAt: g.analyzedAt,
      gapsSample: g.gaps.slice(0, 8).map(sanitizeGapForMcpExport),
      scenariosOmitted: g.scenarios.length,
      generatedTestsOmitted: g.generatedTests.length,
    },
    routeInventorySummary: {
      scannedAt: result.routeInventory.scannedAt,
      baseUrl: sanitizeUrlForOutput(result.routeInventory.baseUrl),
      routeCount: result.routeInventory.routes.length,
      pagesSkipped: result.routeInventory.pagesSkipped,
      budgetExceeded: result.routeInventory.budgetExceeded,
    },
    ...(repo?.automationMaturity && {
      automationMaturitySummary: {
        overallScore: repo.automationMaturity.overallScore,
        level: repo.automationMaturity.level,
        label: repo.automationMaturity.label,
        topRecommendations: repo.automationMaturity.topRecommendations,
        dimensions: repo.automationMaturity.dimensions.map((d) => ({
          dimension: d.dimension,
          score: d.score,
          applicability: d.applicability ?? 'applicable',
          ...(d.guidance !== undefined && { guidance: d.guidance }),
        })),
      },
    }),
    repoInventorySummary,
    decisionLogPreview: result.decisionLog.slice(-8),
    ...(result.detectedAuth !== undefined && { detectedAuth: result.detectedAuth }),
    includeFullReport: false,
    note: 'Summary-first payload. Pass includeFullReport: true for the full gapAnalysis (all scenarios, generated tests) and the full repoInventory (test files, missing test IDs).',
  };
}
