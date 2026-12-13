import {
  QulibProductManifestSchema,
  type PriorityLevel,
  type QulibProductManifest,
  type SpecLayer,
} from '../../schemas/product-manifest.schema.js';
import type { ApiSurface } from '../repo/api-surface.js';
import {
  applyDomainGlossary,
  calibrateFeatureHeaderTags,
  calibrateScenarioTags,
  computeJaccardSimilarity,
  extractSliceTag,
  hasRawSelectorOrUrl,
  layerToDirectory,
  matchCanonicalStanza,
  normalizeStepToTemplate,
  parseFeatureDocument,
  serializeFeatureDocument,
  slugifyIdentifier,
  stripInlineSelectors,
  tokenizeSemanticText,
  type FeatureDocument,
  type ParsedFeatureDocument,
  type ParsedGherkinScenario,
  type ParsedGherkinStep,
} from './gherkin-utils.js';

export interface RawScenarioInput {
  title?: string;
  description?: string;
  gherkin?: string;
  steps?: string[];
  layerHint?: SpecLayer;
  domainHint?: string;
  priorityHint?: PriorityLevel;
  sliceHint?: 'smoke' | 'sanity';
  traceabilityId?: string;
}

export interface RouteScenarioInput {
  rawInput: RawScenarioInput;
  existingFeatures: readonly FeatureDocument[];
  manifest: QulibProductManifest;
}

export type RouteDecision =
  | 'already_covered'
  | 'append_to_existing_feature'
  | 'update_existing_scenario'
  | 'create_new_feature';

export interface RouteScenarioResult {
  decision: RouteDecision;
  targetLayer: SpecLayer;
  targetFeaturePath: string;
  matchedScenarioId?: string;
  recommendedTags: string[];
  normalizedGherkin: string;
  reusedStanzas: string[];
  overlapScore: number;
  rationale: string;
}

export interface ConsolidateSuiteInput {
  features: readonly FeatureDocument[];
  manifest: QulibProductManifest;
}

export interface SuiteStepMetrics {
  featureCount: number;
  scenarioCount: number;
  totalSteps: number;
  uniqueStepTemplates: number;
  rawUniqueStepCount: number;
  overBudgetTagScenarios: number;
  smokeCount: number;
  rawSelectorCount: number;
  distinctAssertionCount: number;
}

export interface ConsolidateSuiteResult {
  consolidatedFeatures: FeatureDocument[];
  mergedDuplicates: Array<{ droppedScenarioId: string; keptScenarioId: string; overlapScore: number }>;
  collapsedStepVariants: number;
  trimmedTagsCount: number;
  preservedAssertionCount: number;
  allAssertionsPreserved: boolean;
  beforeMetrics: SuiteStepMetrics;
  afterMetrics: SuiteStepMetrics;
}

export interface CompanionLayerSuggestion {
  layer: SpecLayer;
  suggestedFeaturePath: string;
  title: string;
  rationale: string;
  starterGherkin: string;
}

export interface SuggestCompanionLayersInput {
  scenario: {
    title: string;
    layer?: SpecLayer;
    gherkin?: string;
    domain?: string;
  };
  apiSurface?: ApiSurface;
  manifest: QulibProductManifest;
}

export function inferTargetLayerFromText(
  rawInput: RawScenarioInput,
  manifest: QulibProductManifest
): SpecLayer {
  if (rawInput.layerHint) return rawInput.layerHint;
  const text = `${rawInput.title ?? ''} ${rawInput.description ?? ''} ${rawInput.gherkin ?? ''} ${(rawInput.steps ?? []).join(' ')}`.toLowerCase();

  if (/\b(?:webhook|hmac|signature|callback\s+payload|inbound\s+event)\b/.test(text)) {
    return 'webhooks';
  }
  if (/\b(?:etl|conversion\s+worker|pipeline|derivative\s+job|rasteriz|queue\s+worker|batch\s+ingest)\b/.test(text)) {
    return 'etl';
  }
  if (/\b(?:401|403|rbac|unauthorized|unauthenticated|cors|jwt\s+expir|middleware|rate\s*limit|csrf)\b/.test(text)) {
    return 'middleware';
  }
  if (/\b(?:postgres|rls|row-level|sql|migration|foreign\s+key|constraint|database\s+seed)\b/.test(text)) {
    return 'db';
  }
  if (/\b(?:cron|scheduled\s+job|background\s+job|retry\s+queue)\b/.test(text)) {
    return 'jobs';
  }
  if (/\b(?:ios|android|mobile\s+app|touch\s+gesture|offline\s+sync)\b/.test(text)) {
    return 'mobile';
  }
  if (/\b(?:status\s+[1-5]\d\d|endpoint|json\s+schema|rest\s+api|graphql|p95|api\s+client|content-type|pdf\s+bytes)\b/.test(text)) {
    return manifest.standards.spec.layers.includes('be') ? 'be' : 'api';
  }
  return 'fe';
}

function inferDomainSlug(rawInput: RawScenarioInput): string {
  if (rawInput.domainHint?.trim()) {
    return slugifyIdentifier(rawInput.domainHint, 'workspace');
  }
  const text = `${rawInput.title ?? ''} ${rawInput.description ?? ''} ${rawInput.gherkin ?? ''}`.toLowerCase();
  if (/\b(?:upload|convert|pdf|png|docx|document|viewport|canvas|thumbnail|stamp|annotat)/.test(text)) {
    return 'documents';
  }
  if (/\b(?:search|sort|filter|list|table)\b/.test(text)) {
    return 'search';
  }
  if (/\b(?:webrtc|pre-?join|lobby|microphone|camera|session|download\s+all|recording)\b/.test(text)) {
    return 'sessions';
  }
  if (/\b(?:auth|login|sign-?in|rbac|role|permission|session\s+cookie|token|oidc)\b/.test(text)) {
    return 'auth';
  }
  if (/\b(?:checkout|cart|order|billing|invoice|payment)\b/.test(text)) {
    return 'checkout';
  }
  if (/\b(?:webhook|callback|signature)\b/.test(text)) {
    return 'inbound';
  }
  return 'workspace';
}

function parseRawSteps(rawInput: RawScenarioInput): Array<{
  keyword: 'Given' | 'When' | 'Then' | 'And';
  effectiveKeyword: 'Given' | 'When' | 'Then';
  text: string;
  dataTable?: string[][];
}> {
  if (rawInput.gherkin?.trim()) {
    const parsed = parseFeatureDocument({
      path: 'candidate.feature',
      content: rawInput.gherkin.includes('Feature:')
        ? rawInput.gherkin
        : `Feature: Candidate\n${rawInput.gherkin}`,
    });
    const first = parsed.scenarios[0];
    if (first && first.steps.length > 0) {
      return first.steps.map((s) => ({
        keyword: s.keyword === 'But' ? 'And' : s.keyword,
        effectiveKeyword: s.effectiveKeyword,
        text: s.text,
        ...(s.dataTable ? { dataTable: s.dataTable } : {}),
      }));
    }
  }

  if (rawInput.steps && rawInput.steps.length > 0) {
    let currentPrimary: 'Given' | 'When' | 'Then' = 'Given';
    return rawInput.steps.map((line, idx) => {
      const m = /^(Given|When|Then|And|But)\s+(.+)$/i.exec(line.trim());
      if (m) {
        const kwRaw = m[1]!;
        const kw = (kwRaw[0]!.toUpperCase() + kwRaw.slice(1).toLowerCase()) as
          | 'Given'
          | 'When'
          | 'Then'
          | 'And'
          | 'But';
        if (kw === 'Given' || kw === 'When' || kw === 'Then') currentPrimary = kw;
        return {
          keyword: kw === 'But' ? 'And' : kw,
          effectiveKeyword: currentPrimary,
          text: m[2]!.trim(),
        };
      }
      const fallbackKw: 'Given' | 'When' | 'Then' =
        idx === 0 ? 'Given' : idx === rawInput.steps!.length - 1 ? 'Then' : 'When';
      currentPrimary = fallbackKw;
      return { keyword: fallbackKw, effectiveKeyword: fallbackKw, text: line.trim() };
    });
  }

  const desc = (rawInput.description ?? rawInput.title ?? 'user completes flow').trim();
  return [
    { keyword: 'Given', effectiveKeyword: 'Given', text: 'an authenticated user opens the target workspace' },
    { keyword: 'When', effectiveKeyword: 'When', text: desc },
    { keyword: 'Then', effectiveKeyword: 'Then', text: 'the expected state is confirmed without errors' },
  ];
}

function scenarioSemanticFingerprint(scenario: {
  title: string;
  steps: Array<{ effectiveKeyword: string; text: string }>;
}): { titleTokens: Set<string>; stepTemplates: Set<string>; stepTokens: Set<string> } {
  const titleTokens = tokenizeSemanticText(scenario.title);
  const stepTemplates = new Set(
    scenario.steps.map((s) => `${s.effectiveKeyword}:${normalizeStepToTemplate(s.text)}`)
  );
  const stepTokens = tokenizeSemanticText(scenario.steps.map((s) => s.text).join(' '));
  return { titleTokens, stepTemplates, stepTokens };
}

type ScenarioFingerprint = ReturnType<typeof scenarioSemanticFingerprint>;

/**
 * Security-significant literal values of a scenario's steps: quoted values (actors, roles,
 * inputs), numbers (HTTP status codes, amounts), HTTP methods and URL paths. Templates erase
 * these, so two scenarios that differ here are NOT duplicates — merging them could drop a
 * role/outcome check (e.g. an admin 200 vs a guest 403).
 */
function securityLiteralKey(steps: ReadonlyArray<{ text: string }>): string {
  const values: string[] = [];
  for (const step of steps) {
    const text = step.text;
    for (const m of text.matchAll(/"([^"]*)"|'([^']*)'/g)) values.push(`q:${(m[1] ?? m[2] ?? '').toLowerCase()}`);
    const unquoted = text.replace(/"[^"]*"|'[^']*'/g, ' ');
    for (const m of unquoted.matchAll(/\b\d+(?:\.\d+)?\b/g)) values.push(`n:${m[0]}`);
    for (const m of unquoted.matchAll(/\b(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g)) values.push(`m:${m[1]}`);
    for (const m of unquoted.matchAll(/(?:^|\s)(\/[\w\-./:{}[\]]*)/g)) values.push(`p:${(m[1] ?? '').toLowerCase()}`);
  }
  return values.sort().join('|');
}

/** Literal (case/whitespace-normalized) form of a Then assertion, for preservation checks. */
function literalAssertionSignature(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function computeScenarioOverlap(
  a: { title: string; steps: Array<{ effectiveKeyword: string; text: string }> },
  b: { title: string; steps: Array<{ effectiveKeyword: string; text: string }> }
): number {
  return computeFingerprintOverlap(scenarioSemanticFingerprint(a), scenarioSemanticFingerprint(b));
}

function computeFingerprintOverlap(fa: ScenarioFingerprint, fb: ScenarioFingerprint): number {
  const templateSim = computeJaccardSimilarity(fa.stepTemplates, fb.stepTemplates);
  const tokenSim = computeJaccardSimilarity(fa.stepTokens, fb.stepTokens);
  const titleSim = computeJaccardSimilarity(fa.titleTokens, fb.titleTokens);
  return Number((0.45 * templateSim + 0.35 * tokenSim + 0.20 * titleSim).toFixed(4));
}

function normalizeStepTextForManifest(
  effectiveKeyword: 'Given' | 'When' | 'Then',
  rawText: string,
  manifest: QulibProductManifest
): { text: string; reusedStanza?: string; dataTable?: string[][] } {
  let clean = stripInlineSelectors(rawText);
  clean = applyDomainGlossary(clean, manifest.standards.spec.domainGlossary);

  const stanzaHit = matchCanonicalStanza(
    effectiveKeyword,
    clean,
    manifest.standards.spec.canonicalStanzas
  );
  if (stanzaHit.matched) {
    return {
      text: stanzaHit.rewrittenText,
      reusedStanza: `${stanzaHit.matched.keyword} ${stanzaHit.matched.pattern}`,
      ...(stanzaHit.dataTable ? { dataTable: stanzaHit.dataTable } : {}),
    };
  }
  return { text: clean };
}

/**
 * Deterministically routes a raw QA requirement or scenario against an existing
 * feature suite to prevent duplication, normalize onto `canonicalStanzas` + DataTables
 * + `domainGlossary` with zero CSS selectors, and stay strictly within `tagBudgetPerScenario`.
 */
export function routeAndNormalizeScenario(input: RouteScenarioInput): RouteScenarioResult {
  const manifest = QulibProductManifestSchema.parse(input.manifest);
  const { rawInput } = input;
  const targetLayer = inferTargetLayerFromText(rawInput, manifest);
  const domain = inferDomainSlug(rawInput);

  // Extract raw title & tags if Gherkin supplied
  let rawTitle = rawInput.title?.trim() || rawInput.description?.trim() || 'Untitled scenario';
  let rawTags: string[] = [];
  if (rawInput.gherkin?.trim()) {
    const parsedCand = parseFeatureDocument({
      path: 'candidate.feature',
      content: rawInput.gherkin.includes('Feature:')
        ? rawInput.gherkin
        : `Feature: Candidate\n${rawInput.gherkin}`,
    });
    if (parsedCand.scenarios[0]) {
      rawTitle = rawInput.title?.trim() || parsedCand.scenarios[0].title;
      rawTags = parsedCand.scenarios[0].tags;
    }
  }
  rawTitle = applyDomainGlossary(stripInlineSelectors(rawTitle), manifest.standards.spec.domainGlossary);

  // Rewrite steps onto canonical stanzas + glossary + selector-free text
  const rawSteps = parseRawSteps(rawInput);
  const reusedStanzas: string[] = [];
  const normalizedSteps: Array<{
    keyword: 'Given' | 'When' | 'Then' | 'And';
    effectiveKeyword: 'Given' | 'When' | 'Then';
    text: string;
    dataTable?: string[][];
  }> = [];

  for (const step of rawSteps) {
    const norm = normalizeStepTextForManifest(step.effectiveKeyword, step.text, manifest);
    if (norm.reusedStanza && !reusedStanzas.includes(norm.reusedStanza)) {
      reusedStanzas.push(norm.reusedStanza);
    }
    normalizedSteps.push({
      keyword: step.keyword,
      effectiveKeyword: step.effectiveKeyword,
      text: norm.text,
      dataTable: step.dataTable ?? norm.dataTable,
    });
  }

  // Calibrate lean tags strictly within tagBudgetPerScenario
  const recommendedTags = calibrateScenarioTags({
    rawTags,
    layer: targetLayer,
    manifest,
    priorityOverride: rawInput.priorityHint,
    sliceOverride: rawInput.sliceHint,
    traceabilityFallback: rawInput.traceabilityId,
    domainSlug: domain,
  });

  // Render normalized Gherkin scenario block
  const gherkinLines: string[] = [
    `  ${recommendedTags.join(' ')}`,
    `  Scenario: ${rawTitle}`,
  ];
  for (const s of normalizedSteps) {
    gherkinLines.push(`    ${s.keyword} ${s.text}`);
    if (s.dataTable && s.dataTable.length > 0) {
      for (const row of s.dataTable) {
        gherkinLines.push(`      | ${row.join(' | ')} |`);
      }
    }
  }
  const normalizedGherkin = gherkinLines.join('\n');

  // Compare against existing feature suite for overlap & anti-duplication routing
  const parsedExisting = input.existingFeatures.map(parseFeatureDocument);
  let bestMatch: { scenario: ParsedGherkinScenario; overlap: number } | null = null;
  for (const feat of parsedExisting) {
    const sameLayerFamily =
      feat.layer === targetLayer ||
      ((feat.layer === 'be' || feat.layer === 'api') &&
        (targetLayer === 'be' || targetLayer === 'api'));
    for (const scen of feat.scenarios) {
      const baseOverlap = computeScenarioOverlap(
        { title: rawTitle, steps: normalizedSteps },
        { title: scen.title, steps: scen.steps }
      );
      const effectiveOverlap = sameLayerFamily ? baseOverlap : Number((baseOverlap * 0.6).toFixed(4));
      if (!bestMatch || effectiveOverlap > bestMatch.overlap) {
        bestMatch = { scenario: scen, overlap: effectiveOverlap };
      }
    }
  }

  const overlapScore = bestMatch?.overlap ?? 0;
  if (bestMatch && overlapScore >= 0.85) {
    return {
      decision: 'already_covered',
      targetLayer,
      targetFeaturePath: bestMatch.scenario.featurePath,
      matchedScenarioId: bestMatch.scenario.id,
      recommendedTags,
      normalizedGherkin,
      reusedStanzas,
      overlapScore,
      rationale: `Scenario overlaps ${(overlapScore * 100).toFixed(0)}% with existing scenario "${bestMatch.scenario.title}" (${bestMatch.scenario.id}) in ${bestMatch.scenario.featurePath}.`,
    };
  }

  if (bestMatch && overlapScore >= 0.55) {
    return {
      decision: 'update_existing_scenario',
      targetLayer,
      targetFeaturePath: bestMatch.scenario.featurePath,
      matchedScenarioId: bestMatch.scenario.id,
      recommendedTags,
      normalizedGherkin,
      reusedStanzas,
      overlapScore,
      rationale: `Partial overlap (${(overlapScore * 100).toFixed(0)}%) with "${bestMatch.scenario.title}" (${bestMatch.scenario.id}); update/parameterize the existing scenario rather than duplicating it.`,
    };
  }

  // Check if an existing feature file matches the target layer + domain
  const sameLayerDomainFeature = parsedExisting.find((feat) => {
    const sameLayer =
      feat.layer === targetLayer ||
      ((feat.layer === 'be' || feat.layer === 'api') &&
        (targetLayer === 'be' || targetLayer === 'api'));
    if (!sameLayer) return false;
    const pLower = feat.path.toLowerCase();
    return pLower.includes(`/${domain}/`) || pLower.includes(domain);
  });

  if (sameLayerDomainFeature) {
    return {
      decision: 'append_to_existing_feature',
      targetLayer,
      targetFeaturePath: sameLayerDomainFeature.path,
      recommendedTags,
      normalizedGherkin,
      reusedStanzas,
      overlapScore,
      rationale: `Low overlap (${(overlapScore * 100).toFixed(0)}%), appending into existing ${targetLayer.toUpperCase()} domain feature ${sameLayerDomainFeature.path}.`,
    };
  }

  const dir = `${layerToDirectory(targetLayer)}/${domain}`;
  const slug = slugifyIdentifier(rawTitle, domain);
  const newPath = `${dir}/${slug}.feature`;

  return {
    decision: 'create_new_feature',
    targetLayer,
    targetFeaturePath: newPath,
    recommendedTags,
    normalizedGherkin,
    reusedStanzas,
    overlapScore,
    rationale: `No matching ${targetLayer.toUpperCase()} feature file for domain "${domain}"; create ${newPath}.`,
  };
}

export function measureSuiteStepMetrics(
  parsedFeatures: readonly ParsedFeatureDocument[],
  tagBudget: number
): SuiteStepMetrics {
  let scenarioCount = 0;
  let totalSteps = 0;
  let overBudgetTagScenarios = 0;
  let smokeCount = 0;
  let rawSelectorCount = 0;
  const uniqueStepTemplates = new Set<string>();
  const rawUniqueSteps = new Set<string>();
  const distinctAssertions = new Set<string>();

  for (const feat of parsedFeatures) {
    for (const scen of feat.scenarios) {
      scenarioCount += 1;
      if (scen.tags.length > tagBudget) overBudgetTagScenarios += 1;
      if (extractSliceTag(scen.tags) === 'smoke') smokeCount += 1;

      for (const step of scen.steps) {
        totalSteps += 1;
        uniqueStepTemplates.add(`${step.effectiveKeyword}:${step.template}`);
        rawUniqueSteps.add(`${step.effectiveKeyword}:${step.text.trim().toLowerCase()}`);
        if (hasRawSelectorOrUrl(step.text)) {
          rawSelectorCount += 1;
        }
        if (step.effectiveKeyword === 'Then') {
          distinctAssertions.add(step.template);
        }
      }
    }
  }

  return {
    featureCount: parsedFeatures.length,
    scenarioCount,
    totalSteps,
    uniqueStepTemplates: uniqueStepTemplates.size,
    rawUniqueStepCount: rawUniqueSteps.size,
    overBudgetTagScenarios,
    smokeCount,
    rawSelectorCount,
    distinctAssertionCount: distinctAssertions.size,
  };
}

/**
 * Aggregate work budgets for `consolidateFeatureSuite`. The scenario / step ceilings are checked
 * after parsing and before any comparison; `maxCanonicalSteps` bounds the Given/When canonical
 * pool each step is compared against.
 */
export const CONSOLIDATE_SUITE_LIMITS = Object.freeze({
  maxScenarios: 2_000,
  maxSteps: 20_000,
  maxCanonicalSteps: 1_000,
});

/**
 * Deterministically consolidates an entire `.feature` suite:
 * - Rewrites steps onto `canonicalStanzas` + `domainGlossary` + selector-free phrasing
 * - Collapses semantically equivalent drifted step variants (`Given`/`When`) onto a single
 *   parameterized template while preserving 100% of distinct `Then` assertions
 * - Merges exact/near-duplicate scenarios (`overlap >= 0.85`)
 * - Calibrates scenario tags to `<= tagBudgetPerScenario` (layer tag once at `Feature:`)
 * - Caps `@smoke` scenarios to `suiteSlices.smokeMaxScenarios`
 */
export function consolidateFeatureSuite(input: ConsolidateSuiteInput): ConsolidateSuiteResult {
  const manifest = QulibProductManifestSchema.parse(input.manifest);
  const tagBudget = manifest.standards.spec.tagBudgetPerScenario ?? 4;
  const smokeMax = manifest.standards.spec.suiteSlices.smokeMaxScenarios ?? 25;

  const beforeParsed = input.features.map(parseFeatureDocument);
  const beforeMetrics = measureSuiteStepMetrics(beforeParsed, tagBudget);
  // Consolidation runs synchronously (on the MCP event loop): refuse oversized aggregate work
  // before any pairwise comparison, whatever the per-document byte limits allowed through.
  if (
    beforeMetrics.scenarioCount > CONSOLIDATE_SUITE_LIMITS.maxScenarios ||
    beforeMetrics.totalSteps > CONSOLIDATE_SUITE_LIMITS.maxSteps
  ) {
    throw new Error(
      `Suite consolidation budget exceeded (${beforeMetrics.scenarioCount} scenarios / ${beforeMetrics.totalSteps} steps; ` +
        `max ${CONSOLIDATE_SUITE_LIMITS.maxScenarios} scenarios / ${CONSOLIDATE_SUITE_LIMITS.maxSteps} steps). Split the suite into smaller batches.`
    );
  }
  // Fingerprints of kept scenarios, recomputed only when a merge appends steps to one.
  const keptFingerprints = new WeakMap<ParsedGherkinScenario, ScenarioFingerprint>();
  const fingerprintOfKept = (kept: ParsedGherkinScenario): ScenarioFingerprint => {
    let fp = keptFingerprints.get(kept);
    if (!fp) {
      fp = scenarioSemanticFingerprint(kept);
      keptFingerprints.set(kept, fp);
    }
    return fp;
  };
  // Same cache discipline for the security-literal key: computed once per kept scenario, dropped when its steps change.
  const keptLiteralKeys = new WeakMap<ParsedGherkinScenario, string>();
  const literalKeyOfKept = (kept: ParsedGherkinScenario): string => {
    let key = keptLiteralKeys.get(kept);
    if (key === undefined) {
      key = securityLiteralKey(kept.steps);
      keptLiteralKeys.set(kept, key);
    }
    return key;
  };

  let trimmedTagsCount = 0;
  let collapsedStepVariants = 0;
  const mergedDuplicates: ConsolidateSuiteResult['mergedDuplicates'] = [];

  // Track canonicalized wording for semantically equivalent Given/When steps across the suite
  const canonicalPool: Array<{
    effectiveKeyword: 'Given' | 'When';
    tokens: Set<string>;
    canonicalText: string;
    template: string;
  }> = [];

  // Collect all distinct Then assertion templates before consolidation so none are dropped
  const preservedAssertionSet = new Set<string>();
  // Literal Then assertions of every input scenario (post-canonicalization), checked against
  // the emitted suite so a merge can never silently drop an assertion.
  const inputAssertionSignatures = new Set<string>();
  const keptScenariosGlobal: ParsedGherkinScenario[] = [];
  const consolidatedParsed: ParsedFeatureDocument[] = [];

  for (const feat of beforeParsed) {
    const newScenarios: ParsedGherkinScenario[] = [];

    for (const scen of feat.scenarios) {
      const normalizedTitle = applyDomainGlossary(
        stripInlineSelectors(scen.title),
        manifest.standards.spec.domainGlossary
      );

      const newSteps: ParsedGherkinStep[] = [];
      for (const step of scen.steps) {
        const beforeTpl = step.template;
        const norm = normalizeStepTextForManifest(step.effectiveKeyword, step.text, manifest);
        let finalText = norm.text;
        let finalTable = step.dataTable ?? norm.dataTable;

        // Cross-scenario Given/When variant collapsing when semantically equivalent (>= 0.70 Jaccard)
        if (
          (step.effectiveKeyword === 'Given' || step.effectiveKeyword === 'When') &&
          !norm.reusedStanza
        ) {
          const stepTokens = tokenizeSemanticText(finalText);
          // The pool is bounded (CONSOLIDATE_SUITE_LIMITS.maxCanonicalSteps): once full, a step
          // with no equivalent among the earlier canonical steps keeps its own wording.
          const match = canonicalPool.find(
            (entry) =>
              entry.effectiveKeyword === step.effectiveKeyword &&
              computeJaccardSimilarity(entry.tokens, stepTokens) >= 0.70
          );
          if (match) {
            const quotedArgs = [...finalText.matchAll(/"([^"]+)"|'([^']+)'/g)].map(
              (m) => m[1] ?? m[2] ?? ''
            );
            let argIdx = 0;
            finalText = match.canonicalText.replace(/"[^"]*"/g, () => {
              const replacement = quotedArgs[argIdx] ?? '<param>';
              argIdx += 1;
              return `"${replacement}"`;
            });
          } else if (canonicalPool.length < CONSOLIDATE_SUITE_LIMITS.maxCanonicalSteps) {
            canonicalPool.push({
              effectiveKeyword: step.effectiveKeyword,
              tokens: stepTokens,
              canonicalText: finalText,
              template: normalizeStepToTemplate(finalText),
            });
          }
        }

        const afterTpl = normalizeStepToTemplate(finalText);
        if (afterTpl !== beforeTpl) {
          collapsedStepVariants += 1;
        }
        if (step.effectiveKeyword === 'Then') {
          preservedAssertionSet.add(afterTpl);
        }

        newSteps.push({
          keyword: step.keyword,
          effectiveKeyword: step.effectiveKeyword,
          text: finalText,
          template: afterTpl,
          ...(finalTable ? { dataTable: finalTable } : {}),
          line: step.line,
        });
      }

      for (const s of newSteps) {
        if (s.effectiveKeyword === 'Then') inputAssertionSignatures.add(literalAssertionSignature(s.text));
      }

      // Check near-duplicate scenario merge against already-kept scenarios in same layer.
      // Never merge across differing security-significant literals (actor, status, method, path).
      const newLiteralKey = securityLiteralKey(newSteps);
      const candidateFingerprint = scenarioSemanticFingerprint({ title: normalizedTitle, steps: newSteps });
      const duplicateOf = keptScenariosGlobal.find(
        (kept) =>
          kept.layer === scen.layer &&
          literalKeyOfKept(kept) === newLiteralKey &&
          computeFingerprintOverlap(candidateFingerprint, fingerprintOfKept(kept)) >= 0.85
      );

      if (duplicateOf) {
        // Preserve any unique Then assertions from the duplicate onto the kept scenario before dropping
        const keptThenLiterals = new Set(
          duplicateOf.steps
            .filter((s) => s.effectiveKeyword === 'Then')
            .map((s) => literalAssertionSignature(s.text))
        );
        for (const s of newSteps) {
          const sig = literalAssertionSignature(s.text);
          if (s.effectiveKeyword === 'Then' && !keptThenLiterals.has(sig)) {
            duplicateOf.steps.push({ ...s, keyword: 'And' });
            keptThenLiterals.add(sig);
            keptFingerprints.delete(duplicateOf);
            keptLiteralKeys.delete(duplicateOf);
          }
        }
        const overlapScore = computeScenarioOverlap(
          { title: normalizedTitle, steps: newSteps },
          { title: duplicateOf.title, steps: duplicateOf.steps }
        );
        mergedDuplicates.push({
          droppedScenarioId: scen.id,
          keptScenarioId: duplicateOf.id,
          overlapScore,
        });
        continue;
      }

      const calibratedTags = calibrateScenarioTags({
        rawTags: scen.tags,
        layer: feat.layer,
        manifest,
        domainSlug: slugifyIdentifier(feat.featureTitle, 'core'),
      });
      if (scen.tags.length > calibratedTags.length) {
        trimmedTagsCount += scen.tags.length - calibratedTags.length;
      }

      const refinedScen: ParsedGherkinScenario = {
        ...scen,
        title: normalizedTitle,
        tags: calibratedTags,
        steps: newSteps,
      };
      newScenarios.push(refinedScen);
      keptScenariosGlobal.push(refinedScen);
    }

    if (newScenarios.length > 0) {
      const leanFeatureTags = calibrateFeatureHeaderTags(feat.featureTags, feat.layer);
      if (feat.featureTags.length > leanFeatureTags.length) {
        trimmedTagsCount += feat.featureTags.length - leanFeatureTags.length;
      }
      consolidatedParsed.push({
        ...feat,
        featureTags: leanFeatureTags,
        scenarios: newScenarios,
      });
    }
  }

  // Enforce smokeMaxScenarios cap (prioritize @p0, then @p1, then @p2, then @p3)
  const smokeScenarios = keptScenariosGlobal.filter((s) => extractSliceTag(s.tags) === 'smoke');
  if (smokeScenarios.length > smokeMax) {
    const priorityRank = (s: ParsedGherkinScenario): number => {
      if (s.tags.some((t) => t.toLowerCase() === '@p0')) return 0;
      if (s.tags.some((t) => t.toLowerCase() === '@p1')) return 1;
      if (s.tags.some((t) => t.toLowerCase() === '@p2')) return 2;
      return 3;
    };
    const sorted = [...smokeScenarios].sort((a, b) => priorityRank(a) - priorityRank(b));
    const toDemote = new Set(sorted.slice(smokeMax));
    for (const scen of toDemote) {
      scen.tags = scen.tags.filter((t) => t.toLowerCase() !== '@smoke');
      trimmedTagsCount += 1;
    }
  }

  const afterMetrics = measureSuiteStepMetrics(consolidatedParsed, tagBudget);
  const consolidatedFeatures: FeatureDocument[] = consolidatedParsed.map((feat) => ({
    path: feat.path,
    content: serializeFeatureDocument(feat),
  }));

  const emittedAssertionSignatures = new Set(
    consolidatedParsed.flatMap((feat) =>
      feat.scenarios.flatMap((scen) =>
        scen.steps.filter((st) => st.effectiveKeyword === 'Then').map((st) => literalAssertionSignature(st.text))
      )
    )
  );
  const everyInputAssertionEmitted = [...inputAssertionSignatures].every((sig) =>
    emittedAssertionSignatures.has(sig)
  );

  return {
    consolidatedFeatures,
    mergedDuplicates,
    collapsedStepVariants,
    trimmedTagsCount,
    preservedAssertionCount: preservedAssertionSet.size,
    allAssertionsPreserved:
      everyInputAssertionEmitted &&
      (preservedAssertionSet.size >= beforeMetrics.distinctAssertionCount || beforeMetrics.distinctAssertionCount === 0),
    beforeMetrics,
    afterMetrics,
  };
}

/**
 * Given a single scenario (e.g. an FE file upload, checkout, or auth journey),
 * deterministically suggests missing companion specs across `BE/`, `MIDDLEWARE/`,
 * `ETL/`, `WEBHOOKS/`, and `DB/` layers.
 */
export function suggestCompanionLayers(
  input: SuggestCompanionLayersInput
): CompanionLayerSuggestion[] {
  const manifest = QulibProductManifestSchema.parse(input.manifest);
  const text = `${input.scenario.title} ${input.scenario.gherkin ?? ''}`.toLowerCase();
  const domain = slugifyIdentifier(input.scenario.domain ?? inferDomainSlug({ title: input.scenario.title, gherkin: input.scenario.gherkin }), 'core');
  const sourceLayer = input.scenario.layer ?? inferTargetLayerFromText({ title: input.scenario.title, gherkin: input.scenario.gherkin }, manifest);
  const suggestions: CompanionLayerSuggestion[] = [];

  const matchedEndpoints = (input.apiSurface?.endpoints ?? [])
    .filter((ep) => ep.path.toLowerCase().includes(domain))
    .slice(0, 3);

  // FE -> BE API contract companion
  if (sourceLayer === 'fe') {
    const endpointNote =
      matchedEndpoints.length > 0
        ? matchedEndpoints.map((e) => `${e.method} ${e.path}`).join(', ')
        : `/${domain}`;
    suggestions.push({
      layer: 'be',
      suggestedFeaturePath: `BE/${domain}/${domain}-api-contract.feature`,
      title: `API contract and schema validation for ${input.scenario.title}`,
      rationale: `Pair FE journey with direct BE contract & p95 (${manifest.standards.be.defaultP95BudgetMs}ms) verification on ${endpointNote}.`,
      starterGherkin: [
        '@be',
        `Feature: ${domain} API contract`,
        '',
        `  @p1 @ac-${domain.toUpperCase()}-BE-001`,
        `  Scenario: ${input.scenario.title} satisfies API schema and latency contract`,
        '    Given an authenticated API client with valid workspace credentials',
        `    When the client invokes the ${domain} endpoint for this workflow`,
        `    Then the API responds within ${manifest.standards.be.defaultP95BudgetMs}ms with schema-valid payload`,
      ].join('\n'),
    });
  }

  // Upload / conversion / import -> ETL companion
  if (/(?:upload|convert|pdf|png|jpg|docx|import|export|derivative|ingest|pipeline)/.test(text) && sourceLayer !== 'etl') {
    suggestions.push({
      layer: 'etl',
      suggestedFeaturePath: `ETL/${domain}/${domain}-conversion-worker.feature`,
      title: `Async conversion/ETL worker integrity for ${input.scenario.title}`,
      rationale:
        'Multi-format uploads and conversions must verify async worker output byte/page integrity so blank derivatives never slip past green UI toasts.',
      starterGherkin: [
        '@etl',
        `Feature: ${domain} conversion pipeline`,
        '',
        `  @p0 @smoke @ac-${domain.toUpperCase()}-ETL-001`,
        `  Scenario: Async worker converts uploaded ${domain} fixtures without blank output`,
        '    Given a queued conversion payload for each supported file format',
        '    When the conversion worker completes processing',
        '    Then the resulting derivative has valid magic bytes and non-blank rendered pages',
      ].join('\n'),
    });
  }

  // Auth / protected mutation -> MIDDLEWARE companion
  if (
    sourceLayer !== 'middleware' &&
    (/(?:auth|upload|delete|save|admin|member|workspace|submit|update|mutate|download)/.test(text) ||
      Boolean(manifest.infra.authProvider))
  ) {
    suggestions.push({
      layer: 'middleware',
      suggestedFeaturePath: `MIDDLEWARE/auth/${domain}-rbac-guard.feature`,
      title: `Auth and RBAC boundary guard for ${input.scenario.title}`,
      rationale:
        'Ensure unauthenticated callers and unauthorized roles receive 401/403 before reaching business logic.',
      starterGherkin: [
        '@middleware',
        `Feature: ${domain} authorization boundary`,
        '',
        `  @p0 @ac-${domain.toUpperCase()}-MW-001`,
        `  Scenario: Unauthenticated caller is denied access to ${domain} workflow`,
        '    Given an unauthenticated client without valid session credentials',
        `    When the client attempts the protected ${domain} operation`,
        '    Then the middleware rejects the request with status 401 or 403',
      ].join('\n'),
    });
  }

  // Webhook signals -> WEBHOOKS companion
  if (/(?:webhook|stripe|payment|callback|event\s+delivery|notification)/.test(text) && sourceLayer !== 'webhooks') {
    suggestions.push({
      layer: 'webhooks',
      suggestedFeaturePath: `WEBHOOKS/${domain}/${domain}-webhook-idempotency.feature`,
      title: `Webhook signature and idempotency verification for ${domain}`,
      rationale: 'Verify invalid signatures fail closed and replayed events do not duplicate records.',
      starterGherkin: [
        '@webhooks',
        `Feature: ${domain} webhook reliability`,
        '',
        `  @p1 @ac-${domain.toUpperCase()}-WH-001`,
        `  Scenario: Duplicate or unsigned ${domain} webhook deliveries are handled safely`,
        '    Given an inbound webhook payload with an invalid signature',
        '    When the webhook endpoint receives the delivery',
        '    Then the request is rejected and duplicate valid deliveries remain idempotent',
      ].join('\n'),
    });
  }

  return suggestions;
}
