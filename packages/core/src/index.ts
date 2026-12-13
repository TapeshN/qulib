export { analyzeApp } from './analyze.js';
export {
  slugifyUrl,
  defaultBaselineRoot,
  saveBaseline,
  loadBaseline,
  listBaselines,
  deleteBaseline,
  compareBaselines,
} from './baseline/baseline.js';
export type {
  BaselineGap,
  BaselineSnapshot,
  BaselineDeltaItem,
  BaselineDelta,
  SuggestedSelectorPatch,
  SemanticDriftItem,
  SemanticDriftSummary,
} from './baseline/baseline.schema.js';
export { toAgentSummary } from './agent-summary.js';
export type {
  AgentSummary,
  AgentSummaryPolicy,
  AgentGate,
  CoverageStatus,
  AgentSummaryCostSummary,
} from './agent-summary.js';
export {
  detectAuth,
  validateStorageState,
  evaluateStorageStateValidity,
  preflightStorageStateFile,
  waitForReturnToOrigin,
} from './tools/auth/detect.js';
export {
  DEFAULT_AUTH_USERNAME_SELECTOR,
  DEFAULT_AUTH_PASSWORD_SELECTOR,
  DEFAULT_AUTH_SUBMIT_SELECTOR,
  MAX_LOGIN_POST_REQUESTS,
  urlCarriesCredentialInQuery,
  assertEffectiveFormActionsApproved,
  createAuthenticatedContext,
  bootstrapAuthenticatedStorageState,
} from './tools/auth/apply.js';
export type {
  BootstrapStorageStateOptions,
  BootstrapStorageStateResult,
} from './tools/auth/apply.js';
export type {
  StorageStateInvalidReason,
  StorageStateValidationResult,
} from './tools/auth/detect.js';
export { exploreAuth, sanitizeUntrustedAuthLabel, sanitizeFieldIdentifier } from './tools/auth/explore.js';
export { addUserProvider, removeUserProvider, listUserProviders } from './tools/auth/custom-providers.js';
export { scanRepo } from './tools/repo/scan.js';
export {
  computeBlastRadius,
  validateGitDiffRef,
  resolveGitChangedFiles,
} from './tools/repo/blast-radius.js';
export type {
  ComputeBlastRadiusOptions,
  ResolveGitChangedFilesOptions,
} from './tools/repo/blast-radius.js';
export { auditPageLayoutGeometry } from './tools/explorers/layout-geometry.js';
export { PlaywrightExplorer } from './tools/explorers/playwright.js';
export {
  explorePageStatefulUi,
  isSafeNonDestructiveLabel,
  DESTRUCTIVE_OR_MUTATING_VERB_RE,
} from './tools/explorers/stateful-interactions.js';
export type { StatefulExploreResult, StatefulCandidate } from './tools/explorers/stateful-interactions.js';
export {
  capturePageSemanticElements,
  attributeSemanticDrift,
} from './tools/scoring/semantic-drift.js';
export { discoverApiSurface, discoverApiSurfaceWithRepo } from './tools/repo/api-surface.js';
export type { ApiSurface, DiscoveredEndpoint, DiscoverApiSurfaceOptions } from './tools/repo/api-surface.js';
export { computeAutomationMaturity } from './tools/scoring/automation-maturity.js';
export { computeApiCoverage } from './tools/scoring/api-coverage.js';
export { detectPromptLeakage } from './tools/scoring/prompt-leakage.js';
export {
  scoreBugReport,
  scoreBugReportDeterministic,
  buildBugReportJudgePrompt,
  parseBugReportJudgeResponse,
  BUG_REPORT_JUDGE_MODEL,
  RUBRIC_MAX_PTS,
  SEVERITY_WEIGHT,
  hasQualityRepro,
  hasEvidence,
  delimitUntrusted,
} from './tools/scoring/bug-report-score.js';
export type { ScoreBugReportOptions } from './tools/scoring/bug-report-score.js';
export {
  scoreDecisions,
  scoreForkDeterministic,
  loadDecisionForks,
  validateForksPath,
  resolveAllowedForksRoot,
  buildDecisionJudgePrompt,
  parseDecisionJudgeResponse,
} from './tools/scoring/score-decisions.js';
export type { ScoreDecisionsOptions } from './tools/scoring/score-decisions.js';
export { validateSpecConformance } from './tools/scoring/spec-conformance.js';
export type { ValidateSpecConformanceOptions } from './tools/scoring/spec-conformance.js';
export type { ApiCoverageResult, ApiEndpointCoverage } from './tools/scoring/api-coverage.js';
export {
  scaffoldTests,
  buildDiscoveredRouteSmokeScenarios,
  MAX_SCAFFOLD_SCENARIOS,
  MAX_SCAFFOLD_GENERATED_CODE_BYTES,
} from './scaffold-tests.js';
export type { ScaffoldOptions, ScaffoldResult, ProjectConfig } from './scaffold-tests.js';
export {
  expandRecipes,
  buildAuthScenarios,
  buildA11yScenarios,
  buildNavScenarios,
  buildSeedScenarios,
  buildFormsScenarios,
  buildRbacScenarios,
  buildApiHealthScenarios,
} from './recipes/index.js';
export {
  importRecorderFlow,
  isRecorderFlow,
  pickResilientSelector,
  RECORDER_REDACTED_CREDENTIAL_PLACEHOLDER,
} from './tools/journeys/recorder-import.js';
export type { RecorderImportResult, ResilientSelector, SelectorRank } from './tools/journeys/recorder-import.js';
export {
  generateCypressSpecFromJourney,
  generateCypressSuite,
  generateCypressSuiteFromDir,
  annotateDescribeTitle,
  regressionAnnotationsFromTags,
  withRegressionDescribeTitle,
} from './tools/journeys/generate-cypress-suite.js';
export type {
  GeneratedCypressSpec,
  GenerateCypressSuiteResult,
} from './tools/journeys/generate-cypress-suite.js';
export {
  computeJourneyHealthScore,
  journeyIdFromSuiteTitle,
  scoreFromCounts,
} from './tools/scoring/journey-health-score.js';
export type {
  JourneyHealthScore,
  JourneyHealthPerJourney,
  CypressRunResults,
} from './schemas/journey-health.schema.js';
export {
  JourneyHealthScoreSchema,
  JourneyHealthPerJourneySchema,
  CypressRunResultsSchema,
} from './schemas/journey-health.schema.js';
export { NeutralScenarioSchema } from './schemas/gap-analysis.schema.js';
export type { NeutralScenario, TestStep } from './schemas/gap-analysis.schema.js';
export { createProvider, isNoEgressActive } from './llm/provider-registry.js';
export {
  OllamaProvider,
  DEFAULT_OLLAMA_BASE_URL,
  DEFAULT_OLLAMA_MODEL,
  isLoopbackUrl,
  assertLoopbackBaseUrl,
  normalizeOllamaBaseUrl,
  resolveHostOllamaBaseUrl,
  isHostConfiguredOllamaBaseUrl,
} from './llm/providers/ollama.js';
export type { OllamaProviderOptions } from './llm/providers/ollama.js';
export { resolveMaxOutputTokensPerLlmCall } from './schemas/config.schema.js';
export { resolveScanStateBaseDir, resolveReportDir } from './harness/state-manager.js';
export type { AnalyzeOptions, AnalyzeResult, AnalyzeStatus } from './analyze.js';
export type { AnalyzeProgressSink } from './harness/progress-log.js';
export type {
  TelemetrySink,
  TelemetryEvent,
  TelemetryEventKind,
} from './telemetry/telemetry.interface.js';
export { NoopTelemetrySink } from './telemetry/telemetry.interface.js';
export { redactUrlForTelemetry } from './telemetry/emit.js';
export type { LlmCallResult, LlmProvider } from './llm/provider.interface.js';
export type { CallLlmConfigSlice } from './llm/provider.js';
export type {
  HarnessConfig,
  AuthConfig,
  RouteInventory,
  GapAnalysis,
  RepoAnalysis,
  DetectedAuth,
  AuthExploration,
  AuthPath,
  AuthPathRequirements,
  CostIntelligence,
  LlmUsageRecord,
  RepeatedAiPattern,
  DeterministicMaturity,
  PublicSurface,
  AutomationMaturity,
  AutomationMaturityDimension,
  FrameworkDetectionResult,
  DetectedFrameworkPrimary,
  RecipeId,
  RecipeConfig,
  BugReportScoreResult,
  BugReportRubric,
  BugReportInput,
  BugReportTarget,
  ScoreBugReportInput,
  DecisionScoreResult,
  ScoredDecisionFork,
  DecisionFork,
  ScoreDecisionsInput,
  LayoutViolationKind,
  LayoutViewport,
  LayoutViolation,
  NoOpControl,
  SemanticElementNode,
  RouteSemanticSnapshot,
  RouteUiSignals,
  FormLoginAuthConfig,
  StorageStateAuthConfig,
  BlastRadiusApiItem,
  BlastRadiusResult,
} from './schemas/index.js';
export {
  RecipeIdSchema,
  BlastRadiusResultSchema,
  RouteUiSignalsSchema,
  FormLoginAuthSchema,
  StorageStateAuthSchema,
  AuthConfigSchema,
} from './schemas/index.js';
// P3 — Confidence Layer exports
export { computeReleaseConfidence } from './tools/scoring/confidence.js';
export {
  computeProvenanceScore,
  restrictCallerProvenancePolicy,
  gradeEvidenceItem,
  GRADE_WEIGHTS,
  WITNESS_TAXONOMY,
} from './tools/scoring/provenance.js';
// analyze-diff — structured diff between two analyze_app outputs
export { analyzeRunDiff, formatAnalyzeDiffMarkdown, loadGapAnalysisFile } from './cli/analyze-diff-run.js';
// per-page coverage heatmap
export { buildPageHeatmap, renderHeatmapSection, HEATMAP_DIMENSIONS, DIMENSION_LABELS } from './reporters/heatmap.js';
export type { PageHeatmap, HeatmapRow, HeatmapCell, HeatmapDimension } from './reporters/heatmap.js';
export type { AnalyzeDiffResult } from './cli/analyze-diff-run.js';
// P4 — Evidence adapters (CI results + PR metadata)
export { ciResultsToEvidence } from './adapters/ci-results-adapter.js';
export type { CiRunInput } from './adapters/ci-results-adapter.js';
export { prMetadataToEvidence } from './adapters/pr-metadata-adapter.js';
export type { PrMetadataInput, StatusCheck, ReviewDecision, MergeableState } from './adapters/pr-metadata-adapter.js';
export { buildConfidenceInputFromQulib } from './tools/scoring/confidence-from-qulib.js';
export { diffConfidence, deriveInbox, buildReplay, toAuditEntry } from './tools/scoring/confidence-views.js';
export type {
  EvidenceSourceKind,
  EvidenceItem,
  ConfidenceSubject,
  ConfidenceInput,
  ConfidencePolicy,
  ConfidenceVerdict,
  ConfidenceContribution,
  ReleaseConfidence,
  DeliveryTrafficPoint,
  InboxItem,
  InboxItemKind,
  ReplayStep,
  ReplayTrace,
  AuditEntry,
  ProvenanceScore,
  ProvenanceInput,
  ProvenanceGrade,
  ShipGate,
  ChangeType,
} from './schemas/index.js';
export {
  EvidenceSourceKindSchema,
  EvidenceItemSchema,
  ConfidenceSubjectSchema,
  ConfidenceInputSchema,
  ConfidencePolicySchema,
  ConfidenceVerdictSchema,
  ReleaseConfidenceSchema,
  ProvenanceScoreSchema,
  ProvenanceInputSchema,
  PROVENANCE_RUBRIC_VERSION,
} from './schemas/index.js';
export { isOperatorNoEgressEnforced } from './llm/provider-registry.js';
export {
  HttpUrlSchema,
  CredentialFreeHttpUrlSchema,
  assertHttpUrl,
  assertCredentialFreeCliUrl,
  sanitizeUrlPathname,
  sanitizeUrlForOutput,
  sanitizeHeadersForRetention,
  redactSecretsInText,
  assertOutboundPromptSecretFree,
  resolveApprovedAuthOrigins,
  assertApprovedAuthOrigin,
} from './security/url-safety.js';
export {
  runWithSecretTaint,
  registerTaintedSecret,
  shouldTaintStorageEntry,
  getActiveTaintedSecrets,
  scrubKnownSecretValues,
} from './security/secret-taint.js';
export type { TaintPriority } from './security/secret-taint.js';
export {
  defaultMcpCredentialsRoot,
  resolveMcpCredentialsHandle,
  MCP_CREDENTIALS_DIR_ENV,
} from './security/credentials-handle.js';
export type { ResolvedCredentialHandle } from './security/credentials-handle.js';
export { safeWriteFileWithinRoot } from './security/safe-write.js';
export type { SafeWriteOptions } from './security/safe-write.js';
export {
  defaultMcpStorageStateRoot,
  resolveAuthorizedStorageStatePath,
  loadAuthorizedStorageState,
  inspectAndFilterStorageState,
  filterAndSaveStorageState,
  storageStateMatchesApprovedTargets,
} from './security/storage-state-guard.js';
export type {
  ValidateStorageStateFileOptions,
  RawPlaywrightStorageState,
  StorageStateCookie,
  StorageStateOriginEntry,
} from './security/storage-state-guard.js';
export {
  assertAllowedBrowserTargetUrl,
  resolveAndValidateBrowserTarget,
  fulfillViaPinnedAddress,
  probePinnedHttpUrl,
  createPinnedProxyBudget,
  buildMcpBrowserNetworkPolicy,
  installContextSecurityFirewall,
  isPrivateOrReservedIp,
  isCloudMetadataIpOrHost,
  parseAllowedOriginsEnv,
  parseAllowedWebSocketOriginsEnv,
} from './security/network-policy.js';
export type {
  BrowserNetworkPolicy,
  DnsLookupFn,
  DnsLookupRecord,
  ValidatedBrowserTarget,
  FulfillPinnedOptions,
  PinnedProxyBudget,
} from './security/network-policy.js';
export {
  readBoundedRegularFile,
  parseAllowedFilesystemRootsEnv,
  parseAllowedReportRootsEnv,
  DEFAULT_MAX_ARTIFACT_FILE_BYTES,
} from './security/bounded-read.js';
export type { BoundedReadOptions } from './security/bounded-read.js';
export {
  isSafeScenarioNetworkTarget,
  sanitizeGeneratedScenario,
  sanitizeScenarioCredentials,
  markTrustedRecipeScenario,
  isTrustedRecipeScenario,
  assertGeneratedSourceSecretFree,
  SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER,
} from './security/scenario-sanitizer.js';
export {
  DEFAULT_CHROMIUM_SECURITY_ARGS,
  HEADLESS_WEBRTC_FAKE_MEDIA_ARGS,
  launchBrowser,
} from './tools/explorers/browser.js';
export type { LaunchBrowserOptions } from './tools/explorers/browser.js';
export type { SanitizeScenarioCredentialsResult } from './security/scenario-sanitizer.js';
export { loadConfigFile, DEFAULT_HARNESS_CONFIG } from './cli/config-loader.js';
export {
  issueEvidenceReceipt,
  attachEvidenceReceipt,
  verifyEvidenceReceipt,
} from './security/provenance-receipt.js';
export { RepoScanBudgetTracker, DEFAULT_REPO_SCAN_BUDGETS } from './tools/repo/bounded-fs.js';
export type { RepoScanBudgetOptions } from './tools/repo/bounded-fs.js';
export type { ComputeProvenanceOptions } from './tools/scoring/provenance.js';
// Product & FE/BE Engineering Standards Manifest (0.16)
export {
  VAULT_REF_PATTERN,
  PRODUCT_NAME_PATTERN,
  PRODUCT_NAME_MAX_LENGTH,
  VaultRefSchema,
  ManifestHttpUrlSchema,
  ProductSurfaceSchema,
  ReleaseCadenceSchema,
  WritingRegisterSchema,
  DomainScopeSchema,
  DEFAULT_DOMAIN_SCOPE,
  ProductInfoSchema,
  RolePrivilegeSchema,
  RoleAuthMechanismSchema,
  ProductRoleSchema,
  EnvironmentTierSchema,
  EnvironmentAccessSchema,
  EnvironmentAuthStrategySchema,
  EnvironmentPersonaSchema,
  ProductEnvironmentSchema,
  ProductInfraSchema,
  VcsProviderSchema,
  VcsScopeTagSchema,
  VcsAccessTierSchema,
  ProductVcsToolSchema,
  TrackerProviderSchema,
  TrackerPublishPolicySchema,
  ProductTrackerToolSchema,
  TelemetryProviderSchema,
  ProductTelemetryToolSchema,
  ProductCicdToolSchema,
  ProductToolsSchema,
  SpecFormatSchema,
  SpecLayerSchema,
  PriorityLevelSchema,
  SuiteSlicesSchema,
  ParameterizationPolicySchema,
  CanonicalStanzaSchema,
  DomainGlossaryEntrySchema,
  DEFAULT_PRIORITY_LEVELS,
  DEFAULT_TAG_BUDGET_PER_SCENARIO,
  DEFAULT_SUITE_SLICES,
  SpecStandardsSchema,
  FeRunnerSchema,
  FePatternSchema,
  FeSelectorPrioritySchema,
  TestIdCasingSchema,
  FeAsyncPolicySchema,
  FeStandardsSchema,
  BeClientPatternSchema,
  BeAuthInjectionSchema,
  BeFixtureStrategySchema,
  BeStandardsSchema,
  CommitConventionSchema,
  CodeAndPrStandardsSchema,
  SeverityMappingSchema,
  TicketStandardsSchema,
  ProductStandardsSchema,
  QulibProductManifestSchema,
  findSecretViolationInString,
  createDefaultProductManifest,
} from './schemas/product-manifest.schema.js';
export type {
  VaultRef,
  ProductSurface,
  ReleaseCadence,
  WritingRegister,
  DomainScope,
  RolePrivilege,
  RoleAuthMechanism,
  ProductRole,
  EnvironmentPersona,
  SpecLayer,
  PriorityLevel,
  SuiteSlices,
  ParameterizationPolicy,
  CanonicalStanza,
  DomainGlossaryEntry,
  QulibProductManifest,
  QulibProductManifestInput,
} from './schemas/product-manifest.schema.js';
export {
  inferProductManifestFromRepo,
  compileStandardsCapsule,
  DEFAULT_STANDARDS_CAPSULE_MAX_BYTES,
  MIN_STANDARDS_CAPSULE_MAX_BYTES,
  validateArtifactAgainstStandards,
  ARTIFACT_KINDS,
} from './tools/manifest/index.js';
export type {
  InferProductManifestOptions,
  CompileStandardsCapsuleOptions,
  StandardsCapsuleResult,
  ArtifactKind,
  StandardsArtifactInput,
  StandardsViolation,
  ArtifactConformanceResult,
} from './tools/manifest/index.js';
// E2E Suite Topology Architect, UI Archetypes, 4-Gate Benchmark & Tag Evolution (0.16)
export {
  ALL_SPEC_LAYERS,
  layerToDirectory,
  parseFeatureDocument,
  formatTraceabilityTag,
  calibrateFeatureHeaderTags,
  calibrateScenarioTags,
  serializeFeatureDocument,
  UI_ARCHETYPE_IDS,
  routeInventoryToUiSnapshots,
  detectUiArchetypesAndPitfalls,
  architectProductSuiteTopology,
  buildStarterStepsForLayer,
  inferTargetLayerFromText,
  routeAndNormalizeScenario,
  measureSuiteStepMetrics,
  consolidateFeatureSuite,
  suggestCompanionLayers,
  benchmarkAndRefineSuite,
  evolveSuiteFromTicketOrBug,
  compileCypressCapabilityProfile,
  discoverAuthenticatedSuite,
  compileExecutableSpecBundle,
} from './tools/suite-router/index.js';
export type {
  FeatureDocument,
  GherkinKeyword,
  ParsedGherkinStep,
  ParsedGherkinScenario,
  ParsedFeatureDocument,
  CalibrateTagsOptions,
  UiArchetypeId,
  CrawledUiSnapshot,
  ArchetypeRecommendedScenario,
  DetectedUiArchetype,
  UiArchetypeDetectionResult,
  ArchitectTopologyInput,
  PlannedFeatureFile,
  SuiteTopologyArchitecture,
  RawScenarioInput,
  RouteScenarioInput,
  RouteDecision,
  RouteScenarioResult,
  ConsolidateSuiteInput,
  SuiteStepMetrics,
  ConsolidateSuiteResult,
  CompanionLayerSuggestion,
  SuggestCompanionLayersInput,
  BenchmarkAndRefineSuiteInput,
  BenchmarkSnapshotMetrics,
  BenchmarkGatesResult,
  BenchmarkAndRefineSuiteResult,
  TicketDiffEvolutionEvent,
  VerifiedBugEvolutionEvent,
  SuiteEvolutionEvent,
  EvolveSuiteInput,
  PriorityPromotion,
  EvolveSuiteResult,
  CypressCapabilityProfile,
  CompileCypressCapabilityProfileOptions,
  DiscoverAuthenticatedSuiteInput,
  DiscoverAuthenticatedSuiteResult,
  ExecutableTargetRunner,
  CompiledExecutableFileKind,
  CompiledExecutableFile,
  CompiledBundleViolation,
  CompileExecutableSpecBundleInput,
  CompileExecutableSpecBundleResult,
} from './tools/suite-router/index.js';
// Deterministic Post-Run Judge, Blank-Viewport Render Oracle & Red->Green Ship Gate (0.16)
export {
  DEFAULT_MIN_LUMINANCE_VARIANCE,
  DEFAULT_MAX_BLANK_WHITE_RATIO,
  evaluateViewportRenderMetrics,
  inspectViewportRenderIntegrity,
  evaluatePostRunVerdict,
  verifyRedToGreenRemediation,
} from './tools/judge/index.js';
export type {
  ViewportCanvasRole,
  ViewportCanvasSample,
  ViewportImageSample,
  FailedMediaRequestSample,
  ViewportRenderMetrics,
  ViewportRenderOracleOptions,
  ViewportDefectCode,
  ViewportRenderDefect,
  ViewportRenderIntegrityResult,
  PostRunVerdict,
  PostRunShipGate,
  PostRunDiagnosticCode,
  PostRunHttpObservation,
  PostRunJudgeInput,
  PostRunJudgeResult,
  RunObservationBundle,
  VerifyRedToGreenInput,
  SiblingRegressionItem,
  RedToGreenProofResult,
} from './tools/judge/index.js';
// Self-Improving Mistake Ledger & 3-Layer Evolvable Turn Prompt Compiler (0.16)
export {
  CORRECTION_CATEGORIES,
  CorrectionCategorySchema,
  CorrectionSeveritySchema,
  CorrectionRecordSchema,
  AppendCorrectionInputSchema,
  defaultCorrectionLedgerPath,
  readCorrectionLedger,
  appendCorrectionRecord,
  TURN_TYPES,
  TurnTypeSchema,
  DEFAULT_MAX_CORRECTIONS_BYTES,
  MIN_MAX_CORRECTIONS_BYTES,
  compileEvolvableTurnPrompt,
} from './tools/learning/index.js';
export type {
  CorrectionCategory,
  CorrectionSeverity,
  CorrectionRecord,
  AppendCorrectionInput,
  CorrectionLedgerOptions,
  ReadCorrectionLedgerOptions,
  TurnType,
  CompileEvolvableTurnPromptInput,
  EvolvableTurnPromptResult,
} from './tools/learning/index.js';
