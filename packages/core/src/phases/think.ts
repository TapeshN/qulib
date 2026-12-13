import type { HarnessConfig } from '../schemas/config.schema.js';
import { GapAnalysisSchema, type GapAnalysis } from '../schemas/gap-analysis.schema.js';
import type { ObserveResult } from './observe.js';
import { analyzeGaps, computeQualityScoreFromGaps } from '../tools/scoring/gaps.js';
import { detectPromptLeakage } from '../tools/scoring/prompt-leakage.js';
import { logDecision } from '../harness/decision-logger.js';
import type { RunArtifactsOptions } from '../harness/run-options.js';
import { finalizeGapAnalysisFromDraft } from './think-finalize.js';
import { emitTelemetry } from '../telemetry/emit.js';

export async function think(
  observed: ObserveResult,
  config: HarnessConfig,
  artifacts: RunArtifactsOptions = { writeArtifacts: true }
): Promise<GapAnalysis> {
  const sessionId = artifacts.telemetrySessionId ?? 'none';
  const mode = observed.repo ? 'url-repo' : 'url-only';
  const logOpts = {
    persist: artifacts.writeArtifacts,
    memory: artifacts.decisionMemory,
    outputDir: config.outputDir,
  };

  emitTelemetry(artifacts.telemetry, 'phase.think.started', sessionId, { mode });

  const gapBlock = analyzeGaps(observed.routes, observed.repo, mode, config);

  // Merge prompt-leakage gaps from all scanned routes (additive signal).
  const promptLeakageGaps = observed.routes.routes.flatMap((route) =>
    detectPromptLeakage(route)
  );

  const semanticSnapshots = observed.routes.routes
    .filter((route) => route.semanticElements && route.semanticElements.length > 0)
    .map((route) => ({
      path: route.path,
      elements: route.semanticElements!,
    }));

  // Score the COMPLETE gap list: prompt-leakage gaps are appended after analyzeGaps, so the
  // release confidence must be recomputed or detected leaks would never cost any points.
  const allGaps = [...gapBlock.gaps, ...promptLeakageGaps];
  // Fail closed: when no route loaded a document (every navigation failed, or nothing was
  // crawled) there is no evaluated surface to score. Same predicate analyzeApp uses for
  // `status: 'blocked'`, applied BEFORE act() persists the report so report.md says
  // NOT SCORED instead of READY and the report agrees with the returned result.
  const noDocumentLoaded =
    observed.routes.routes.length === 0 ||
    observed.routes.routes.every((route) => route.statusCode === undefined);
  const releaseConfidence =
    noDocumentLoaded || gapBlock.releaseConfidence === null
      ? null
      : computeQualityScoreFromGaps(allGaps, config.scoringWeights);

  const draft = {
    analyzedAt: gapBlock.analyzedAt,
    mode: gapBlock.mode,
    releaseConfidence,
    coveragePagesScanned: gapBlock.coveragePagesScanned,
    coverageBudgetExceeded: gapBlock.coverageBudgetExceeded,
    coverageWarning: gapBlock.coverageWarning,
    gaps: allGaps,
    ...(semanticSnapshots.length > 0 ? { semanticSnapshots } : {}),
  };

  const partialAnalysis = GapAnalysisSchema.parse({
    ...draft,
    scenarios: [],
    generatedTests: [],
  });

  await logDecision(
    {
      timestamp: new Date().toISOString(),
      phase: 'think',
      decision: 'gap-analysis-complete',
      reason: `Computed ${partialAnalysis.gaps.length} gaps with release confidence ${String(partialAnalysis.releaseConfidence)}`,
      metadata: {
        mode,
        gapCount: partialAnalysis.gaps.length,
        releaseConfidence: partialAnalysis.releaseConfidence,
      },
    },
    logOpts
  );

  const finalized = await finalizeGapAnalysisFromDraft(draft, config, artifacts);

  emitTelemetry(artifacts.telemetry, 'phase.think.completed', sessionId, {
    gapCount: finalized.gaps.length,
    mode: finalized.mode,
  });

  return finalized;
}

export { finalizeGapAnalysisFromDraft } from './think-finalize.js';
export type { GapAnalysisDraft } from './think-finalize.js';
