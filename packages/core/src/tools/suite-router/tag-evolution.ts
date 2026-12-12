import {
  QulibProductManifestSchema,
  type PriorityLevel,
  type QulibProductManifest,
  type SpecLayer,
} from '../../schemas/product-manifest.schema.js';
import {
  calibrateScenarioTags,
  extractPriorityTag,
  extractSliceTag,
  layerToDirectory,
  parseFeatureDocument,
  serializeFeatureDocument,
  slugifyIdentifier,
  tokenizeSemanticText,
  type FeatureDocument,
  type ParsedFeatureDocument,
  type ParsedGherkinScenario,
} from './gherkin-utils.js';
import { inferTargetLayerFromText, routeAndNormalizeScenario } from './router.js';

export interface TicketDiffEvolutionEvent {
  kind: 'ticket_diff';
  ticketId: string;
  changedPaths: string[];
  changedEndpoints?: string[];
  title?: string;
  summary?: string;
}

export interface VerifiedBugEvolutionEvent {
  kind: 'verified_bug';
  bugId: string;
  title: string;
  summary: string;
  severity: 'critical' | 'high' | 'medium' | 'low';
  layer?: SpecLayer;
  affectedPath?: string;
  domain?: string;
  recurringCount?: number;
  scenarioIdHint?: string;
  isBlankViewportRender?: boolean;
}

export type SuiteEvolutionEvent = TicketDiffEvolutionEvent | VerifiedBugEvolutionEvent;

export interface EvolveSuiteInput {
  event: SuiteEvolutionEvent;
  existingFeatures: readonly FeatureDocument[];
  manifest: QulibProductManifest;
}

export interface PriorityPromotion {
  scenarioId: string;
  featurePath: string;
  from: PriorityLevel;
  to: PriorityLevel;
}

export interface EvolveSuiteResult {
  eventKind: SuiteEvolutionEvent['kind'];
  evolvedFeatures: FeatureDocument[];
  addedScenarios: Array<{
    scenarioId: string;
    featurePath: string;
    layer: SpecLayer;
    tags: string[];
    title: string;
  }>;
  taggedForSanity: string[];
  promotedToSmoke: string[];
  demotedFromSmoke: string[];
  priorityPromotions: PriorityPromotion[];
  changelog: string[];
}

function promotePriorityOneStep(
  current: PriorityLevel,
  severity: 'critical' | 'high' | 'medium' | 'low',
  forceP0: boolean
): PriorityLevel {
  if (forceP0 || severity === 'critical') return 'p0';
  if (current === 'p3') return 'p2';
  if (current === 'p2') return 'p1';
  if (current === 'p1') return 'p0';
  return 'p0';
}

function inferLayerFromChangedPath(filePath: string): SpecLayer {
  const lower = filePath.toLowerCase();
  if (/webhook/.test(lower)) return 'webhooks';
  if (/(?:worker|etl|convert|pipeline|transform|queue|job)/.test(lower)) return 'etl';
  if (/(?:middleware|auth|rbac|guard|policy|session)/.test(lower)) return 'middleware';
  if (/(?:migration|schema\.sql|prisma|drizzle|db\/)/.test(lower)) return 'db';
  if (/(?:\/api\/|route\.ts|controller|service|server\/|backend\/)/.test(lower)) return 'be';
  return 'fe';
}

function extractDomainTokensFromPath(rawPath: string): string[] {
  const ignore = new Set([
    'src',
    'app',
    'apps',
    'packages',
    'web',
    'api',
    'components',
    'pages',
    'lib',
    'utils',
    'index',
    'route',
    'page',
    'ts',
    'tsx',
    'js',
    'jsx',
    'mjs',
    'v1',
    'v2',
  ]);
  return (rawPath.toLowerCase().match(/[a-z][a-z0-9]{1,}/g) ?? []).filter(
    (tok) => !ignore.has(tok)
  );
}

const FILE_FORMAT_TOKEN_RE =
  /\b(png|jpe?g|webp|tiff?|docx?|xlsx?|pptx?|pdf|heic|svg|gif|bmp|csv)\b/gi;

function extractFileFormatTokens(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(FILE_FORMAT_TOKEN_RE)) {
    const norm = m[1]!.toUpperCase().replace(/^JPEG$/, 'JPG').replace(/^TIF$/, 'TIFF');
    found.add(norm);
  }
  return [...found];
}

function scenarioFullText(scen: ParsedGherkinScenario): string {
  const stepLines = scen.steps.map((s) => {
    const tbl = (s.dataTable ?? []).map((r) => r.join(' ')).join(' ');
    return `${s.text} ${tbl}`;
  });
  const ex = (scen.examples ?? []).map((r) => r.join(' ')).join(' ');
  return `${scen.title} ${stepLines.join(' ')} ${ex}`.toLowerCase();
}

function enforceSmokeCap(
  parsedFeatures: readonly ParsedFeatureDocument[],
  protectedScenarioIds: ReadonlySet<string>,
  smokeMax: number,
  highestPriorityProtectedIds?: ReadonlySet<string>
): string[] {
  const allScenarios = parsedFeatures.flatMap((f) => f.scenarios);
  const smokeScenarios = allScenarios.filter((s) => extractSliceTag(s.tags) === 'smoke');
  if (smokeScenarios.length <= smokeMax) return [];

  const priorityRank = (s: ParsedGherkinScenario): number => {
    const p = extractPriorityTag(s.tags) ?? 'p3';
    return p === 'p0' ? 0 : p === 'p1' ? 1 : p === 'p2' ? 2 : 3;
  };

  // Demote lowest-priority non-protected scenarios first; if still above cap, demote
  // non-newly-injected protected scenarios so smokeMaxScenarios always holds.
  const demotable = [
    ...smokeScenarios
      .filter((s) => !protectedScenarioIds.has(s.id))
      .sort((a, b) => priorityRank(b) - priorityRank(a)),
    ...smokeScenarios
      .filter(
        (s) =>
          protectedScenarioIds.has(s.id) &&
          !(highestPriorityProtectedIds?.has(s.id) ?? false)
      )
      .sort((a, b) => priorityRank(b) - priorityRank(a)),
  ];

  const demotedIds: string[] = [];
  let excess = smokeScenarios.length - smokeMax;
  for (const scen of demotable) {
    if (excess <= 0) break;
    scen.tags = scen.tags.filter((t) => t.toLowerCase() !== '@smoke');
    demotedIds.push(scen.id);
    excess -= 1;
  }
  return demotedIds;
}

/**
 * Evolves a suite's `Smoke · Sanity · Regression` tags and guard scenarios across
 * development engagement cycles:
 *
 * - `ticket_diff`: maps changed files/endpoints to impacted scenarios across `FE/`,
 *   `BE/`, `MIDDLEWARE/`, `ETL/`, tags them `@sanity` (staying within `tagBudgetPerScenario`),
 *   and proposes new guard scenarios for uncovered diff paths.
 * - `verified_bug`: locates or composes a regression guard scenario (including dedicated
 *   blank-viewport render guards for silent blank-canvas/PNG defects), promotes priority
 *   (`@p3 -> @p2 -> @p1 -> @p0`), and promotes critical/high/recurring bugs into `@smoke`
 *   while rebalancing `@smoke` under `smokeMaxScenarios`.
 */
export function evolveSuiteFromTicketOrBug(input: EvolveSuiteInput): EvolveSuiteResult {
  const manifest = QulibProductManifestSchema.parse(input.manifest);
  const { suiteSlices } = manifest.standards.spec;
  const smokeMax = suiteSlices.smokeMaxScenarios ?? 25;

  const parsedFeatures = input.existingFeatures.map(parseFeatureDocument);
  const addedScenarios: EvolveSuiteResult['addedScenarios'] = [];
  const taggedForSanity: string[] = [];
  const promotedToSmoke: string[] = [];
  const priorityPromotions: PriorityPromotion[] = [];
  const changelog: string[] = [];

  if (input.event.kind === 'ticket_diff') {
    const ev = input.event;
    const allChangedTargets = [...ev.changedPaths, ...(ev.changedEndpoints ?? [])];
    const uncoveredTargets: string[] = [];

    for (const target of allChangedTargets) {
      const tokens = extractDomainTokensFromPath(target);
      const targetLayer = inferLayerFromChangedPath(target);
      let matchedAny = false;

      for (const feat of parsedFeatures) {
        const featText = `${feat.path} ${feat.featureTitle}`.toLowerCase();
        for (const scen of feat.scenarios) {
          const scenText = `${featText} ${scen.title} ${scen.steps.map((s) => s.text).join(' ')}`.toLowerCase();
          const tokenHit = tokens.some((tok) => scenText.includes(tok));
          if (tokenHit) {
            matchedAny = true;
            if (suiteSlices.ticketDiffTriggersSanity) {
              const currentSlice = extractSliceTag(scen.tags);
              // Keep @smoke if already smoke; otherwise tag @sanity cleanly within tag budget
              const nextSlice = currentSlice === 'smoke' ? 'smoke' : 'sanity';
              if (nextSlice === 'sanity' && currentSlice !== 'sanity') {
                scen.tags = calibrateScenarioTags({
                  rawTags: scen.tags,
                  layer: feat.layer,
                  manifest,
                  sliceOverride: 'sanity',
                  traceabilityFallback: scen.id,
                });
              }
              if (!taggedForSanity.includes(scen.id)) {
                taggedForSanity.push(scen.id);
              }
            }
          }
        }
      }

      if (!matchedAny) {
        uncoveredTargets.push(target);
        const domain = tokens[0] ?? 'core';
        const traceTag = `@ac-${slugifyIdentifier(ev.ticketId, 'TICKET').toUpperCase()}-${slugifyIdentifier(domain, 'CORE').toUpperCase()}`;
        const newTags = calibrateScenarioTags({
          rawTags: [],
          layer: targetLayer,
          manifest,
          priorityOverride: 'p1',
          sliceOverride: suiteSlices.ticketDiffTriggersSanity ? 'sanity' : undefined,
          traceabilityFallback: traceTag,
          domainSlug: domain,
        });

        const title = `Verify ${domain} behavior for ticket ${ev.ticketId} (${target})`;
        const targetDir = `${layerToDirectory(targetLayer)}/${domain}`;
        const existingFeat = parsedFeatures.find(
          (f) => f.layer === targetLayer && f.path.toLowerCase().includes(`/${domain}/`)
        );
        const scenarioObj: ParsedGherkinScenario = {
          id: traceTag.replace(/^@/, ''),
          title,
          kind: 'Scenario',
          tags: newTags,
          featureTags: [`@${targetLayer}`],
          featureTitle: `${domain} (${targetLayer.toUpperCase()})`,
          featurePath: existingFeat?.path ?? `${targetDir}/${domain}-ticket-guards.feature`,
          layer: targetLayer,
          line: 1,
          steps: [
            {
              keyword: 'Given',
              effectiveKeyword: 'Given',
              text: `the workspace is prepared for ${ev.ticketId} verification`,
              template: 'the workspace is prepared for <param> verification',
              line: 2,
            },
            {
              keyword: 'When',
              effectiveKeyword: 'When',
              text: `the updated "${domain}" workflow is exercised`,
              template: 'the updated "<param>" workflow is exercised',
              line: 3,
            },
            {
              keyword: 'Then',
              effectiveKeyword: 'Then',
              text: `the ${targetLayer.toUpperCase()} assertions pass without regressions`,
              template: `the ${targetLayer.toUpperCase()} assertions pass without regressions`,
              line: 4,
            },
          ],
        };

        if (existingFeat) {
          existingFeat.scenarios.push(scenarioObj);
        } else {
          parsedFeatures.push({
            path: scenarioObj.featurePath,
            featureTitle: scenarioObj.featureTitle,
            featureTags: [`@${targetLayer}`],
            layer: targetLayer,
            scenarios: [scenarioObj],
          });
        }

        addedScenarios.push({
          scenarioId: scenarioObj.id,
          featurePath: scenarioObj.featurePath,
          layer: targetLayer,
          tags: newTags,
          title,
        });
        if (suiteSlices.ticketDiffTriggersSanity) {
          taggedForSanity.push(scenarioObj.id);
        }
        changelog.push(
          `Added uncovered ${targetLayer.toUpperCase()} @sanity guard "${title}" for changed path "${target}".`
        );
      }
    }

    changelog.unshift(
      `Processed ticket_diff ${ev.ticketId}: tagged ${taggedForSanity.length} scenario(s) for @sanity (${uncoveredTargets.length} uncovered path(s) received new guard scenarios).`
    );

    return {
      eventKind: 'ticket_diff',
      evolvedFeatures: parsedFeatures.map((f) => ({
        path: f.path,
        content: serializeFeatureDocument(f),
      })),
      addedScenarios,
      taggedForSanity,
      promotedToSmoke,
      demotedFromSmoke: [],
      priorityPromotions,
      changelog,
    };
  }

  // event.kind === 'verified_bug'
  const bug = input.event;
  const isBlankViewportBug =
    Boolean(bug.isBlankViewportRender) ||
    /(?:blank\s+(?:white|viewport|canvas|png|render)|naturalwidth\s*===?\s*0|overlay\s+on\s+blank)/i.test(
      `${bug.title} ${bug.summary}`
    );
  const targetLayer: SpecLayer =
    bug.layer ??
    (isBlankViewportBug
      ? 'fe'
      : inferTargetLayerFromText({ title: bug.title, description: bug.summary }, manifest));
  const domain = slugifyIdentifier(
    bug.domain ?? (isBlankViewportBug ? 'documents' : extractDomainTokensFromPath(bug.affectedPath ?? bug.title)[0] ?? 'core'),
    'core'
  );
  const shouldForceP0 =
    bug.severity === 'critical' ||
    (bug.recurringCount ?? 1) >= 2 ||
    isBlankViewportBug;
  const shouldPromoteToSmoke =
    suiteSlices.autoPromoteBugRegressionsToSmoke &&
    (shouldForceP0 || bug.severity === 'high');

  // Locate existing target scenario by explicit scenarioIdHint or high semantic overlap
  let targetScenario: ParsedGherkinScenario | undefined;
  let targetFeature: ParsedFeatureDocument | undefined;

  if (bug.scenarioIdHint) {
    for (const feat of parsedFeatures) {
      const hit = feat.scenarios.find(
        (s) => s.id.toLowerCase() === bug.scenarioIdHint!.toLowerCase()
      );
      if (hit) {
        targetScenario = hit;
        targetFeature = feat;
        break;
      }
    }
  }

  if (!targetScenario) {
    const routeCheck = routeAndNormalizeScenario({
      rawInput: {
        title: bug.title,
        description: bug.summary,
        layerHint: targetLayer,
        domainHint: domain,
      },
      existingFeatures: input.existingFeatures,
      manifest,
    });
    if (
      routeCheck.matchedScenarioId &&
      (routeCheck.decision === 'already_covered' ||
        (routeCheck.decision === 'update_existing_scenario' && !isBlankViewportBug))
    ) {
      for (const feat of parsedFeatures) {
        const hit = feat.scenarios.find((s) => s.id === routeCheck.matchedScenarioId);
        if (hit) {
          targetScenario = hit;
          targetFeature = feat;
          break;
        }
      }
    }
  }

  const protectedSmokeIds = new Set<string>();
  const newlyInjectedSmokeIds = new Set<string>();
  const bugFormats = extractFileFormatTokens(`${bug.title} ${bug.summary}`);

  let shouldInjectDedicatedGuard = false;
  let missingFormatsForGuard: string[] = bugFormats;

  if (targetScenario && targetFeature) {
    const oldPriority = extractPriorityTag(targetScenario.tags) ?? 'p3';
    const newPriority = promotePriorityOneStep(oldPriority, bug.severity, shouldForceP0);
    if (newPriority !== oldPriority) {
      priorityPromotions.push({
        scenarioId: targetScenario.id,
        featurePath: targetFeature.path,
        from: oldPriority,
        to: newPriority,
      });
    }

    const hadSmoke = extractSliceTag(targetScenario.tags) === 'smoke';
    const nextSlice: 'smoke' | 'sanity' | undefined =
      shouldPromoteToSmoke || hadSmoke ? 'smoke' : extractSliceTag(targetScenario.tags);

    targetScenario.tags = calibrateScenarioTags({
      rawTags: targetScenario.tags,
      layer: targetFeature.layer,
      manifest,
      priorityOverride: newPriority,
      sliceOverride: nextSlice,
      traceabilityFallback: targetScenario.id,
      domainSlug: domain,
    });

    if (shouldPromoteToSmoke && !hadSmoke) {
      promotedToSmoke.push(targetScenario.id);
    }
    if (nextSlice === 'smoke') {
      protectedSmokeIds.add(targetScenario.id);
    }
    changelog.push(
      `Evolved existing scenario ${targetScenario.id} for verified bug ${bug.bugId}: priority ${oldPriority} -> ${newPriority}${shouldPromoteToSmoke ? ', promoted to @smoke' : ''}.`
    );

    // Check whether the matched scenario actually covers the bug's file format(s) and blank-viewport pixel guard
    const matchedText = scenarioFullText(targetScenario);
    const matchedFormats = new Set(extractFileFormatTokens(matchedText));
    missingFormatsForGuard = bugFormats.filter((fmt) => !matchedFormats.has(fmt));
    const lacksBlankViewportGuard =
      isBlankViewportBug &&
      !/(?:non-blank|luminance\s+variance|pixel\s+variance|ink\s+ratio|blank\s+(?:base|viewport|canvas))/.test(
        matchedText
      );

    if (lacksBlankViewportGuard || missingFormatsForGuard.length > 0) {
      shouldInjectDedicatedGuard = true;
    }
  } else {
    shouldInjectDedicatedGuard = true;
  }

  if (shouldInjectDedicatedGuard) {
    // Compose dedicated regression guard scenario (mandatory @p0 @smoke for blank-viewport or uncovered format defects)
    const guardIsHighRisk = isBlankViewportBug || missingFormatsForGuard.length > 0 || shouldForceP0;
    const promotedPriority: PriorityLevel = guardIsHighRisk
      ? 'p0'
      : bug.severity === 'high'
      ? 'p1'
      : bug.severity === 'medium'
      ? 'p2'
      : 'p3';
    const guardShouldBeSmoke =
      suiteSlices.autoPromoteBugRegressionsToSmoke &&
      (guardIsHighRisk || shouldPromoteToSmoke);

    const formatSuffix =
      missingFormatsForGuard.length > 0 ? `-${missingFormatsForGuard[0]}` : '';
    const traceTag = `@ac-${slugifyIdentifier(bug.bugId, 'BUG').toUpperCase()}${formatSuffix}`;
    const guardTags = calibrateScenarioTags({
      rawTags: [],
      layer: targetLayer,
      manifest,
      priorityOverride: promotedPriority,
      sliceOverride: guardShouldBeSmoke ? 'smoke' : undefined,
      traceabilityFallback: traceTag,
      domainSlug: domain,
    });

    const hostFeature =
      targetFeature && targetFeature.layer === targetLayer
        ? targetFeature
        : parsedFeatures.find(
            (f) => f.layer === targetLayer && f.path.toLowerCase().includes(`/${domain}/`)
          );
    const featurePath =
      hostFeature?.path ??
      `${layerToDirectory(targetLayer)}/${domain}/${domain}-bug-regressions.feature`;

    const formatLabel =
      missingFormatsForGuard.length > 0
        ? missingFormatsForGuard.join('/')
        : bugFormats.length > 0
        ? bugFormats.join('/')
        : 'PNG';

    const guardTitle = isBlankViewportBug
      ? `Regression guard (${bug.bugId}): uploaded ${formatLabel} renders non-blank base viewport canvas under annotation overlay`
      : missingFormatsForGuard.length > 0
      ? `Regression guard (${bug.bugId}): ${formatLabel} format handling — ${bug.title}`
      : `Regression guard (${bug.bugId}): ${bug.title}`;

    const steps =
      isBlankViewportBug || missingFormatsForGuard.length > 0
        ? [
            {
              keyword: 'Given' as const,
              effectiveKeyword: 'Given' as const,
              text: `an authenticated workspace member uploads a multi-format ${formatLabel} document fixture`,
              template: `an authenticated workspace member uploads a multi-format ${formatLabel.toLowerCase()} document fixture`,
              line: 2,
            },
            {
              keyword: 'When' as const,
              effectiveKeyword: 'When' as const,
              text: 'the member opens the converted document in the viewport with annotation tools active',
              template: 'the member opens the converted document in the viewport with annotation tools active',
              line: 3,
            },
            {
              keyword: 'Then' as const,
              effectiveKeyword: 'Then' as const,
              text: 'the base document canvas renders non-blank pixel variance prior to annotation overlay strokes',
              template: 'the base document canvas renders non-blank pixel variance prior to annotation overlay strokes',
              line: 4,
            },
            {
              keyword: 'And' as const,
              effectiveKeyword: 'Then' as const,
              text: 'every page thumbnail renders visible non-blank pixels without failed media requests',
              template: 'every page thumbnail renders visible non-blank pixels without failed media requests',
              line: 5,
            },
          ]
        : [
            {
              keyword: 'Given' as const,
              effectiveKeyword: 'Given' as const,
              text: `the precondition for verified bug ${bug.bugId} is configured`,
              template: 'the precondition for verified bug <param> is configured',
              line: 2,
            },
            {
              keyword: 'When' as const,
              effectiveKeyword: 'When' as const,
              text: `the user executes the reproduction workflow for "${bug.title}"`,
              template: 'the user executes the reproduction workflow for "<param>"',
              line: 3,
            },
            {
              keyword: 'Then' as const,
              effectiveKeyword: 'Then' as const,
              text: 'the defect condition does not recur and output integrity checks pass',
              template: 'the defect condition does not recur and output integrity checks pass',
              line: 4,
            },
          ];

    const newScenario: ParsedGherkinScenario = {
      id: traceTag.replace(/^@/, ''),
      title: guardTitle,
      kind: 'Scenario',
      tags: guardTags,
      featureTags: [`@${targetLayer}`],
      featureTitle: `${domain} bug regressions`,
      featurePath,
      layer: targetLayer,
      line: 1,
      steps,
    };

    if (hostFeature) {
      hostFeature.scenarios.push(newScenario);
    } else {
      parsedFeatures.push({
        path: featurePath,
        featureTitle: newScenario.featureTitle,
        featureTags: [`@${targetLayer}`],
        layer: targetLayer,
        scenarios: [newScenario],
      });
    }

    addedScenarios.push({
      scenarioId: newScenario.id,
      featurePath,
      layer: targetLayer,
      tags: guardTags,
      title: guardTitle,
    });
    if (guardShouldBeSmoke) {
      promotedToSmoke.push(newScenario.id);
      protectedSmokeIds.add(newScenario.id);
      newlyInjectedSmokeIds.add(newScenario.id);
    }
    changelog.push(
      `Injected dedicated ${targetLayer.toUpperCase()} regression guard ${newScenario.id} (${guardTags.join(' ')}) for verified bug ${bug.bugId}${missingFormatsForGuard.length > 0 ? ` covering missing format(s): ${missingFormatsForGuard.join(', ')}` : ''}.`
    );
  }

  // Rebalance @smoke if cap exceeded
  const demotedFromSmoke = enforceSmokeCap(
    parsedFeatures,
    protectedSmokeIds,
    smokeMax,
    newlyInjectedSmokeIds
  );
  if (demotedFromSmoke.length > 0) {
    changelog.push(
      `Rebalanced @smoke slice under smokeMaxScenarios=${smokeMax}: demoted ${demotedFromSmoke.join(', ')}.`
    );
  }

  // Keep tokenizeSemanticText referenced so domain-level expansions stay clean
  void tokenizeSemanticText;

  return {
    eventKind: 'verified_bug',
    evolvedFeatures: parsedFeatures.map((f) => ({
      path: f.path,
      content: serializeFeatureDocument(f),
    })),
    addedScenarios,
    taggedForSanity,
    promotedToSmoke,
    demotedFromSmoke,
    priorityPromotions,
    changelog,
  };
}
