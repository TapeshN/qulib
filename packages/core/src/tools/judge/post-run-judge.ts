import {
  evaluateViewportRenderMetrics,
  type ViewportRenderIntegrityResult,
  type ViewportRenderMetrics,
  type ViewportRenderOracleOptions,
} from './viewport-render-oracle.js';

export type PostRunVerdict =
  | 'clean_pass'
  | 'false_positive_blank_render_or_overlay'
  | 'false_failure_suite_drift'
  | 'verified_product_defect';

export type PostRunShipGate = 'ship' | 'no_ship' | 'self_heal_required';

export interface PostRunHttpObservation {
  url: string;
  status: number;
  method?: string;
}

export interface PostRunJudgeInput {
  scenarioId: string;
  scenarioTitle?: string;
  runnerReportedStatus: 'passed' | 'failed' | 'timed_out';
  httpResponses?: readonly PostRunHttpObservation[];
  consoleErrors?: readonly string[];
  uiToasts?: readonly string[];
  viewportMetrics?: ViewportRenderMetrics;
  viewportIntegrity?: ViewportRenderIntegrityResult;
  viewportOptions?: ViewportRenderOracleOptions;
  failureMessage?: string;
  selectorDriftDetected?: boolean;
  apiErrorCount?: number;
  /**
   * HTTP statuses this scenario intends to observe (e.g. `[403]` for a negative
   * authorization test). A passed run that saw a 401/403/404 not listed here is not a
   * clean pass — the judge fails closed to `no_ship`.
   */
  expectedHttpStatuses?: readonly number[];
}

export type PostRunDiagnosticCode = 'SPA_OR_ROUTE_404_MISMATCH';

export interface PostRunJudgeResult {
  scenarioId: string;
  scenarioTitle?: string;
  verdict: PostRunVerdict;
  shipGate: PostRunShipGate;
  confidence: number;
  overridesFalseGreen: boolean;
  diagnosticCodes?: PostRunDiagnosticCode[];
  viewportIntegrity?: ViewportRenderIntegrityResult;
  evidence: string[];
  recommendedActions: string[];
}

const SELECTOR_DRIFT_ERROR_PATTERNS: readonly RegExp[] = [
  /waiting\s+for\s+locator\b/i,
  /strict\s+mode\s+violation/i,
  /expected\s+to\s+find\s+element/i,
  /element\s+is\s+(?:not\s+attached|detached)/i,
  /locator\.click:\s*timeout/i,
  /timed\s+out\s+retrying\s+after\s+\d+ms:\s*expected\s+to\s+find/i,
  /no\s+element\s+matches\s+selector/i,
  /selector\s+resolved\s+to\s+hidden/i,
];

const PRODUCT_RUNTIME_ERROR_PATTERNS: readonly RegExp[] = [
  /\b(?:TypeError|ReferenceError|RangeError|SyntaxError|UnhandledPromiseRejection)\b/,
  /\b500\b|\b502\b|\b503\b|\b504\b/,
  /internal\s+server\s+error/i,
  /cors\s+policy|net::err_|failed\s+to\s+fetch/i,
  /chunkloaderror|out\s+of\s+memory/i,
];

const STATIC_ASSET_EXT = /\.(?:ico|png|jpe?g|gif|svg|webp|avif|css|js|mjs|map|woff2?|ttf|otf|eot)$/i;

function isStaticAssetUrl(url: string): boolean {
  let pathname = url;
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url.split(/[?#]/)[0] ?? url;
  }
  return STATIC_ASSET_EXT.test(pathname);
}

/**
 * Deterministic Post-Run Judge that separates true passes, silent blank-viewport
 * false positives, suite/selector drift false failures, and verified product defects.
 *
 * Zero LLM calls and zero network egress.
 */
export function evaluatePostRunVerdict(input: PostRunJudgeInput): PostRunJudgeResult {
  const evidence: string[] = [];
  const recommendedActions: string[] = [];

  const viewportIntegrity =
    input.viewportIntegrity ??
    (input.viewportMetrics
      ? evaluateViewportRenderMetrics(input.viewportMetrics, input.viewportOptions)
      : undefined);

  const server5xx = (input.httpResponses ?? []).filter((r) => r.status >= 500);
  const client4xxCritical = (input.httpResponses ?? []).filter(
    (r) => r.status === 401 || r.status === 403 || r.status === 404
  );
  const expectedStatuses = new Set(input.expectedHttpStatuses ?? []);
  // Unexpected auth/not-found responses: anything critical the scenario did not declare,
  // ignoring 404s for static assets (favicon, images, fonts, source maps…).
  const unexpectedCritical = client4xxCritical.filter(
    (r) => !expectedStatuses.has(r.status) && !(r.status === 404 && isStaticAssetUrl(r.url))
  );
  const consoleErrors = input.consoleErrors ?? [];
  const hasUncaughtRuntimeError = consoleErrors.some((msg) =>
    PRODUCT_RUNTIME_ERROR_PATTERNS.some((re) => re.test(msg))
  );
  const apiErrors = (input.apiErrorCount ?? 0) + server5xx.length;
  const hasGreenToast =
    Boolean(input.viewportMetrics?.hasGreenSuccessToast) ||
    (input.uiToasts ?? []).some((t) => /success|uploaded|saved|complete|done/i.test(t));

  if (server5xx.length > 0) {
    evidence.push(
      `Observed ${server5xx.length} HTTP 5xx response(s): ${server5xx.slice(0, 3).map((r) => `${r.status} ${r.url}`).join(', ')}`
    );
  }
  if (consoleErrors.length > 0) {
    evidence.push(`Observed ${consoleErrors.length} browser console error(s).`);
  }
  if (viewportIntegrity) {
    evidence.push(viewportIntegrity.summary);
  }

  // 1. Silent False-Positive Blank Viewport / Overlay Render Override
  if (viewportIntegrity && !viewportIntegrity.ok) {
    const overridesFalseGreen = input.runnerReportedStatus === 'passed';
    if (overridesFalseGreen) {
      evidence.push(
        `Runner reported PASSED${hasGreenToast ? ' with green success toast' : ''}, but viewport render oracle caught ${viewportIntegrity.defects.length} silent visual defect(s).`
      );
    }
    for (const d of viewportIntegrity.defects) {
      evidence.push(`[${d.code}] ${d.message}`);
    }
    recommendedActions.push(
      'Block release (no_ship) and inspect server-side derivative conversion, CORS/blob headers, and base canvas rasterization.'
    );
    recommendedActions.push(
      'Promote a @p0 @smoke blank-viewport render guard scenario via evolveSuiteFromTicketOrBug and require Red->Green proof before shipping.'
    );

    return {
      scenarioId: input.scenarioId,
      ...(input.scenarioTitle ? { scenarioTitle: input.scenarioTitle } : {}),
      verdict: 'false_positive_blank_render_or_overlay',
      shipGate: 'no_ship',
      confidence: 0.98,
      overridesFalseGreen,
      viewportIntegrity,
      evidence,
      recommendedActions,
    };
  }

  // 2. Runner passed — check if hidden 5xx or uncaught runtime errors invalidate the pass
  if (input.runnerReportedStatus === 'passed') {
    if (apiErrors > 0 || hasUncaughtRuntimeError) {
      evidence.push(
        'Runner reported PASSED, but unhandled 5xx API failures or uncaught runtime exceptions occurred during the flow.'
      );
      recommendedActions.push(
        'Block release (no_ship) until backend 5xx responses and uncaught client errors are resolved.'
      );
      return {
        scenarioId: input.scenarioId,
        ...(input.scenarioTitle ? { scenarioTitle: input.scenarioTitle } : {}),
        verdict: 'verified_product_defect',
        shipGate: 'no_ship',
        confidence: 0.92,
        overridesFalseGreen: true,
        ...(viewportIntegrity ? { viewportIntegrity } : {}),
        evidence,
        recommendedActions,
      };
    }

    if (unexpectedCritical.length > 0) {
      evidence.push(
        `Runner reported PASSED, but observed ${unexpectedCritical.length} unexpected 401/403/404 response(s): ` +
          unexpectedCritical
            .slice(0, 3)
            .map((r) => `${r.status} ${r.method ? r.method + ' ' : ''}${r.url}`)
            .join(', ')
      );
      recommendedActions.push(
        'Block release (no_ship): a protected or required resource was denied or missing during a passing flow. ' +
          'If the scenario is a negative authorization test, declare expectedHttpStatuses (e.g. [403]).'
      );
      return {
        scenarioId: input.scenarioId,
        ...(input.scenarioTitle ? { scenarioTitle: input.scenarioTitle } : {}),
        verdict: 'verified_product_defect',
        shipGate: 'no_ship',
        confidence: 0.8,
        overridesFalseGreen: true,
        ...(viewportIntegrity ? { viewportIntegrity } : {}),
        evidence,
        recommendedActions,
      };
    }

    evidence.push('Runner passed with zero 5xx errors, zero uncaught runtime errors, and healthy render checks.');
    return {
      scenarioId: input.scenarioId,
      ...(input.scenarioTitle ? { scenarioTitle: input.scenarioTitle } : {}),
      verdict: 'clean_pass',
      shipGate: 'ship',
      confidence: viewportIntegrity ? 0.96 : 0.88,
      overridesFalseGreen: false,
      ...(viewportIntegrity ? { viewportIntegrity } : {}),
      evidence,
      recommendedActions: [],
    };
  }

  // 3. Runner failed / timed out — classify SPA/route 404 mismatch, suite drift, vs verified product defect
  const failureMsg = input.failureMessage ?? '';
  const authBoundaryContext =
    /(?:auth|rbac|middleware|protected|login|sign-?in|session|boundary|unauthenticated|401|403)/i.test(
      `${input.scenarioId} ${input.scenarioTitle ?? ''} ${failureMsg}`
    );
  const notFoundResponses = (input.httpResponses ?? []).filter((r) => r.status === 404);
  const non404AuthClientErrors = (input.httpResponses ?? []).filter(
    (r) => r.status === 401 || r.status === 403
  );
  const healthyRootOrLogin = (input.httpResponses ?? []).some((r) => r.status >= 200 && r.status < 400);
  const probedNonRootProtectedPath = notFoundResponses.some((r) => {
    try {
      const p = new URL(r.url).pathname.replace(/\/+$/, '') || '/';
      return p !== '/' && !/^\/(?:login|signin|sign-in|auth)$/i.test(p);
    } catch {
      return r.url.trim() !== '/' && !/\/(?:login|signin|sign-in)$/i.test(r.url);
    }
  });

  if (
    authBoundaryContext &&
    notFoundResponses.length > 0 &&
    (healthyRootOrLogin || probedNonRootProtectedPath) &&
    apiErrors === 0 &&
    !hasUncaughtRuntimeError
  ) {
    evidence.push(
      `[SPA_OR_ROUTE_404_MISMATCH] Auth-boundary check hit HTTP 404 on probed route(s): ${notFoundResponses.slice(0, 3).map((r) => r.url).join(', ')} (0 HTTP 5xx, 0 runtime crashes).`
    );
    if (failureMsg) {
      evidence.push(`Failure detail: ${failureMsg.slice(0, 180)}`);
    }
    recommendedActions.push(
      'Capture the post-login workspace URL dynamically (from the authenticated landing route or live route inventory) instead of probing a hardcoded route path.'
    );
    return {
      scenarioId: input.scenarioId,
      ...(input.scenarioTitle ? { scenarioTitle: input.scenarioTitle } : {}),
      verdict: 'false_failure_suite_drift',
      shipGate: 'self_heal_required',
      confidence: 0.91,
      overridesFalseGreen: false,
      diagnosticCodes: ['SPA_OR_ROUTE_404_MISMATCH'],
      ...(viewportIntegrity ? { viewportIntegrity } : {}),
      evidence,
      recommendedActions,
    };
  }

  const looksLikeSelectorDrift =
    Boolean(input.selectorDriftDetected) ||
    SELECTOR_DRIFT_ERROR_PATTERNS.some((re) => re.test(failureMsg));
  const looksLikeProductDefect =
    apiErrors > 0 ||
    hasUncaughtRuntimeError ||
    non404AuthClientErrors.length > 0 ||
    client4xxCritical.length > 0 ||
    PRODUCT_RUNTIME_ERROR_PATTERNS.some((re) => re.test(failureMsg));

  if (looksLikeSelectorDrift && !looksLikeProductDefect) {
    evidence.push(
      `Failure matches test selector/locator drift with zero backend 5xx or runtime crashes${failureMsg ? ` ("${failureMsg.slice(0, 140)}")` : ''}.`
    );
    recommendedActions.push(
      'Run self-healing locator repair against resilient data-testid / ARIA-role anchors and re-verify before blocking release.'
    );
    return {
      scenarioId: input.scenarioId,
      ...(input.scenarioTitle ? { scenarioTitle: input.scenarioTitle } : {}),
      verdict: 'false_failure_suite_drift',
      shipGate: 'self_heal_required',
      confidence: 0.9,
      overridesFalseGreen: false,
      ...(viewportIntegrity ? { viewportIntegrity } : {}),
      evidence,
      recommendedActions,
    };
  }

  if (failureMsg) {
    evidence.push(`Failure assertion/error: ${failureMsg.slice(0, 240)}`);
  }
  recommendedActions.push(
    'Block release (no_ship), file a verified bug ticket, and verify fix with verifyRedToGreenRemediation.'
  );

  return {
    scenarioId: input.scenarioId,
    ...(input.scenarioTitle ? { scenarioTitle: input.scenarioTitle } : {}),
    verdict: 'verified_product_defect',
    shipGate: 'no_ship',
    confidence: looksLikeProductDefect ? 0.95 : 0.85,
    overridesFalseGreen: false,
    ...(viewportIntegrity ? { viewportIntegrity } : {}),
    evidence,
    recommendedActions,
  };
}
