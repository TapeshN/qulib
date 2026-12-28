import type { RepoAnalysis } from '../../schemas/repo-analysis.schema.js';
import {
  QulibProductManifestSchema,
  type QulibProductManifest,
  type SpecLayer,
} from '../../schemas/product-manifest.schema.js';
import type { ApiSurface } from '../repo/api-surface.js';
import {
  computeJaccardSimilarity,
  extractSliceTag,
  layerToDirectory,
  parseFeatureDocument,
  tokenizeSemanticText,
  type FeatureDocument,
  type ParsedFeatureDocument,
} from './gherkin-utils.js';
import {
  consolidateFeatureSuite,
  routeAndNormalizeScenario,
  type SuiteStepMetrics,
} from './router.js';
import { architectProductSuiteTopology, extractDistinctNonAnonymousRoles } from './topology.js';
import {
  detectUiArchetypesAndPitfalls,
  type CrawledUiSnapshot,
  type DetectedUiArchetype,
} from './ui-archetypes.js';
import type { RouteInventory } from '../../schemas/route-inventory.schema.js';

export interface BenchmarkAndRefineSuiteInput {
  existingFeatures: readonly FeatureDocument[];
  manifest: QulibProductManifest;
  repoScan?: RepoAnalysis;
  apiSurface?: ApiSurface;
  crawledArchetypes?: readonly DetectedUiArchetype[];
  crawledSnapshots?: RouteInventory | readonly CrawledUiSnapshot[];
}

export interface BenchmarkSnapshotMetrics extends SuiteStepMetrics {
  coveredLayers: SpecLayer[];
  expectedLayers: SpecLayer[];
  coveredArchetypes: string[];
  expectedArchetypes: string[];
  avgTagsPerScenario: number;
  maxTagsPerScenario: number;
  suiteMaturityScore: number;
}

export interface BenchmarkGatesResult {
  gate1StanzaConsolidation: {
    passed: boolean;
    beforeUniqueStepTemplates: number;
    afterUniqueStepTemplates: number;
    beforeRawUniqueSteps: number;
    afterRawUniqueSteps: number;
    assertionsPreserved: boolean;
    detail: string;
  };
  gate2LeanTagsAndSlices: {
    passed: boolean;
    beforeOverBudgetScenarios: number;
    afterOverBudgetScenarios: number;
    afterMaxTagsPerScenario: number;
    tagBudget: number;
    afterSmokeCount: number;
    smokeMaxScenarios: number;
    detail: string;
  };
  gate3UnbuiltGapExpansion: {
    passed: boolean;
    uncoveredGapsDetected: number;
    generatedFeaturesCount: number;
    generatedScenariosCount: number;
    addedLayers: SpecLayer[];
    detail: string;
  };
  gate4MonotonicQualityDelta: {
    passed: boolean;
    beforeScore: number;
    afterScore: number;
    delta: number;
    detail: string;
  };
}

export interface BenchmarkAndRefineSuiteResult {
  passedAllGates: boolean;
  gates: BenchmarkGatesResult;
  before: BenchmarkSnapshotMetrics;
  after: BenchmarkSnapshotMetrics;
  refinedFeatures: FeatureDocument[];
  generatedFeatures: FeatureDocument[];
  summaryMarkdown: string;
}

function detectCoveredArchetypes(
  parsedFeatures: readonly ParsedFeatureDocument[],
  expectedArchetypes: readonly DetectedUiArchetype[]
): string[] {
  const combined = parsedFeatures
    .map((f) => `${f.path} ${f.featureTitle} ${f.scenarios.map((s) => `${s.title} ${s.steps.map((st) => st.text).join(' ')}`).join(' ')}`)
    .join('\n')
    .toLowerCase();

  const covered: string[] = [];
  for (const arch of expectedArchetypes) {
    let matched = false;
    switch (arch.archetype) {
      case 'file_upload_and_conversion_etl':
        matched =
          /upload/.test(combined) &&
          /(?:non-blank|converted|derivative|conversion\s+worker|pdf\s+bytes)/.test(combined);
        break;
      case 'document_viewport_renderer':
        matched = /(?:viewport|canvas|thumbnail)/.test(combined) && /non-blank|pixel\s+variance/.test(combined);
        break;
      case 'canvas_annotation_and_stamping':
        matched = /(?:annotat|stamp|freehand)/.test(combined) && /(?:base\s+document|overlay|derivative)/.test(combined);
        break;
      case 'search_sort_filter_list':
        matched = /search/.test(combined) && /sort/.test(combined) && /filter|empty-state/.test(combined);
        break;
      case 'webrtc_prejoin_and_post_session_portal':
        matched = /(?:pre-?join|lobby|simulated\s+media)/.test(combined) && /download\s+all/.test(combined);
        break;
    }
    if (matched) covered.push(arch.archetype);
  }
  return covered;
}

function computeSuiteMaturityScore(metrics: {
  scenarioCount: number;
  totalSteps: number;
  uniqueStepTemplates: number;
  overBudgetTagScenarios: number;
  smokeCount: number;
  smokeMaxScenarios: number;
  rawSelectorCount: number;
  coveredLayers: readonly SpecLayer[];
  expectedLayers: readonly SpecLayer[];
  coveredArchetypes: readonly string[];
  expectedArchetypes: readonly string[];
}): number {
  if (metrics.scenarioCount === 0) return 0;

  // 1. Selector hygiene (20 pts): penalize raw CSS/XPath/URLs in specs
  const selectorScore = Math.max(0, 20 - metrics.rawSelectorCount * 6);

  // 2. Lean tag & slice discipline (20 pts)
  const overBudgetRatio = metrics.overBudgetTagScenarios / Math.max(1, metrics.scenarioCount);
  const smokePenalty = metrics.smokeCount > metrics.smokeMaxScenarios ? 6 : 0;
  const tagScore = Math.max(0, Math.round(20 * (1 - overBudgetRatio)) - smokePenalty);

  // 3. Stanza reuse / consolidation efficiency (20 pts)
  const reuseRatio =
    metrics.totalSteps > 0
      ? Math.max(0, 1 - metrics.uniqueStepTemplates / Math.max(1, metrics.totalSteps))
      : 0;
  const stanzaScore = Math.min(20, Math.round(8 + reuseRatio * 24));

  // 4. Multi-layer topology coverage (25 pts)
  const expectedLayerSet = new Set(metrics.expectedLayers);
  const coveredExpectedCount = metrics.coveredLayers.filter((l) =>
    expectedLayerSet.has(l) || (l === 'api' && expectedLayerSet.has('be'))
  ).length;
  const layerScore =
    expectedLayerSet.size > 0
      ? Math.min(25, Math.round((coveredExpectedCount / expectedLayerSet.size) * 25))
      : 25;

  // 5. Archetype pitfall coverage (15 pts)
  const archetypeScore =
    metrics.expectedArchetypes.length > 0
      ? Math.min(
          15,
          Math.round((metrics.coveredArchetypes.length / metrics.expectedArchetypes.length) * 15)
        )
      : 15;

  return Math.max(0, Math.min(100, selectorScore + tagScore + stanzaScore + layerScore + archetypeScore));
}

function buildSnapshotMetrics(
  parsedFeatures: readonly ParsedFeatureDocument[],
  expectedLayers: readonly SpecLayer[],
  expectedArchetypes: readonly DetectedUiArchetype[],
  manifest: QulibProductManifest
): BenchmarkSnapshotMetrics {
  const tagBudget = manifest.standards.spec.tagBudgetPerScenario ?? 4;
  const smokeMax = manifest.standards.spec.suiteSlices.smokeMaxScenarios ?? 25;

  let scenarioCount = 0;
  let totalSteps = 0;
  let totalTags = 0;
  let maxTagsPerScenario = 0;
  let overBudgetTagScenarios = 0;
  let smokeCount = 0;
  let rawSelectorCount = 0;
  const uniqueStepTemplates = new Set<string>();
  const rawUniqueSteps = new Set<string>();
  const distinctAssertions = new Set<string>();
  const coveredLayerSet = new Set<SpecLayer>();

  for (const feat of parsedFeatures) {
    if (feat.scenarios.length > 0) {
      coveredLayerSet.add(feat.layer === 'api' ? 'be' : feat.layer);
    }
    for (const scen of feat.scenarios) {
      scenarioCount += 1;
      totalTags += scen.tags.length;
      if (scen.tags.length > maxTagsPerScenario) maxTagsPerScenario = scen.tags.length;
      if (scen.tags.length > tagBudget) overBudgetTagScenarios += 1;
      if (extractSliceTag(scen.tags) === 'smoke') smokeCount += 1;
      for (const step of scen.steps) {
        totalSteps += 1;
        uniqueStepTemplates.add(`${step.effectiveKeyword}:${step.template}`);
        rawUniqueSteps.add(`${step.effectiveKeyword}:${step.text.trim().toLowerCase()}`);
        if (/(?:data-testid|css=|xpath=|["']#[a-z]|["']\.[a-z]|https?:\/\/)/i.test(step.text)) {
          rawSelectorCount += 1;
        }
        if (step.effectiveKeyword === 'Then') {
          distinctAssertions.add(step.template);
        }
      }
    }
  }

  const coveredLayers = [...coveredLayerSet].sort();
  const coveredArchetypes = detectCoveredArchetypes(parsedFeatures, expectedArchetypes);
  const expectedArchIds = expectedArchetypes.map((a) => a.archetype);

  const suiteMaturityScore = computeSuiteMaturityScore({
    scenarioCount,
    totalSteps,
    uniqueStepTemplates: uniqueStepTemplates.size,
    overBudgetTagScenarios,
    smokeCount,
    smokeMaxScenarios: smokeMax,
    rawSelectorCount,
    coveredLayers,
    expectedLayers,
    coveredArchetypes,
    expectedArchetypes: expectedArchIds,
  });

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
    coveredLayers,
    expectedLayers: [...expectedLayers],
    coveredArchetypes,
    expectedArchetypes: expectedArchIds,
    avgTagsPerScenario:
      scenarioCount > 0 ? Number((totalTags / scenarioCount).toFixed(2)) : 0,
    maxTagsPerScenario,
    suiteMaturityScore,
  };
}

/**
 * Hard 4-Gate Suite Refinement & Unbuilt-Coverage Benchmark.
 *
 * Runs a deterministic Before-vs-After refinement pass on an existing `.feature`
 * suite and proves 4 quantitative gates:
 *   1. Gate 1 — Stanza Consolidation (collapses duplicate/drifted step variants with 100% assertion preservation)
 *   2. Gate 2 — Lean Tag & Slice Calibration (`<= tagBudgetPerScenario`, `@smoke <= smokeMaxScenarios`)
 *   3. Gate 3 — Unbuilt Layer & Archetype Gap Expansion (generates concrete `.feature` specs for uncovered flows)
 *   4. Gate 4 — Monotonic Quality Delta (`after.suiteMaturityScore > before.suiteMaturityScore`)
 */
export function benchmarkAndRefineSuite(
  input: BenchmarkAndRefineSuiteInput
): BenchmarkAndRefineSuiteResult {
  const manifest = QulibProductManifestSchema.parse(input.manifest);
  const tagBudget = manifest.standards.spec.tagBudgetPerScenario ?? 4;
  const smokeMax = manifest.standards.spec.suiteSlices.smokeMaxScenarios ?? 25;

  const detectedArchetypes: DetectedUiArchetype[] = [
    ...(input.crawledArchetypes ?? []),
    ...(input.crawledSnapshots
      ? detectUiArchetypesAndPitfalls(input.crawledSnapshots).detected
      : []),
  ];
  // Deduplicate archetypes by id
  const uniqueArchetypesMap = new Map<string, DetectedUiArchetype>();
  for (const arch of detectedArchetypes) {
    if (!uniqueArchetypesMap.has(arch.archetype)) {
      uniqueArchetypesMap.set(arch.archetype, arch);
    }
  }
  const archetypes = [...uniqueArchetypesMap.values()];

  // Architect target product topology
  const topology = architectProductSuiteTopology({
    manifest,
    repoScan: input.repoScan,
    apiSurface: input.apiSurface,
    crawledArchetypes: archetypes,
  });

  // Measure BEFORE snapshot
  const beforeParsed = input.existingFeatures.map(parseFeatureDocument);
  const before = buildSnapshotMetrics(beforeParsed, topology.activeLayers, archetypes, manifest);

  // Step 1 & 2: Consolidate existing features (stanzas, glossary, selectors, lean tags, smoke cap)
  const consolidated = consolidateFeatureSuite({
    features: input.existingFeatures,
    manifest,
  });

  // Step 3: Expand unbuilt layers & uncovered UI archetype pitfalls
  const workingFeatures: FeatureDocument[] = [...consolidated.consolidatedFeatures];
  const generatedFeatures: FeatureDocument[] = [];
  let generatedScenariosCount = 0;
  let uncoveredGapsDetected = 0;
  const addedLayerSet = new Set<SpecLayer>();

  const beforeLayerSet = new Set(before.coveredLayers);
  const currentSmokeCount = () =>
    workingFeatures
      .map(parseFeatureDocument)
      .flatMap((f) => f.scenarios)
      .filter((s) => extractSliceTag(s.tags) === 'smoke').length;

  // 3a. Generate missing archetype pitfall scenarios
  for (const arch of archetypes) {
    if (before.coveredArchetypes.includes(arch.archetype)) continue;
    for (const rec of arch.recommendedScenarios) {
      const routeRes = routeAndNormalizeScenario({
        rawInput: {
          title: rec.title,
          gherkin: rec.gherkin,
          layerHint: rec.layer === 'api' ? 'be' : rec.layer,
          domainHint: rec.domain,
          priorityHint: rec.priority,
          sliceHint: rec.slice === 'smoke' && currentSmokeCount() < smokeMax ? 'smoke' : undefined,
          traceabilityId: rec.traceabilityTag,
        },
        existingFeatures: workingFeatures,
        manifest,
      });

      if (routeRes.decision === 'already_covered') continue;
      uncoveredGapsDetected += 1;

      const effectiveLayer: SpecLayer = rec.layer === 'api' ? 'be' : rec.layer;
      const targetPath = `${layerToDirectory(effectiveLayer)}/${rec.domain}/${rec.featureFileName}`;
      const existingGen = generatedFeatures.find((g) => g.path === targetPath);

      // Respect smoke budget when emitting generated scenarios
      let scenarioBlock = rec.gherkin;
      if (rec.slice === 'smoke' && currentSmokeCount() >= smokeMax) {
        scenarioBlock = scenarioBlock.replace(/\s*@smoke\b/g, '');
      }

      if (existingGen) {
        existingGen.content = `${existingGen.content.trimEnd()}\n\n${scenarioBlock}\n`;
      } else {
        const doc: FeatureDocument = {
          path: targetPath,
          content: `@${effectiveLayer}\nFeature: ${rec.domain} — ${arch.archetype.replace(/_/g, ' ')}\n\n${scenarioBlock}\n`,
        };
        generatedFeatures.push(doc);
        workingFeatures.push(doc);
      }

      if (!beforeLayerSet.has(effectiveLayer)) {
        addedLayerSet.add(effectiveLayer);
      }
      generatedScenariosCount += 1;
    }
  }

  // Fail closed: the cross-role RBAC matrix counts as present ONLY when a parsed scenario
  // names at least two distinct non-anonymous roles, and a Then step asserts both a denial
  // (401/403/forbidden/denied) and unchanged state. A filename or a stray "403 Forbidden"
  // phrase in an unrelated feature is not evidence of cross-role authorization coverage.
  const roleNeedles = extractDistinctNonAnonymousRoles(manifest).map((r) => ({
    label: r.label.toLowerCase(),
    id: r.id.toLowerCase(),
  }));
  const hasParsedCrossRoleDenialScenario = (features: readonly FeatureDocument[]): boolean =>
    features.some((doc) =>
      parseFeatureDocument(doc).scenarios.some((scenario) => {
        const scenarioText = `${scenario.title} ${scenario.steps.map((st) => st.text).join(' ')}`.toLowerCase();
        const rolesNamed = roleNeedles.filter(
          (r) => scenarioText.includes(r.label) || scenarioText.includes(r.id)
        ).length;
        if (rolesNamed < 2) return false;
        const thenText = scenario.steps
          .filter((st) => st.effectiveKeyword === 'Then')
          .map((st) => st.text)
          .join(' ');
        const assertsDenial = /\b(?:401|403)\b|forbidden|denied|unauthori[sz]ed|rejects?/i.test(thenText);
        const assertsUnchanged =
          /unchanged|not\s+(?:be\s+)?(?:modified|changed|updated|persisted|created|deleted)|remains?\s+(?:the\s+same|intact)/i.test(
            thenText
          );
        return assertsDenial && assertsUnchanged;
      })
    );

  // 3b. Generate missing unbuilt topology layers (BE/, MIDDLEWARE/, ETL/, WEBHOOKS/, etc.)
  const coveredNowLayers = new Set(
    workingFeatures
      .map(parseFeatureDocument)
      .filter((f) => f.scenarios.length > 0)
      .map((f) => (f.layer === 'api' ? 'be' : f.layer))
  );

  for (const planned of topology.featurePlan) {
    const normLayer: SpecLayer = planned.layer === 'api' ? 'be' : planned.layer;
    const isCrossRoleMatrix = planned.path.endsWith('cross-role-rbac-matrix.feature');
    const alreadyHasCrossRoleMatrix = isCrossRoleMatrix && hasParsedCrossRoleDenialScenario(workingFeatures);
    if (coveredNowLayers.has(normLayer) && !(isCrossRoleMatrix && !alreadyHasCrossRoleMatrix)) {
      continue;
    }

    uncoveredGapsDetected += 1;
    const starterTitle = planned.starterScenarioTitles[0] ?? `${planned.domain} ${normLayer} guard`;
    const traceSuffix = isCrossRoleMatrix ? 'RBAC-MATRIX-001' : `${normLayer.toUpperCase()}-001`;
    const traceTag = `@ac-${planned.domain.toUpperCase().replace(/[^A-Z0-9]+/g, '-')}-${traceSuffix}`;
    const allowSmoke = normLayer === 'middleware' && currentSmokeCount() < smokeMax;
    const tagsLine = allowSmoke ? `@p0 @smoke ${traceTag}` : `@p1 ${traceTag}`;

    const personaRows = topology.starterPersonaTable
      .slice(0, 4)
      .map((row) => `      ${row}`);

    const doc: FeatureDocument = {
      path: planned.path,
      content: [
        `@${normLayer}`,
        `Feature: ${planned.domain} (${normLayer.toUpperCase()})`,
        '',
        `  ${tagsLine}`,
        `  Scenario: ${starterTitle}`,
        '    Given the following active workspace personas:',
        ...personaRows,
        `    When ${planned.starterWhenStep}`,
        `    Then ${planned.starterThenStep}`,
        '',
      ].join('\n'),
    };
    generatedFeatures.push(doc);
    workingFeatures.push(doc);
    coveredNowLayers.add(normLayer);
    if (!beforeLayerSet.has(normLayer)) {
      addedLayerSet.add(normLayer);
    }
    generatedScenariosCount += 1;
  }

  // Measure AFTER snapshot across the entire refined suite (consolidated existing + newly generated specs)
  const afterParsed = workingFeatures.map(parseFeatureDocument);
  const after = buildSnapshotMetrics(afterParsed, topology.activeLayers, archetypes, manifest);

  // Detect whether duplicate or semantically drifted Given/When step variants actually existed in BEFORE
  const beforeSteps = beforeParsed.flatMap((f) => f.scenarios.flatMap((s) => s.steps));
  let duplicateVariantsExisted = false;
  for (let i = 0; i < beforeSteps.length && !duplicateVariantsExisted; i += 1) {
    const a = beforeSteps[i]!;
    if (a.effectiveKeyword !== 'Given' && a.effectiveKeyword !== 'When') continue;
    const tokA = tokenizeSemanticText(a.text);
    for (let j = i + 1; j < beforeSteps.length; j += 1) {
      const b = beforeSteps[j]!;
      if (b.effectiveKeyword !== a.effectiveKeyword) continue;
      if (a.template !== b.template && computeJaccardSimilarity(tokA, tokenizeSemanticText(b.text)) >= 0.70) {
        duplicateVariantsExisted = true;
        break;
      }
    }
  }

  // Evaluate all 4 quantitative proof gates
  const gate1Passed =
    consolidated.allAssertionsPreserved &&
    (duplicateVariantsExisted || consolidated.mergedDuplicates.length > 0
      ? consolidated.afterMetrics.uniqueStepTemplates < consolidated.beforeMetrics.uniqueStepTemplates
      : consolidated.afterMetrics.uniqueStepTemplates <= consolidated.beforeMetrics.uniqueStepTemplates);

  const gate2Passed =
    after.overBudgetTagScenarios === 0 &&
    after.maxTagsPerScenario <= tagBudget &&
    after.smokeCount <= smokeMax;

  const gate3Passed =
    uncoveredGapsDetected === 0 ||
    (generatedFeatures.length > 0 && generatedScenariosCount >= uncoveredGapsDetected);

  const scoreDelta = after.suiteMaturityScore - before.suiteMaturityScore;
  const gate4Passed =
    before.suiteMaturityScore === 100
      ? after.suiteMaturityScore === 100
      : after.suiteMaturityScore > before.suiteMaturityScore;

  const gates: BenchmarkGatesResult = {
    gate1StanzaConsolidation: {
      passed: gate1Passed,
      beforeUniqueStepTemplates: consolidated.beforeMetrics.uniqueStepTemplates,
      afterUniqueStepTemplates: consolidated.afterMetrics.uniqueStepTemplates,
      beforeRawUniqueSteps: consolidated.beforeMetrics.rawUniqueStepCount,
      afterRawUniqueSteps: consolidated.afterMetrics.rawUniqueStepCount,
      assertionsPreserved: consolidated.allAssertionsPreserved,
      detail: gate1Passed
        ? `Collapsed step templates from ${consolidated.beforeMetrics.uniqueStepTemplates} to ${consolidated.afterMetrics.uniqueStepTemplates} (${consolidated.mergedDuplicates.length} duplicate scenario(s) merged, 100% assertions preserved).`
        : `Step template count did not shrink or assertions were not fully preserved (${consolidated.beforeMetrics.uniqueStepTemplates} -> ${consolidated.afterMetrics.uniqueStepTemplates}).`,
    },
    gate2LeanTagsAndSlices: {
      passed: gate2Passed,
      beforeOverBudgetScenarios: before.overBudgetTagScenarios,
      afterOverBudgetScenarios: after.overBudgetTagScenarios,
      afterMaxTagsPerScenario: after.maxTagsPerScenario,
      tagBudget,
      afterSmokeCount: after.smokeCount,
      smokeMaxScenarios: smokeMax,
      detail: gate2Passed
        ? `All scenarios within <=${tagBudget} tag budget (max ${after.maxTagsPerScenario}) and @smoke slice within cap (${after.smokeCount}/${smokeMax}).`
        : `Tag budget or @smoke slice cap violated (overBudget=${after.overBudgetTagScenarios}, smoke=${after.smokeCount}/${smokeMax}).`,
    },
    gate3UnbuiltGapExpansion: {
      passed: gate3Passed,
      uncoveredGapsDetected,
      generatedFeaturesCount: generatedFeatures.length,
      generatedScenariosCount,
      addedLayers: [...addedLayerSet].sort(),
      detail:
        uncoveredGapsDetected === 0
          ? 'No unbuilt layer or UI archetype gaps remained.'
          : `Generated ${generatedFeatures.length} feature file(s) (${generatedScenariosCount} scenario(s)) covering ${uncoveredGapsDetected} unbuilt gap(s); added layers: ${[...addedLayerSet].sort().join(', ') || 'none'}.`,
    },
    gate4MonotonicQualityDelta: {
      passed: gate4Passed,
      beforeScore: before.suiteMaturityScore,
      afterScore: after.suiteMaturityScore,
      delta: scoreDelta,
      detail: `Suite maturity score moved from ${before.suiteMaturityScore}/100 to ${after.suiteMaturityScore}/100 (${scoreDelta >= 0 ? '+' : ''}${scoreDelta}).`,
    },
  };

  const passedAllGates =
    gates.gate1StanzaConsolidation.passed &&
    gates.gate2LeanTagsAndSlices.passed &&
    gates.gate3UnbuiltGapExpansion.passed &&
    gates.gate4MonotonicQualityDelta.passed;

  const summaryMarkdown = [
    `# Qulib Suite Refinement Benchmark (${manifest.product.name})`,
    '',
    `- **Overall:** ${passedAllGates ? 'PASS (4/4 gates)' : 'FAIL'}`,
    `- **Gate 1 — Stanza Consolidation:** ${gates.gate1StanzaConsolidation.passed ? 'PASS' : 'FAIL'} — ${gates.gate1StanzaConsolidation.detail}`,
    `- **Gate 2 — Lean Tags & Slices:** ${gates.gate2LeanTagsAndSlices.passed ? 'PASS' : 'FAIL'} — ${gates.gate2LeanTagsAndSlices.detail}`,
    `- **Gate 3 — Unbuilt Gap Expansion:** ${gates.gate3UnbuiltGapExpansion.passed ? 'PASS' : 'FAIL'} — ${gates.gate3UnbuiltGapExpansion.detail}`,
    `- **Gate 4 — Monotonic Quality Delta:** ${gates.gate4MonotonicQualityDelta.passed ? 'PASS' : 'FAIL'} — ${gates.gate4MonotonicQualityDelta.detail}`,
  ].join('\n');

  return {
    passedAllGates,
    gates,
    before,
    after,
    refinedFeatures: workingFeatures,
    generatedFeatures,
    summaryMarkdown,
  };
}
