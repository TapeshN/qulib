export {
  DEFAULT_MIN_LUMINANCE_VARIANCE,
  DEFAULT_MAX_BLANK_WHITE_RATIO,
  evaluateViewportRenderMetrics,
  inspectViewportRenderIntegrity,
  type ViewportCanvasRole,
  type ViewportCanvasSample,
  type ViewportImageSample,
  type FailedMediaRequestSample,
  type ViewportRenderMetrics,
  type ViewportRenderOracleOptions,
  type ViewportDefectCode,
  type ViewportRenderDefect,
  type ViewportRenderIntegrityResult,
} from './viewport-render-oracle.js';
export {
  evaluatePostRunVerdict,
  type PostRunVerdict,
  type PostRunShipGate,
  type PostRunDiagnosticCode,
  type PostRunHttpObservation,
  type PostRunJudgeInput,
  type PostRunJudgeResult,
} from './post-run-judge.js';
export {
  verifyRedToGreenRemediation,
  type RunObservationBundle,
  type VerifyRedToGreenInput,
  type SiblingRegressionItem,
  type RedToGreenProofResult,
} from './red-green-proof.js';
