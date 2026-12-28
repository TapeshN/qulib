import { randomUUID } from 'node:crypto';
import { type HarnessConfig, type DetectedAuth } from './schemas/config.schema.js';
import type { Gap, GapAnalysis } from './schemas/gap-analysis.schema.js';
import { RouteInventorySchema, type RouteInventory } from './schemas/route-inventory.schema.js';
import type { RepoAnalysis } from './schemas/repo-analysis.schema.js';
import type { DecisionLogEntry } from './schemas/decision-log.schema.js';
import { PublicSurfaceSchema, type PublicSurface } from './schemas/public-surface.schema.js';
import { observe } from './phases/observe.js';
import { think } from './phases/think.js';
import { act } from './phases/act.js';
import {
  checkStorageStateBinding,
  detectAuth,
  validateStorageState,
  type StorageStateValidationResult,
} from './tools/auth/detect.js';
import { analyzeGaps, computeCoverageScore, computeQualityScoreFromGaps } from './tools/scoring/gaps.js';
import { analyzeAuthSurfaceGaps } from './tools/auth/surface.js';
import { buildPublicSurface } from './tools/scoring/public-surface.js';
import { buildAuthBlockGap, buildStorageStateInvalidGap } from './tools/auth/gaps.js';
import { finalizeGapAnalysisFromDraft, type GapAnalysisDraft } from './phases/think-finalize.js';
import type { AnalyzeProgressSink } from './harness/progress-log.js';
import type { TelemetrySink } from './telemetry/telemetry.interface.js';
import { emitTelemetry, redactUrlForTelemetry } from './telemetry/emit.js';
import { isNoEgressActive } from './llm/provider-registry.js';
import { sanitizeUrlForOutput, sanitizeUrlPathname } from './security/url-safety.js';
import { runWithSecretTaint } from './security/secret-taint.js';
import { assertAllowedBrowserTargetUrl } from './security/network-policy.js';

export type AnalyzeStatus = 'complete' | 'blocked' | 'partial';

export interface AnalyzeOptions {
  url: string;
  repoPath?: string;
  config: HarnessConfig;
  writeArtifacts?: boolean;
  skipAuthDetection?: boolean;
  progressLog?: AnalyzeProgressSink;
  telemetry?: TelemetrySink;
}

export interface AnalyzeResult {
  status: AnalyzeStatus;
  coverageScore: number | null;
  /** Quality of evaluated pages only; `null` when no evaluable surface produced a score (fully blocked). */
  releaseConfidence: number | null;
  /** Same entries as `gapAnalysis.gaps` for consumers that read a flat `gaps` field. */
  gaps: Gap[];
  gapAnalysis: GapAnalysis;
  /** Authenticated crawl scope only; empty routes when the scan stopped at an auth wall without credentials. */
  routeInventory: RouteInventory;
  repoInventory: RepoAnalysis | null;
  decisionLog: DecisionLogEntry[];
  detectedAuth?: DetectedAuth;
  /** Crawled public routes and their gap-derived surface (complete scans); OAuth-wall scans use the pre-auth crawl only. */
  publicSurface: PublicSurface | null;
}

function logScanEnd(progress: AnalyzeProgressSink | undefined, result: AnalyzeResult): void {
  const rc = result.releaseConfidence === null ? 'null' : String(result.releaseConfidence);
  const cs = result.coverageScore === null ? 'null' : String(result.coverageScore);
  progress?.info(`status=${result.status} | coverageScore=${cs} | releaseConfidence=${rc} | gaps=${result.gaps.length}`);
  for (const g of result.gaps) {
    progress?.debug(`gap id=${g.id} severity=${g.severity} category=${g.category}`);
  }
  if (process.env.QULIB_DEBUG === '1') {
    progress?.debug(`gaps json=${JSON.stringify(result.gaps)}`);
  }
}

export async function analyzeApp(options: AnalyzeOptions): Promise<AnalyzeResult> {
  return runWithSecretTaint(async () => {
    // Register any credential-bearing path token from the entry URL into the scan taint set
    try {
      sanitizeUrlPathname(new URL(options.url).pathname);
    } catch {
      /* handled by assertAllowedBrowserTargetUrl */
    }
    // A storage-state session is checked against the target from local host files first, so a
    // handle not bound to a caller-selected target is refused before any DNS lookup or navigation.
    const storageStateRefusal = await refuseUnboundStorageStateOffline(options);
    if (storageStateRefusal) {
      return analyzeAppWithinTaintContext(options, storageStateRefusal);
    }
    await assertAllowedBrowserTargetUrl(options.url, options.config.networkPolicy, 'url');
    return analyzeAppWithinTaintContext(options);
  });
}

function storageStateSecurityOptions(auth: Extract<HarnessConfig['auth'], { type: 'storage-state' }>) {
  return {
    allowedRootDir: auth.allowedRootDir,
    requireOwnerOnly: auth.requireOwnerOnly,
    allowedOrigins: auth.allowedOrigins,
    strictAllEntriesApproved: auth.strictAllEntriesApproved ?? true,
    ...(auth.requireExactCookieHosts !== undefined && {
      requireExactCookieHosts: auth.requireExactCookieHosts,
    }),
  };
}

async function refuseUnboundStorageStateOffline(
  options: AnalyzeOptions
): Promise<StorageStateValidationResult | undefined> {
  const auth = options.config.auth;
  if (auth?.type !== 'storage-state') return undefined;
  const binding = await checkStorageStateBinding(options.url, auth.path, storageStateSecurityOptions(auth));
  return binding.ok ? undefined : binding.result;
}

async function analyzeAppWithinTaintContext(
  options: AnalyzeOptions,
  storageStateRefusal?: StorageStateValidationResult
): Promise<AnalyzeResult> {
  const safeTargetUrl = sanitizeUrlForOutput(options.url);
  const writeArtifacts = options.writeArtifacts ?? false;
  const noEgress = isNoEgressActive(options.config.noEgress);
  const effectiveTelemetry = noEgress ? undefined : options.telemetry;
  const effectiveConfig: HarnessConfig =
    noEgress && options.config.llmProvider !== 'ollama'
      ? { ...options.config, noEgress: true, enableLlmScenarios: false }
      : noEgress
        ? { ...options.config, noEgress: true }
        : options.config;
  const decisionLog: DecisionLogEntry[] = [];
  const progress = options.progressLog;
  const sessionId = randomUUID();
  const artifacts = {
    writeArtifacts,
    decisionMemory: decisionLog,
    telemetrySessionId: sessionId,
    ...(effectiveTelemetry !== undefined && { telemetry: effectiveTelemetry }),
    ...(progress !== undefined && { progressLog: progress }),
  };

  emitTelemetry(effectiveTelemetry, 'scan.started', sessionId, {
    url: redactUrlForTelemetry(options.url),
    maxPagesToScan: effectiveConfig.maxPagesToScan,
    hasAuth: Boolean(effectiveConfig.auth),
  });

  progress?.info(`Starting scan → ${safeTargetUrl} maxPagesToScan=${effectiveConfig.maxPagesToScan}`);

  if (effectiveConfig.auth?.type === 'storage-state') {
    progress?.info('Validating provided storage state before crawl…');
    const validation =
      storageStateRefusal ??
      (await validateStorageState(options.url, effectiveConfig.auth.path, effectiveConfig.timeoutMs, {
        ...storageStateSecurityOptions(effectiveConfig.auth),
        networkPolicy: effectiveConfig.networkPolicy,
        readOnlyMode: effectiveConfig.readOnlyMode,
      }));

    let targetOriginForTelemetry: string;
    try {
      targetOriginForTelemetry = new URL(options.url).origin;
    } catch {
      targetOriginForTelemetry = '[unparseable-target-url]';
    }
    emitTelemetry(effectiveTelemetry, 'auth.storage-state.validated', sessionId, {
      targetOrigin: targetOriginForTelemetry,
      valid: validation.valid,
      reasonCode: validation.reasonCode,
      storageStateProvided: true,
    });

    if (!validation.valid) {
      progress?.warn(
        `Storage state rejected (${validation.reasonCode}): ${validation.reason}. Skipping crawl.`
      );

      decisionLog.push({
        timestamp: new Date().toISOString(),
        phase: 'observe',
        decision: 'storage-state-invalid',
        reason: `${validation.reasonCode}: ${validation.reason}`,
        metadata: {
          reasonCode: validation.reasonCode,
          targetOrigin: targetOriginForTelemetry,
        },
      });

      const invalidGap = buildStorageStateInvalidGap({
        url: options.url,
        reasonCode: validation.reasonCode === 'ok' ? 'unknown' : validation.reasonCode,
        reason: validation.reason,
      });

      const draft: GapAnalysisDraft = {
        analyzedAt: new Date().toISOString(),
        mode: 'auth-required',
        releaseConfidence: 0,
        coveragePagesScanned: 0,
        coverageBudgetExceeded: false,
        coverageWarning: 'auth-required',
        gaps: [invalidGap],
      };

      const costContext: Pick<
        GapAnalysis,
        'mode' | 'coveragePagesScanned' | 'releaseConfidence' | 'gaps'
      > = {
        mode: 'auth-required',
        coveragePagesScanned: 0,
        releaseConfidence: 0,
        gaps: [invalidGap],
      };

      const gapAnalysis = await finalizeGapAnalysisFromDraft(
        draft,
        effectiveConfig,
        artifacts,
        costContext
      );

      const emptyAuthRoutes = RouteInventorySchema.parse({
        scannedAt: new Date().toISOString(),
        baseUrl: safeTargetUrl,
        routes: [],
        pagesSkipped: 0,
        budgetExceeded: false,
      });

      await act(gapAnalysis, effectiveConfig, artifacts);

      const blockedResult: AnalyzeResult = {
        status: 'blocked',
        coverageScore: null,
        releaseConfidence: 0,
        gaps: gapAnalysis.gaps,
        gapAnalysis,
        routeInventory: emptyAuthRoutes,
        repoInventory: null,
        decisionLog,
        publicSurface: null,
      };
      logScanEnd(progress, blockedResult);
      emitTelemetry(effectiveTelemetry, 'scan.blocked', sessionId, {
        status: blockedResult.status,
        coverageScore: blockedResult.coverageScore,
        releaseConfidence: blockedResult.releaseConfidence,
        gapCount: blockedResult.gaps.length,
        reasonCode: validation.reasonCode,
      });
      return blockedResult;
    }
  }

  let detectedAuth: DetectedAuth | undefined;
  let authWall = false;
  if (!effectiveConfig.auth && !options.skipAuthDetection) {
    detectedAuth = await detectAuth(
      options.url,
      effectiveConfig.timeoutMs,
      progress,
      effectiveConfig.networkPolicy
    );
    authWall = Boolean(detectedAuth.hasAuth);
    if (detectedAuth.hasAuth) {
      emitTelemetry(effectiveTelemetry, 'auth.detected', sessionId, {
        authType: detectedAuth.type,
        hasAuth: true,
      });
    }
  }

  const observed = await observe(options.url, options.repoPath, effectiveConfig, artifacts);

  if (authWall && !effectiveConfig.auth && detectedAuth) {
    decisionLog.push({
      timestamp: new Date().toISOString(),
      phase: 'observe',
      decision: 'auth-required',
      reason: detectedAuth.recommendation,
      metadata: { detection: detectedAuth },
    });

    const status: AnalyzeStatus = observed.routes.routes.length === 0 ? 'blocked' : 'partial';
    if (status === 'blocked') {
      progress?.warn('Scan blocked by auth wall');
    } else {
      progress?.warn('Auth wall: continuing with public surface only (partial)');
    }

    const mode = observed.repo ? 'url-repo' : 'url-only';
    const publicAnalysis = analyzeGaps(observed.routes, observed.repo, mode, effectiveConfig);
    const publicSurface = PublicSurfaceSchema.parse(
      buildPublicSurface(observed.routes.routes, publicAnalysis.gaps)
    );
    progress?.info(`Public surface crawl: ${publicSurface.pages.length} page(s) reachable pre-auth`);

    const authSurfaceGaps = await analyzeAuthSurfaceGaps(
      options.url,
      detectedAuth,
      effectiveConfig.timeoutMs,
      {
        readOnlyMode: effectiveConfig.readOnlyMode,
        networkPolicy: effectiveConfig.networkPolicy,
      }
    );
    const authBlockGap = buildAuthBlockGap(options.url);
    const qualityInputGaps = [...publicAnalysis.gaps, ...authSurfaceGaps];
    const qualityScore = computeQualityScoreFromGaps(qualityInputGaps, effectiveConfig.scoringWeights);
    const draftRelease = status === 'blocked' ? null : qualityScore;

    const draft: GapAnalysisDraft = {
      analyzedAt: new Date().toISOString(),
      mode: 'auth-required',
      releaseConfidence: draftRelease,
      coveragePagesScanned: 0,
      coverageBudgetExceeded: false,
      coverageWarning: 'auth-required',
      gaps: [...authSurfaceGaps, authBlockGap],
    };

    const costContext: Pick<GapAnalysis, 'mode' | 'coveragePagesScanned' | 'releaseConfidence' | 'gaps'> = {
      mode: publicAnalysis.mode,
      coveragePagesScanned: observed.routes.routes.length,
      releaseConfidence: qualityScore,
      gaps: publicAnalysis.gaps,
    };

    const gapAnalysis = await finalizeGapAnalysisFromDraft(
      draft,
      effectiveConfig,
      artifacts,
      costContext
    );

    const emptyAuthRoutes = RouteInventorySchema.parse({
      scannedAt: new Date().toISOString(),
      baseUrl: safeTargetUrl,
      routes: [],
      pagesSkipped: 0,
      budgetExceeded: false,
    });

    await act(gapAnalysis, effectiveConfig, artifacts);

    const result: AnalyzeResult = {
      status,
      coverageScore: computeCoverageScore(observed.routes),
      releaseConfidence: draftRelease,
      gaps: gapAnalysis.gaps,
      gapAnalysis,
      routeInventory: emptyAuthRoutes,
      repoInventory: observed.repo,
      decisionLog,
      detectedAuth,
      publicSurface,
    };
    logScanEnd(progress, result);
    emitTelemetry(
      effectiveTelemetry,
      status === 'blocked' ? 'scan.blocked' : 'scan.completed',
      sessionId,
      {
        status: result.status,
        coverageScore: result.coverageScore,
        releaseConfidence: result.releaseConfidence,
        gapCount: result.gaps.length,
      }
    );
    return result;
  }

  const analysis = await think(observed, effectiveConfig, artifacts);
  await act(analysis, effectiveConfig, artifacts);

  const publicSurface = PublicSurfaceSchema.parse(
    buildPublicSurface(observed.routes.routes, analysis.gaps)
  );
  progress?.info(`Public surface crawl: ${publicSurface.pages.length} page(s) reachable pre-auth`);

  const allNavFailed =
    observed.routes.routes.length === 0 ||
    observed.routes.routes.every((rt) => rt.statusCode === undefined);

  const result: AnalyzeResult = {
    status: allNavFailed ? 'blocked' : 'complete',
    coverageScore: allNavFailed ? 0 : computeCoverageScore(observed.routes),
    releaseConfidence: allNavFailed ? null : analysis.releaseConfidence,
    gaps: analysis.gaps,
    gapAnalysis: analysis,
    routeInventory: observed.routes,
    repoInventory: observed.repo,
    decisionLog,
    ...(detectedAuth !== undefined && { detectedAuth }),
    publicSurface,
  };
  logScanEnd(progress, result);
  emitTelemetry(effectiveTelemetry, allNavFailed ? 'scan.blocked' : 'scan.completed', sessionId, {
    status: result.status,
    coverageScore: result.coverageScore,
    releaseConfidence: result.releaseConfidence,
    gapCount: result.gaps.length,
  });
  return result;
}
