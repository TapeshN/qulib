import type {
  CanonicalStanza,
  DomainGlossaryEntry,
  PriorityLevel,
  QulibProductManifest,
  SpecLayer,
} from '../../schemas/product-manifest.schema.js';

export interface FeatureDocument {
  path: string;
  content: string;
}

export type GherkinKeyword = 'Given' | 'When' | 'Then' | 'And' | 'But';

export interface ParsedGherkinStep {
  keyword: GherkinKeyword;
  effectiveKeyword: 'Given' | 'When' | 'Then';
  text: string;
  template: string;
  dataTable?: string[][];
  line: number;
}

export interface ParsedGherkinScenario {
  id: string;
  title: string;
  kind: 'Scenario' | 'Scenario Outline';
  tags: string[];
  featureTags: string[];
  featureTitle: string;
  featurePath: string;
  layer: SpecLayer;
  steps: ParsedGherkinStep[];
  examples?: string[][];
  line: number;
}

export interface ParsedFeatureDocument {
  path: string;
  featureTitle: string;
  featureTags: string[];
  layer: SpecLayer;
  scenarios: ParsedGherkinScenario[];
}

export const ALL_SPEC_LAYERS: readonly SpecLayer[] = [
  'fe',
  'be',
  'api',
  'middleware',
  'etl',
  'webhooks',
  'jobs',
  'mobile',
  'db',
  'integrations',
] as const;

const LAYER_SET = new Set<string>(ALL_SPEC_LAYERS);

const LAYER_DIR_MAP: Record<SpecLayer, string> = {
  fe: 'FE',
  be: 'BE',
  api: 'BE',
  middleware: 'MIDDLEWARE',
  etl: 'ETL',
  webhooks: 'WEBHOOKS',
  jobs: 'JOBS',
  mobile: 'MOBILE',
  db: 'DB',
  integrations: 'INTEGRATIONS',
};

const NOISY_TAG_SET = new Set([
  '@regression',
  '@automated',
  '@e2e',
  '@ui',
  '@wip',
  '@flaky',
  '@manual',
  '@qa',
  '@test',
  '@tests',
  '@sprint',
]);

const PRIORITY_TAGS: readonly PriorityLevel[] = ['p0', 'p1', 'p2', 'p3'] as const;

export function layerToDirectory(layer: SpecLayer): string {
  return LAYER_DIR_MAP[layer] ?? 'FE';
}

export function slugifyIdentifier(raw: string, fallback = 'general'): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || fallback;
}

export function inferLayerFromPathAndTags(
  featurePath: string,
  tags: readonly string[]
): SpecLayer {
  for (const tag of tags) {
    const clean = tag.toLowerCase().replace(/^@/, '');
    if (LAYER_SET.has(clean)) {
      return clean as SpecLayer;
    }
  }
  const normalized = featurePath.replace(/\\/g, '/').toLowerCase();
  const segments = normalized.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === 'fe' || seg === 'frontend' || seg === 'ui') return 'fe';
    if (seg === 'be' || seg === 'backend') return 'be';
    if (seg === 'api') return 'api';
    if (seg === 'middleware' || seg === 'authz' || seg === 'guards') return 'middleware';
    if (seg === 'etl' || seg === 'pipelines' || seg === 'conversion') return 'etl';
    if (seg === 'webhooks' || seg === 'webhook') return 'webhooks';
    if (seg === 'jobs' || seg === 'workers' || seg === 'cron') return 'jobs';
    if (seg === 'mobile' || seg === 'ios' || seg === 'android') return 'mobile';
    if (seg === 'db' || seg === 'database' || seg === 'migrations') return 'db';
    if (seg === 'integrations' || seg === 'third-party') return 'integrations';
  }
  return 'fe';
}

export function normalizeStepToTemplate(stepText: string): string {
  return stepText
    .trim()
    // Normalize quoted literals into `<param>`
    .replace(/"[^"]*"/g, '"<param>"')
    .replace(/'[^']*'/g, '"<param>"')
    // Normalize angle-bracket placeholders into `<param>`
    .replace(/<[^>]+>/g, '<param>')
    // Normalize standalone integers/floats/HTTP codes into `<num>`
    .replace(/\b\d+(?:\.\d+)?\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

export function tokenizeSemanticText(text: string): Set<string> {
  const stopWords = new Set([
    'the',
    'a',
    'an',
    'to',
    'in',
    'on',
    'of',
    'for',
    'with',
    'and',
    'or',
    'is',
    'are',
    'be',
    'by',
    'as',
    'at',
    'from',
    'that',
    'this',
    'it',
    'should',
    'user',
    'i',
    'given',
    'when',
    'then',
    'param',
    'num',
  ]);
  const tokens = (text.toLowerCase().match(/[a-z][a-z0-9]{1,}/g) ?? []).filter(
    (t) => !stopWords.has(t)
  );
  return new Set(tokens);
}

export function computeJaccardSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Single-pass, idempotent domain glossary normalization.
 *
 * Matches all `preferred` phrases (protected verbatim) and `avoid` phrases in a
 * single longest-first regex pass so an already-substituted `preferred` phrase
 * containing another `avoid` token (e.g. `avoid: ["payment", "charge"]` ->
 * `preferred: "Idempotent Charge Intent"`) is NEVER double-mutated on either the
 * first pass or repeated passes.
 */
export function applyDomainGlossary(
  text: string,
  glossary: readonly DomainGlossaryEntry[]
): string {
  if (!text || glossary.length === 0) return text;

  const replacementMap = new Map<string, string>();
  const allTerms: string[] = [];

  for (const entry of glossary) {
    const pref = entry.preferred.trim();
    if (!pref) continue;
    const prefLower = pref.toLowerCase();
    if (!replacementMap.has(prefLower)) {
      replacementMap.set(prefLower, pref);
      allTerms.push(pref);
    }
    for (const avoidTerm of entry.avoid) {
      const cleaned = avoidTerm.trim();
      if (!cleaned) continue;
      const lower = cleaned.toLowerCase();
      if (lower === prefLower) continue;
      if (!replacementMap.has(lower)) {
        replacementMap.set(lower, pref);
        allTerms.push(cleaned);
      }
    }
  }

  if (allTerms.length === 0) return text;

  // Sort longest-first so multi-word preferred/avoid phrases match before shorter sub-tokens
  allTerms.sort((a, b) => b.length - a.length);
  const pattern = allTerms
    .map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const singlePassRe = new RegExp(`\\b(?:${pattern})\\b`, 'gi');

  return text.replace(singlePassRe, (matched) => replacementMap.get(matched.toLowerCase()) ?? matched);
}

export function stripInlineSelectors(text: string): string {
  return text
    .replace(/\[data-testid\s*=\s*["']([^"']+)["']\]/gi, '"$1" control')
    .replace(/\bdata-testid\s*=\s*["']([^"']+)["']/gi, '"$1" control')
    .replace(/\b(?:css|xpath)\s*=\s*\S+/gi, 'the target element')
    .replace(/["'`]\/\/[a-zA-Z*][^\s"'`]*["'`]/g, 'the target element')
    .replace(/["'`]#[a-zA-Z_][a-zA-Z0-9_-]*["'`]/g, 'the target control')
    .replace(/["'`]\.[a-zA-Z_][a-zA-Z0-9_-]+(?:\.[a-zA-Z_][a-zA-Z0-9_-]+)*["'`]/g, 'the target control')
    .replace(/\b(?:cy\.get|page\.locator|document\.querySelector(?:All)?)\s*\([^)]*\)/g, 'the target control')
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, 'the configured environment')
    .replace(/\s+/g, ' ')
    .trim();
}

export function hasRawSelectorOrUrl(text: string): boolean {
  return (
    /\bdata-testid\s*=|\[\s*data-testid\b|getByTestId\s*\(/i.test(text) ||
    /\b(?:css|xpath)\s*=\s*\S+/i.test(text) ||
    /["'`]\/\/[a-zA-Z*][^\s"'`]*["'`]/.test(text) ||
    /["'`]#[a-zA-Z_][a-zA-Z0-9_-]*["'`]/.test(text) ||
    /["'`]\.[a-zA-Z_][a-zA-Z0-9_-]+/.test(text) ||
    /\b(?:cy\.get|page\.locator|document\.querySelector)\s*\(/.test(text) ||
    /\bhttps?:\/\/[^\s"'<>]+/i.test(text)
  );
}

function parseDataTableRow(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.startsWith('|') ? trimmed.slice(1) : trimmed;
  const cleaned = inner.endsWith('|') ? inner.slice(0, -1) : inner;
  return cleaned.split('|').map((cell) => cell.trim());
}

export function extractPriorityTag(tags: readonly string[]): PriorityLevel | undefined {
  for (const tag of tags) {
    const clean = tag.toLowerCase().replace(/^@/, '');
    if ((PRIORITY_TAGS as readonly string[]).includes(clean)) {
      return clean as PriorityLevel;
    }
  }
  return undefined;
}

export function extractSliceTag(tags: readonly string[]): 'smoke' | 'sanity' | undefined {
  for (const tag of tags) {
    const clean = tag.toLowerCase().replace(/^@/, '');
    if (clean === 'smoke') return 'smoke';
    if (clean === 'sanity') return 'sanity';
  }
  return undefined;
}

export function extractTraceabilityTag(
  tags: readonly string[],
  configuredPrefix?: string
): string | undefined {
  const prefix = configuredPrefix
    ? configuredPrefix.startsWith('@')
      ? configuredPrefix
      : `@${configuredPrefix}`
    : '@ac-';
  for (const tag of tags) {
    if (tag.toLowerCase().startsWith(prefix.toLowerCase()) && tag.length > prefix.length) {
      return tag;
    }
  }
  for (const tag of tags) {
    if (/^@(?:ac|req|tc|bug|ticket)-[a-z0-9_-]+$/i.test(tag)) {
      return tag;
    }
  }
  return undefined;
}

export function parseFeatureDocument(doc: FeatureDocument): ParsedFeatureDocument {
  const lines = doc.content.split(/\r?\n/);
  let featureTitle = 'Untitled Feature';
  let featureTags: string[] = [];
  let pendingTags: string[] = [];
  const scenarios: ParsedGherkinScenario[] = [];
  let currentScenario: ParsedGherkinScenario | null = null;
  let currentStep: ParsedGherkinStep | null = null;
  let inExamples = false;
  let lastPrimaryKeyword: 'Given' | 'When' | 'Then' = 'Given';
  let seenFeature = false;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx]!;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (trimmed.startsWith('@')) {
      const rowTags = trimmed
        .split(/\s+/)
        .filter((t) => /^@[A-Za-z0-9_.:/-]+$/.test(t));
      pendingTags.push(...rowTags);
      continue;
    }

    if (/^Feature:/i.test(trimmed)) {
      seenFeature = true;
      featureTitle = trimmed.replace(/^Feature:\s*/i, '').trim() || 'Untitled Feature';
      featureTags = [...new Set(pendingTags)];
      pendingTags = [];
      continue;
    }

    const scenMatch = /^(Scenario Outline|Scenario):\s*(.*)$/i.exec(trimmed);
    if (scenMatch) {
      const kind = scenMatch[1]!.toLowerCase().includes('outline')
        ? ('Scenario Outline' as const)
        : ('Scenario' as const);
      const title = scenMatch[2]!.trim() || `Scenario ${scenarios.length + 1}`;
      const tags = [...new Set(pendingTags)];
      pendingTags = [];
      inExamples = false;
      currentStep = null;
      lastPrimaryKeyword = 'Given';
      const trace = extractTraceabilityTag(tags);
      const layer = inferLayerFromPathAndTags(doc.path, [...featureTags, ...tags]);
      const id =
        trace?.replace(/^@/, '') ??
        `${slugifyIdentifier(doc.path.replace(/\.feature$/i, ''), 'spec')}:${slugifyIdentifier(title, `s${scenarios.length + 1}`)}`;

      currentScenario = {
        id,
        title,
        kind,
        tags,
        featureTags: [...featureTags],
        featureTitle,
        featurePath: doc.path,
        layer,
        steps: [],
        line: idx + 1,
      };
      scenarios.push(currentScenario);
      continue;
    }

    if (/^Examples:/i.test(trimmed)) {
      inExamples = true;
      currentStep = null;
      if (currentScenario && !currentScenario.examples) {
        currentScenario.examples = [];
      }
      continue;
    }

    if (trimmed.startsWith('|')) {
      const cells = parseDataTableRow(trimmed);
      if (inExamples && currentScenario) {
        currentScenario.examples = currentScenario.examples ?? [];
        currentScenario.examples.push(cells);
      } else if (currentStep) {
        currentStep.dataTable = currentStep.dataTable ?? [];
        currentStep.dataTable.push(cells);
      }
      continue;
    }

    const stepMatch = /^(Given|When|Then|And|But)\s+(.+)$/i.exec(trimmed);
    if (stepMatch && currentScenario) {
      inExamples = false;
      const rawKw = stepMatch[1]!;
      const normalizedKw = (rawKw[0]!.toUpperCase() + rawKw.slice(1).toLowerCase()) as GherkinKeyword;
      if (normalizedKw === 'Given' || normalizedKw === 'When' || normalizedKw === 'Then') {
        lastPrimaryKeyword = normalizedKw;
      }
      const text = stepMatch[2]!.trim();
      const step: ParsedGherkinStep = {
        keyword: normalizedKw,
        effectiveKeyword: lastPrimaryKeyword,
        text,
        template: normalizeStepToTemplate(text),
        line: idx + 1,
      };
      currentScenario.steps.push(step);
      currentStep = step;
      continue;
    }

    if (!seenFeature && pendingTags.length > 0) {
      // Unattached prose before Feature:
      continue;
    }
  }

  const layer = inferLayerFromPathAndTags(doc.path, featureTags);
  return {
    path: doc.path,
    featureTitle,
    featureTags,
    layer,
    scenarios,
  };
}

export interface CalibrateTagsOptions {
  rawTags: readonly string[];
  layer: SpecLayer;
  manifest: QulibProductManifest;
  priorityOverride?: PriorityLevel;
  sliceOverride?: 'smoke' | 'sanity' | null;
  traceabilityFallback?: string;
  domainSlug?: string;
}

/**
 * Enforces lean, high-signal tagging:
 *   - Layer tag (`@fe`, `@be`, `@etl`, ...) lives ONCE on `Feature:`, never duplicated per scenario.
 *   - Scenarios carry at most `tagBudgetPerScenario` (default 4) tags:
 *       1. Priority (`@p0`..`@p3`)
 *       2. Optional slice (`@smoke` or `@sanity`; full regression is the entire suite)
 *       3. Traceability (`@ac-<DOMAIN>-<NNN>` or configured `traceabilityTagPrefix`)
 *       4. Required manifest tag(s) if configured and budget allows.
 */
export function formatTraceabilityTag(rawId: string, configuredPrefix?: string): string {
  const prefix = configuredPrefix
    ? configuredPrefix.startsWith('@')
      ? configuredPrefix
      : `@${configuredPrefix}`
    : '@ac-';
  const cleaned = rawId.trim().replace(/^@/, '');
  const prefixNoAt = prefix.slice(1);
  if (!cleaned) {
    return `${prefix}CORE-001`;
  }
  // Avoid double-prefixing if caller already passed "@pay-402" or "pay-402"
  if (cleaned.toLowerCase().startsWith(prefixNoAt.toLowerCase())) {
    return `@${cleaned}`;
  }
  // If no explicit custom prefix was configured and rawId already carries a standard prefix, keep it
  if (!configuredPrefix && /^(?:ac|req|tc|bug|ticket)-/i.test(cleaned)) {
    return `@${cleaned}`;
  }
  return `${prefix}${cleaned}`;
}

export function calibrateScenarioTags(opts: CalibrateTagsOptions): string[] {
  const { spec } = opts.manifest.standards;
  const budget = spec.tagBudgetPerScenario ?? 4;
  const allowedPriorities = new Set<PriorityLevel>(spec.priorityLevels ?? ['p0', 'p1', 'p2', 'p3']);

  let priority = opts.priorityOverride ?? extractPriorityTag(opts.rawTags) ?? 'p2';
  if (!allowedPriorities.has(priority)) {
    priority = spec.priorityLevels[0] ?? 'p2';
  }

  const slice =
    opts.sliceOverride === null
      ? undefined
      : opts.sliceOverride ?? extractSliceTag(opts.rawTags);

  const existingTrace = extractTraceabilityTag(opts.rawTags, spec.traceabilityTagPrefix);
  const tracePrefix = spec.traceabilityTagPrefix
    ? spec.traceabilityTagPrefix.startsWith('@')
      ? spec.traceabilityTagPrefix
      : `@${spec.traceabilityTagPrefix}`
    : '@ac-';

  const traceability =
    existingTrace ??
    (opts.traceabilityFallback
      ? formatTraceabilityTag(opts.traceabilityFallback, spec.traceabilityTagPrefix)
      : `${tracePrefix}${(opts.domainSlug ?? 'CORE').toUpperCase().replace(/[^A-Z0-9]+/g, '-')}-001`);

  const selected: string[] = [];
  const pushUnique = (tag: string | undefined): void => {
    if (!tag) return;
    const normalized = tag.startsWith('@') ? tag : `@${tag}`;
    const lower = normalized.toLowerCase();
    // Never duplicate layer tag at scenario level (lives at Feature:)
    if (LAYER_SET.has(lower.slice(1))) return;
    // Strip noisy non-signal tags
    if (NOISY_TAG_SET.has(lower)) return;
    if (selected.some((existing) => existing.toLowerCase() === lower)) return;
    if (selected.length < budget) {
      selected.push(normalized);
    }
  };

  pushUnique(`@${priority}`);
  if (slice) pushUnique(`@${slice}`);
  pushUnique(traceability);

  for (const req of spec.requiredTags) {
    pushUnique(req);
  }

  // Keep remaining non-noisy, non-layer, non-priority/slice tags only if within budget
  for (const raw of opts.rawTags) {
    const cleanLower = raw.toLowerCase();
    if (cleanLower === '@smoke' || cleanLower === '@sanity') continue;
    if ((PRIORITY_TAGS as readonly string[]).includes(cleanLower.replace(/^@/, ''))) continue;
    pushUnique(raw);
  }

  return selected.slice(0, budget);
}

export function matchCanonicalStanza(
  keyword: 'Given' | 'When' | 'Then',
  stepText: string,
  canonicalStanzas: readonly CanonicalStanza[]
): { matched?: CanonicalStanza; rewrittenText: string; dataTable?: string[][] } {
  const candidates = canonicalStanzas.filter((s) => s.keyword === keyword);
  if (candidates.length === 0) {
    return { rewrittenText: stepText };
  }

  const stepTokens = tokenizeSemanticText(stepText);
  const quotedArgs = [...stepText.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2] ?? '');

  let best: { stanza: CanonicalStanza; score: number } | null = null;
  for (const stanza of candidates) {
    const stanzaTokens = tokenizeSemanticText(stanza.pattern);
    const score = computeJaccardSimilarity(stepTokens, stanzaTokens);
    if (score >= 0.45 && (!best || score > best.score)) {
      best = { stanza, score };
    }
  }

  if (!best) {
    return { rewrittenText: stepText };
  }

  let argIdx = 0;
  const rewritten = best.stanza.pattern.replace(
    /"\{[^}]+\}"|\{[^}]+\}|<[^>]+>/g,
    (placeholder) => {
      const val = quotedArgs[argIdx];
      argIdx += 1;
      if (val !== undefined) {
        if (placeholder.startsWith('"') && placeholder.endsWith('"')) {
          return `"${val}"`;
        }
        return placeholder.startsWith('{') ? `"${val}"` : `<${placeholder.slice(1, -1)}>`;
      }
      return placeholder;
    }
  );

  let dataTable: string[][] | undefined;
  if (best.stanza.requiresDataTable && best.stanza.dataTableColumns?.length) {
    const cols = best.stanza.dataTableColumns;
    const sampleRow = cols.map((col, idx) => quotedArgs[idx] ?? `<${col}>`);
    dataTable = [cols, sampleRow];
  }

  return {
    matched: best.stanza,
    rewrittenText: rewritten,
    ...(dataTable ? { dataTable } : {}),
  };
}

const ENV_SCOPED_HEADER_TAG_RE =
  /^@(?:staging|prod|production|dev|development|qa|local|preview|uat)(?:[-_](?:only|env))?$/i;

/**
 * Trims `Feature:`-level header tag bloat down to at most 2 lean tags:
 *   1. `@<layer>` (always first, once)
 *   2. At most 1 concise domain tag — stripping environment-only tags (`@staging-only`),
 *      noisy tags (`@regression`, `@automated`, `@e2e`), priority/slice tags (`@p0..@p3`,
 *      `@smoke`, `@sanity`), duplicate layer tags, and redundant parent/compound prefixes
 *      (e.g. `@fe @meetings @meetings-in-room @deposition @staging-only` -> `@fe @deposition`).
 */
export function calibrateFeatureHeaderTags(
  featureTags: readonly string[],
  layer: SpecLayer
): string[] {
  const layerTag = `@${layer}`;
  const candidates: string[] = [];
  const seenLower = new Set<string>();

  for (const raw of featureTags) {
    const normalized = raw.startsWith('@') ? raw : `@${raw}`;
    const lower = normalized.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    if (lower === layerTag) continue;
    if (LAYER_SET.has(lower.slice(1))) continue;
    if (NOISY_TAG_SET.has(lower)) continue;
    if (ENV_SCOPED_HEADER_TAG_RE.test(lower)) continue;
    if (lower === '@smoke' || lower === '@sanity') continue;
    if ((PRIORITY_TAGS as readonly string[]).includes(lower.slice(1))) continue;
    if (/^@(?:ac|req|tc|bug|ticket)-/i.test(lower)) continue;
    candidates.push(normalized);
  }

  if (candidates.length === 0) {
    return [layerTag];
  }

  if (candidates.length === 1) {
    return [layerTag, candidates[0]!];
  }

  // Drop redundant compound/parent pairs when a distinct standalone domain tag exists
  // (e.g. [@meetings, @meetings-in-room, @deposition] -> prefer @deposition)
  const lowerCandidates = candidates.map((c) => c.toLowerCase());
  const nonCompoundGroup = candidates.filter((c, idx) => {
    const low = lowerCandidates[idx]!;
    const isParentOfAnother = lowerCandidates.some(
      (other, j) => j !== idx && (other.startsWith(`${low}-`) || other.startsWith(`${low}_`))
    );
    const isChildOfAnother = lowerCandidates.some(
      (other, j) => j !== idx && (low.startsWith(`${other}-`) || low.startsWith(`${other}_`))
    );
    return !isParentOfAnother && !isChildOfAnother;
  });

  const chosen =
    nonCompoundGroup.length > 0
      ? nonCompoundGroup[0]!
      : candidates.find((c) => !c.includes('-') && !c.includes('_')) ?? candidates[0]!;

  return [layerTag, chosen];
}

export function serializeFeatureDocument(parsed: ParsedFeatureDocument): string {
  const lines: string[] = [];
  const featureTagList = calibrateFeatureHeaderTags(parsed.featureTags, parsed.layer);

  lines.push(featureTagList.join(' '));
  lines.push(`Feature: ${parsed.featureTitle}`);

  for (const scenario of parsed.scenarios) {
    lines.push('');
    if (scenario.tags.length > 0) {
      lines.push(`  ${scenario.tags.join(' ')}`);
    }
    lines.push(`  ${scenario.kind}: ${scenario.title}`);
    for (const step of scenario.steps) {
      lines.push(`    ${step.keyword} ${step.text}`);
      if (step.dataTable && step.dataTable.length > 0) {
        for (const row of step.dataTable) {
          lines.push(`      | ${row.join(' | ')} |`);
        }
      }
    }
    if (scenario.examples && scenario.examples.length > 0) {
      lines.push('');
      lines.push('    Examples:');
      for (const row of scenario.examples) {
        lines.push(`      | ${row.join(' | ')} |`);
      }
    }
  }

  return `${lines.join('\n')}\n`;
}
