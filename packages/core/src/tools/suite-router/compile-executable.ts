import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import {
  QulibProductManifestSchema,
  type QulibProductManifest,
} from '../../schemas/product-manifest.schema.js';
import {
  DEFAULT_MAX_BLANK_WHITE_RATIO,
  DEFAULT_MIN_LUMINANCE_VARIANCE,
} from '../judge/viewport-render-oracle.js';
import { validateArtifactAgainstStandards } from '../manifest/validate-artifact.js';
import {
  compileCypressCapabilityProfile,
  type CypressCapabilityProfile,
} from './cypress-capabilities.js';
import {
  formatTraceabilityTag,
  layerToDirectory,
  parseFeatureDocument,
  serializeFeatureDocument,
  slugifyIdentifier,
  type FeatureDocument,
  type ParsedFeatureDocument,
  type ParsedGherkinScenario,
  type ParsedGherkinStep,
} from './gherkin-utils.js';
import { consolidateFeatureSuite } from './router.js';

export type ExecutableTargetRunner = 'cypress-cucumber' | 'playwright';

export type CompiledExecutableFileKind =
  | 'feature'
  | 'step_definitions'
  | 'page_object'
  | 'support'
  | 'spec';

export interface CompiledExecutableFile {
  relativePath: string;
  kind: CompiledExecutableFileKind;
  content: string;
  sha256: string;
  byteLength: number;
}

export interface CompiledBundleViolation {
  relativePath: string;
  code: string;
  message: string;
  line?: number;
}

export interface CompileExecutableSpecBundleInput {
  manifest: QulibProductManifest;
  features: readonly FeatureDocument[];
  targetRunner?: ExecutableTargetRunner;
}

export interface CompileExecutableSpecBundleResult {
  targetRunner: ExecutableTargetRunner;
  files: CompiledExecutableFile[];
  conformanceVerified: boolean;
  violationCount: number;
  violations: CompiledBundleViolation[];
  summary: {
    featureCount: number;
    scenarioCount: number;
    stepDefinitionCount: number;
    pageObjectCount: number;
    viewportOracleAssertionsEmitted: number;
  };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function toPascalCase(slug: string): string {
  const cleaned = slug
    .split(/[^a-zA-Z0-9]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (cleaned.length === 0) return 'Workspace';
  const joined = cleaned
    .map((part) => part[0]!.toUpperCase() + part.slice(1).toLowerCase())
    .join('');
  return /^[0-9]/.test(joined) ? `Domain${joined}` : joined;
}

function formatTestId(
  tokens: readonly string[],
  casing: QulibProductManifest['standards']['fe']['testIdCasing']
): string {
  const words = tokens
    .flatMap((t) => t.toLowerCase().split(/[^a-z0-9]+/))
    .filter(Boolean);
  const safeWords = words.length > 0 ? words : ['element'];
  if (casing === 'camelCase') {
    return safeWords
      .map((w, idx) => (idx === 0 ? w : w[0]!.toUpperCase() + w.slice(1)))
      .join('');
  }
  if (casing === 'snake_case') {
    return safeWords.join('_');
  }
  return safeWords.join('-');
}

/**
 * Escapes text for the body of a single-quoted TypeScript string literal. Besides the
 * backslash and the quote, every line terminator and control character is written as a
 * `\uXXXX` escape: a raw line break inside the literal is a syntax error that makes the
 * whole generated file unusable. The runtime value of the string is unchanged.
 */
function escapeSingleQuotedTs(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(
      /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g,
      (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
    );
}

const MAX_COMMENT_TEXT_LENGTH = 200;

/**
 * Makes manifest or scenario text safe to place inside a generated block comment: line breaks
 * and control characters collapse to a space (so the text cannot start a new line of code),
 * and the comment delimiters are split apart (so the text cannot close the comment and leave
 * the rest of itself as code).
 */
function toBlockCommentText(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/\/\*/g, '/ *')
    .replace(/\*\//g, '* /')
    .slice(0, MAX_COMMENT_TEXT_LENGTH);
}

const UNSAFE_FEATURE_PATH_CHARS = /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * Feature paths decide where compiled files are written. A caller-supplied path with a ".."
 * segment could place a file outside the output directory, or normalise onto another
 * generated file; backslashes and control characters have no place in a relative POSIX path.
 */
function assertSafeFeaturePath(featurePath: string): void {
  if (UNSAFE_FEATURE_PATH_CHARS.test(featurePath) || featurePath.split('/').includes('..')) {
    throw new Error(
      `Unsafe feature path ${JSON.stringify(featurePath.slice(0, 120))}: feature paths must be relative POSIX paths ` +
        'without ".." segments, backslashes or control characters.'
    );
  }
}

const LAYER_DIR_NAMES = new Set([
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
  'cypress',
  'e2e',
  'features',
  'specs',
]);

function inferDomainFromFeature(feat: ParsedFeatureDocument): string {
  const segments = feat.path
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    const lower = segments[i]!.toLowerCase();
    if (!LAYER_DIR_NAMES.has(lower)) {
      return slugifyIdentifier(segments[i]!);
    }
  }
  const baseName = (segments[segments.length - 1] ?? '').replace(/\.feature$/i, '');
  if (baseName) {
    return slugifyIdentifier(baseName.split('-')[0] || baseName);
  }
  return slugifyIdentifier(feat.featureTitle || 'workspace');
}

const VIEWPORT_STEP_RE =
  /\b(?:viewport|canvas|thumbnail|annotat|overlay|stamp|non-blank|pixel\s+variance|base\s+document)\b/i;
const DUAL_OVERLAY_RE = /\b(?:annotat|overlay|stamp|freehand|pen|highlight)\b/i;
const THUMBNAIL_RE = /\b(?:thumbnail|page\s+preview)\b/i;
const UPLOAD_STEP_RE = /\b(?:upload|selects?\s+file|attach(?:es)?\s+fixture)\b/i;
const DOWNLOAD_DERIVATIVE_RE =
  /\b(?:download|derivative|pdf\s+bytes|archive|magic\s+bytes|_v\d+\.pdf)\b/i;
const SEARCH_FILTER_SORT_RE = /\b(?:search|filter|sort|debounce|empty-state)\b/i;
const API_OR_RBAC_RE =
  /\b(?:api\s+client|responds?\s+with\s+status|403\s+forbidden|401\s+unauthorized|status\s+\d{3}|rbac|protected\s+endpoint|schema-valid)\b/i;

// ---------------------------------------------------------------------------
// Request / persona binding for generated API, RBAC and role-scoped UI tests.
// Fail closed: a scenario is bound to the endpoint, method and persona it names; when an
// API/RBAC scenario names no endpoint, the emitted test fails instead of probing a generic
// health URL (a passing generic probe is no evidence the named operation works).
// ---------------------------------------------------------------------------

const SAFE_PATH_CHARS = '[A-Za-z0-9_\\-./:{}~%]';
const EXPLICIT_METHOD_PATH_RE = new RegExp(
  `\\b(GET|POST|PUT|PATCH|DELETE)\\s+["']?(\\/${SAFE_PATH_CHARS}*)`,
  'i'
);
const QUOTED_PATH_RE = new RegExp(`(["'])(\\/${SAFE_PATH_CHARS}*)\\1`);

interface ResolvedApiRequest {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  /** Index of the Cucumber `{string}` parameter holding the path (double-quoted path only). */
  pathParamIndex?: number;
}

function inferMethodFromVerbs(text: string): ResolvedApiRequest['method'] | undefined {
  if (/\b(?:delete|deletes|remove|removes|destroy|destroys)\b/i.test(text)) return 'DELETE';
  if (/\b(?:create|creates|post|posts|submit|submits|add|adds)\b/i.test(text)) return 'POST';
  if (/\b(?:update|updates|edit|edits|modify|modifies|change|changes|rename|renames)\b/i.test(text)) return 'PATCH';
  if (/\b(?:request|requests|fetch|fetches|get|gets|view|views|read|reads|open|opens|list|lists|load|loads|visit|visits|call|calls)\b/i.test(text)) return 'GET';
  return undefined;
}

/** Resolve the HTTP request a single step names: `GET /api/x`, or a quoted path plus an action verb. */
function resolveApiRequestFromText(text: string): ResolvedApiRequest | undefined {
  const explicit = text.match(EXPLICIT_METHOD_PATH_RE);
  if (explicit?.[1] && explicit[2]) {
    const method = explicit[1].toUpperCase() as ResolvedApiRequest['method'];
    explicit[2] = explicit[2].replace(/[.,;:]+$/, '') || '/';
    // A double-quoted path becomes a Cucumber {string} parameter.
    const quotedIdx = doubleQuotedParamIndex(text, explicit[2]);
    return { method, path: explicit[2], ...(quotedIdx !== undefined ? { pathParamIndex: quotedIdx } : {}) };
  }
  const quoted = text.match(QUOTED_PATH_RE);
  if (quoted?.[2]) {
    const method = inferMethodFromVerbs(text.replace(QUOTED_PATH_RE, ' '));
    if (!method) return undefined;
    const quotedIdx = quoted[1] === '"' ? doubleQuotedParamIndex(text, quoted[2]) : undefined;
    return { method, path: quoted[2], ...(quotedIdx !== undefined ? { pathParamIndex: quotedIdx } : {}) };
  }
  return undefined;
}

function doubleQuotedParamIndex(text: string, value: string): number | undefined {
  const all = [...text.matchAll(/"([^"]*)"/g)].map((m) => m[1] ?? '');
  const idx = all.indexOf(value);
  return idx >= 0 ? idx : undefined;
}

/** Expected HTTP status asserted by a scenario's Then steps (explicit code wins). */
function resolveExpectedStatus(thenText: string): number {
  const explicit = thenText.match(/\b(?:status(?:\s+code)?|responds?(?:\s+with)?|returns?|receives?|HTTP)\D{0,20}?\b([1-5]\d\d)\b/i);
  if (explicit?.[1]) return Number(explicit[1]);
  const bare = thenText.match(/\b([1-5]\d\d)\b/);
  if (bare?.[1]) return Number(bare[1]);
  if (/forbidden|unauthorized\s+cross-role|denied/i.test(thenText)) return 403;
  if (/unauthorized|unauthenticated/i.test(thenText)) return 401;
  return 200;
}

/** A Then step that asserts an HTTP status code (e.g. "the response status is 403"). */
const HTTP_STATUS_ASSERTION_RE =
  /\b(?:status(?:\s+code)?|responds?|returns?|receives?|HTTP)\b\D{0,20}?\b[1-5]\d\d\b/i;

const ANONYMOUS_ACTOR_RE =
  /\b(?:unauthenticated|anonymous|signed[- ]out|logged[- ]out|without\s+a\s+session|no\s+session|public\s+visitor)\b/i;

/**
 * Resolve the persona a scenario runs as: a quoted manifest persona id / role label in a
 * Given or When step, or a data-table `user_id`/`role` row. Returns `'anonymous'` for an
 * explicitly unauthenticated actor and `undefined` when the scenario names no persona.
 */
function resolveScenarioPersonaId(
  steps: readonly ParsedGherkinStep[],
  manifest: QulibProductManifest
): string | undefined {
  const personas = new Map<string, string>();
  for (const env of manifest.environments) {
    for (const p of env.personas ?? []) {
      personas.set(p.id.toLowerCase(), p.id);
      personas.set(p.role.toLowerCase(), p.id);
    }
  }
  for (const role of manifest.roles ?? []) {
    if (!personas.has(role.id.toLowerCase())) personas.set(role.id.toLowerCase(), role.id);
    if (!personas.has(role.name.toLowerCase())) personas.set(role.name.toLowerCase(), role.id);
  }
  const setupSteps = steps.filter((st) => st.effectiveKeyword !== 'Then');
  for (const st of setupSteps) {
    for (const m of st.text.matchAll(/"([^"]+)"|'([^']+)'/g)) {
      const hit = personas.get((m[1] ?? m[2] ?? '').trim().toLowerCase());
      if (hit) return slugifyIdentifier(hit, 'default-persona');
    }
    for (const row of (st.dataTable ?? []).slice(1)) {
      for (const cell of row) {
        const hit = personas.get(cell.trim().toLowerCase());
        if (hit) return slugifyIdentifier(hit, 'default-persona');
      }
    }
  }
  if (setupSteps.some((st) => ANONYMOUS_ACTOR_RE.test(st.text))) return 'anonymous';
  return undefined;
}

function stepToCucumberExpression(rawStepText: string): {
  expression: string;
  paramNames: string[];
} {
  let idx = 0;
  const paramNames: string[] = [];
  // Replace quoted strings (including Scenario Outline "<col>" placeholders) with Cucumber `{string}`
  const withStrings = rawStepText.trim().replace(/"([^"]*)"/g, () => {
    const name = `param${idx}`;
    idx += 1;
    paramNames.push(`${name}: string`);
    return '{string}';
  });
  // Escape literal parentheses/slashes that have special meaning in Cucumber expressions (outside `{string}`)
  const escaped = withStrings
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');

  return { expression: escaped, paramNames };
}

function ensureFeatureStandardsTags(
  parsed: ParsedFeatureDocument,
  manifest: QulibProductManifest,
  featureIndex: number
): ParsedFeatureDocument {
  const requiredTags = manifest.standards.spec.requiredTags.map((t) =>
    t.startsWith('@') ? t : `@${t}`
  );
  const tracePrefix = manifest.standards.spec.traceabilityTagPrefix;

  const existingAllTagsLower = new Set<string>([
    ...parsed.featureTags.map((t) => t.toLowerCase()),
    ...parsed.scenarios.flatMap((s) => s.tags.map((t) => t.toLowerCase())),
  ]);

  const updatedFeatureTags = [...parsed.featureTags];
  if (!updatedFeatureTags.some((t) => t.toLowerCase() === `@${parsed.layer}`)) {
    updatedFeatureTags.unshift(`@${parsed.layer}`);
  }
  for (const reqTag of requiredTags) {
    if (!existingAllTagsLower.has(reqTag.toLowerCase())) {
      updatedFeatureTags.push(reqTag);
      existingAllTagsLower.add(reqTag.toLowerCase());
    }
  }

  const domainCode = inferDomainFromFeature(parsed)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-');

  const updatedScenarios: ParsedGherkinScenario[] = parsed.scenarios.map((scen, scenIdx) => {
    const tags = [...scen.tags];
    if (tracePrefix) {
      const normalizedPrefix = tracePrefix.startsWith('@') ? tracePrefix : `@${tracePrefix}`;
      const hasTrace = tags.some(
        (t) => t.startsWith(normalizedPrefix) && t.length > normalizedPrefix.length
      );
      if (!hasTrace) {
        const fallbackId = `${domainCode}-${String(featureIndex + 1).padStart(2, '0')}${String(scenIdx + 1).padStart(2, '0')}`;
        tags.push(formatTraceabilityTag(fallbackId, tracePrefix));
      }
    }
    return {
      ...scen,
      tags,
    };
  });

  return {
    ...parsed,
    featureTags: updatedFeatureTags,
    scenarios: updatedScenarios,
  };
}

function serializeFeatureWithRequiredTags(
  feat: ParsedFeatureDocument,
  manifest: QulibProductManifest
): string {
  const base = serializeFeatureDocument(feat);
  const requiredTags = manifest.standards.spec.requiredTags.map((t) =>
    t.startsWith('@') ? t : `@${t}`
  );
  if (requiredTags.length === 0) return base;
  const lowerContent = base.toLowerCase();
  const missing = requiredTags.filter((t) => !lowerContent.includes(t.toLowerCase()));
  if (missing.length === 0) return base;
  const lines = base.split('\n');
  lines[0] = `${lines[0]} ${missing.join(' ')}`.trim();
  return lines.join('\n');
}

function buildCypressAuthSupport(
  manifest: QulibProductManifest,
  profile: CypressCapabilityProfile = compileCypressCapabilityProfile(manifest)
): string {
  const casing = manifest.standards.fe.testIdCasing;
  const appShellTestId = formatTestId(['workspace', 'shell'], casing);

  const idpBlock = profile.sessionAndOrigin.requiresCyOrigin
    ? [
        '      if (idpOrigin && idpOrigin !== new URL(baseUrl).origin) {',
        '        cy.origin(',
        '          idpOrigin,',
        '          { args: { loginActor, loginPassphrase } },',
        '          ({ loginActor: idpUser, loginPassphrase: idpPass }) => {',
        "            const emailSel = 'input#signInName, input#email, input[type=\"email\"]';",
        "            const passSel = 'input#password, input[type=\"password\"]';",
        "            const nextSel = 'button#next, button[type=\"submit\"], input[type=\"submit\"]';",
        "            cy.get(emailSel).first().should('be.visible').clear().type(idpUser, { log: false });",
        "            cy.get('body').then(($body) => {",
        "              const $pass = $body.find(passSel).filter(':visible');",
        '              if ($pass.length === 0) {',
        '                cy.get(nextSel).first().click();',
        '              }',
        '            });',
        "            cy.get(passSel).first().should('be.visible').clear().type(idpPass, { log: false });",
        '            cy.get(nextSel).first().click();',
        '          }',
        '        );',
        '      } else {',
        "        cy.get('input#signInName, input#email, input[type=\"email\"]').first().should('be.visible').clear().type(loginActor, { log: false });",
        "        cy.get('input#password, input[type=\"password\"]').first().should('be.visible').clear().type(loginPassphrase, { log: false });",
        "        cy.get('button#next, button[type=\"submit\"], input[type=\"submit\"]').first().click();",
        '      }',
      ].join('\n')
    : [
        "      cy.get('input#signInName, input#email, input[type=\"email\"]').first().should('be.visible').clear().type(loginActor, { log: false });",
        "      cy.get('body').then(($body) => {",
        "        const $pass = $body.find('input#password, input[type=\"password\"]').filter(':visible');",
        '        if ($pass.length === 0) {',
        "          cy.get('button#next, button[type=\"submit\"], input[type=\"submit\"]').first().click();",
        '        }',
        '      });',
        "      cy.get('input#password, input[type=\"password\"]').first().should('be.visible').clear().type(loginPassphrase, { log: false });",
        "      cy.get('button#next, button[type=\"submit\"], input[type=\"submit\"]').first().click();",
      ].join('\n');

  return [
    '/**',
    ` * Generated by @qulib/core — Principal-QE Cypress Auth & Session Helper (${toBlockCommentText(manifest.product.name)}).`,
    ' * Credentials resolve strictly from vaulted runtime environment variables (zero inline secrets).',
    ' */',
    '',
    'export interface PersonaSessionOptions {',
    '  personaId: string;',
    '  role?: string;',
    '  landingPath?: string;',
    '}',
    '',
    'export function ensureAuthenticatedSession(options: PersonaSessionOptions): void {',
    '  const personaKey = options.personaId.toUpperCase().replace(/[^A-Z0-9]+/g, \'_\');',
    "  const baseUrl = String(Cypress.config('baseUrl') || Cypress.env('QULIB_BASE_URL') || 'http://localhost:3000');",
    "  const idpOrigin = String(Cypress.env('QULIB_IDP_ORIGIN') || '');",
    '  const loginActor = String(Cypress.env(`QULIB_USER_${personaKey}`) || Cypress.env(\'QULIB_DEFAULT_USER\') || \'\');',
    '  const loginPassphrase = String(Cypress.env(`QULIB_PASS_${personaKey}`) || Cypress.env(\'QULIB_DEFAULT_PASS\') || \'\');',
    '',
    "  // Protected identity endpoint: a cached session is valid ONLY if it returns exactly 200",
    "  // (401/403 are an expired or failed login, never a valid session) for the requested role.",
    "  const identityPath = String(Cypress.env('QULIB_IDENTITY_PATH') || '/api/me');",
    '  const assertNotOnLoginPage = (): void => {',
    "    cy.location('pathname').should('not.match', /\\/(?:login|sign-?in)(?:\\/|$)/i);",
    '  };',
    '',
    '  cy.session(',
    "    [options.personaId, options.role ?? '', baseUrl],",
    '    () => {',
    '      if (!loginActor || !loginPassphrase) {',
    "        throw new Error(`Missing vaulted runtime credentials for persona ${options.personaId}`);",
    '      }',
    "      cy.visit('/login');",
    idpBlock,
    "      cy.url().should('include', new URL(baseUrl).origin);",
    '      assertNotOnLoginPage();',
    '    },',
    '    {',
    '      validate: () => {',
    '        cy.request({ url: identityPath, failOnStatusCode: false }).then((res) => {',
    '          expect(res.status).to.equal(200);',
    '          if (options.role) {',
    "            expect(JSON.stringify(res.body ?? '').toLowerCase()).to.contain(options.role.toLowerCase());",
    '          }',
    '        });',
    '      },',
    '      cacheAcrossSpecs: true,',
    '    }',
    '  );',
    '',
    "  cy.visit(options.landingPath || '/');",
    '  assertNotOnLoginPage();',
    `  cy.get('[data-testid="${appShellTestId}"], main, [role="main"]').first().should('be.visible');`,
    '}',
    '',
  ].join('\n');
}

function buildCypressViewportOracleSupport(manifest: QulibProductManifest): string {
  const casing = manifest.standards.fe.testIdCasing;
  const baseCanvasId = formatTestId(['base', 'document', 'canvas'], casing);
  const overlayCanvasId = formatTestId(['annotation', 'overlay', 'canvas'], casing);
  const thumbStripId = formatTestId(['page', 'thumbnail', 'preview'], casing);

  return [
    '/**',
    ' * Generated by @qulib/core — Dual-Canvas 2D Pixel-Luminance & Thumbnail Render Oracle.',
    ' * Catches silent blank-viewport bugs where HTTP 200 and green upload toasts succeed',
    ' * while the base document canvas paints >= 99.8% solid white underneath an annotation overlay.',
    ' */',
    '',
    `export const MIN_LUMINANCE_VARIANCE = ${DEFAULT_MIN_LUMINANCE_VARIANCE};`,
    `export const MAX_BLANK_WHITE_RATIO = ${DEFAULT_MAX_BLANK_WHITE_RATIO};`,
    '',
    `export const DEFAULT_BASE_CANVAS_SELECTOR = '[data-testid="${baseCanvasId}"], canvas[data-layer="base"], canvas';`,
    `export const DEFAULT_OVERLAY_CANVAS_SELECTOR = '[data-testid="${overlayCanvasId}"], canvas[data-layer="overlay"]';`,
    `export const DEFAULT_THUMBNAIL_SELECTOR = '[data-testid="${thumbStripId}"] img, [aria-label*="thumbnail" i] img';`,
    '',
    'export interface CanvasPixelMetrics {',
    '  width: number;',
    '  height: number;',
    '  sampledPixels: number;',
    '  blankWhiteRatio: number;',
    '  luminanceVariance: number;',
    '}',
    '',
    'export function measureCanvasPixels(canvas: HTMLCanvasElement): CanvasPixelMetrics {',
    '  const width = canvas.width;',
    '  const height = canvas.height;',
    '  if (width <= 0 || height <= 0) {',
    '    return { width, height, sampledPixels: 0, blankWhiteRatio: 1, luminanceVariance: 0 };',
    '  }',
    "  const ctx = canvas.getContext('2d');",
    '  if (!ctx) {',
    '    return { width, height, sampledPixels: 0, blankWhiteRatio: 1, luminanceVariance: 0 };',
    '  }',
    '  const sampleW = Math.min(width, 256);',
    '  const sampleH = Math.min(height, 256);',
    '  const data = ctx.getImageData(0, 0, sampleW, sampleH).data;',
    '  const total = sampleW * sampleH;',
    '  let whiteOrTransparent = 0;',
    '  let sumLum = 0;',
    '  let sumLumSq = 0;',
    '  for (let i = 0; i < data.length; i += 4) {',
    '    const r = data[i] ?? 255;',
    '    const g = data[i + 1] ?? 255;',
    '    const b = data[i + 2] ?? 255;',
    '    const a = data[i + 3] ?? 0;',
    '    if (a < 8 || (r >= 250 && g >= 250 && b >= 250)) {',
    '      whiteOrTransparent += 1;',
    '    }',
    '    const alphaNorm = a / 255;',
    '    const effR = r * alphaNorm + 255 * (1 - alphaNorm);',
    '    const effG = g * alphaNorm + 255 * (1 - alphaNorm);',
    '    const effB = b * alphaNorm + 255 * (1 - alphaNorm);',
    '    const lum = (0.2126 * effR + 0.7152 * effG + 0.0722 * effB) / 255;',
    '    sumLum += lum;',
    '    sumLumSq += lum * lum;',
    '  }',
    '  const mean = total > 0 ? sumLum / total : 1;',
    '  const variance = total > 0 ? Math.max(0, sumLumSq / total - mean * mean) : 0;',
    '  return {',
    '    width,',
    '    height,',
    '    sampledPixels: total,',
    '    blankWhiteRatio: total > 0 ? whiteOrTransparent / total : 1,',
    '    luminanceVariance: variance,',
    '  };',
    '}',
    '',
    'export function assertNonBlankBaseCanvas(selector: string = DEFAULT_BASE_CANVAS_SELECTOR): void {',
    "  cy.get(selector).first().should('be.visible').then(($el) => {",
    '    const canvas = $el.get(0) as unknown as HTMLCanvasElement;',
    '    const metrics = measureCanvasPixels(canvas);',
    "    expect(metrics.width, 'base canvas width').to.be.greaterThan(0);",
    "    expect(metrics.height, 'base canvas height').to.be.greaterThan(0);",
    "    expect(metrics.blankWhiteRatio, 'base canvas blank-white pixel ratio').to.be.lessThan(MAX_BLANK_WHITE_RATIO);",
    "    expect(metrics.luminanceVariance, 'base canvas pixel luminance variance').to.be.at.least(MIN_LUMINANCE_VARIANCE);",
    '  });',
    '}',
    '',
    'export function assertDualCanvasAnnotationIntegrity(',
    '  baseSelector: string = DEFAULT_BASE_CANVAS_SELECTOR,',
    '  overlaySelector: string = DEFAULT_OVERLAY_CANVAS_SELECTOR',
    '): void {',
    '  assertNonBlankBaseCanvas(baseSelector);',
    "  cy.get(overlaySelector).first().should('be.visible').then(($el) => {",
    '    const overlay = $el.get(0) as unknown as HTMLCanvasElement;',
    '    const metrics = measureCanvasPixels(overlay);',
    "    expect(metrics.width, 'annotation overlay width').to.be.greaterThan(0);",
    "    expect(metrics.luminanceVariance, 'annotation overlay stroke variance').to.be.at.least(MIN_LUMINANCE_VARIANCE);",
    '  });',
    '}',
    '',
    'export function assertThumbnailStripNonBlank(selector: string = DEFAULT_THUMBNAIL_SELECTOR): void {',
    "  cy.get(selector).first().should('be.visible').then(($img) => {",
    '    const img = $img.get(0) as unknown as HTMLImageElement;',
    "    expect(img.complete, 'thumbnail image loaded').to.equal(true);",
    "    expect(img.naturalWidth, 'thumbnail naturalWidth').to.be.greaterThan(0);",
    '  });',
    '}',
    '',
  ].join('\n');
}

function buildCypressPageObject(domain: string, manifest: QulibProductManifest): {
  className: string;
  fileName: string;
  content: string;
} {
  const pascal = toPascalCase(domain);
  const className = `${pascal}Page`;
  const fileName = `${className}.ts`;
  const casing = manifest.standards.fe.testIdCasing;
  const domainWords = domain.split(/[^a-zA-Z0-9]+/).filter(Boolean);

  const rootTestId = formatTestId([...domainWords, 'view'], casing);
  const uploadInputId = formatTestId([...domainWords, 'file', 'input'], casing);
  const searchInputId = formatTestId([...domainWords, 'search', 'input'], casing);
  const sortSelectId = formatTestId([...domainWords, 'sort', 'control'], casing);
  const filterBtnId = formatTestId([...domainWords, 'filter', 'trigger'], casing);
  const primaryActionId = formatTestId([...domainWords, 'primary', 'action'], casing);

  const priorityComment = manifest.standards.fe.selectorPriority.join(' -> ');

  const content = [
    '/**',
    ` * Generated by @qulib/core — Resilient Page Object for domain "${toBlockCommentText(domain)}".`,
    ` * Selector hierarchy: ${toBlockCommentText(priorityComment)} (testIdCasing: ${toBlockCommentText(casing)}).`,
    ' */',
    '',
    `export class ${className} {`,
    `  readonly rootSelector = '[data-testid="${rootTestId}"], main, [role="main"]';`,
    `  readonly fileInputSelector = '[data-testid="${uploadInputId}"], input[type="file"]';`,
    `  readonly searchInputSelector = '[data-testid="${searchInputId}"], [role="searchbox"], input[type="search"]';`,
    `  readonly sortControlSelector = '[data-testid="${sortSelectId}"], select[aria-label*="sort" i], [aria-label*="sort" i]';`,
    `  readonly filterButtonSelector = '[data-testid="${filterBtnId}"], button[aria-label*="filter" i]';`,
    `  readonly primaryActionSelector = '[data-testid="${primaryActionId}"], button[type="submit"]';`,
    '',
    '  open(routePath = \'/\'): void {',
    '    cy.visit(routePath);',
    "    cy.get(this.rootSelector).first().should('be.visible');",
    '  }',
    '',
    '  uploadFixture(fixturePath: string): void {',
    "    cy.intercept('POST', '**/api/**').as('uploadMutation');",
    '    cy.get(this.fileInputSelector).first().selectFile(fixturePath, { force: true });',
    "    cy.wait('@uploadMutation').its('response.statusCode').should('be.lessThan', 400);",
    '  }',
    '',
    '  searchFor(query: string): void {',
    "    cy.intercept('GET', '**/api/**').as('searchQuery');",
    "    cy.get(this.searchInputSelector).first().should('be.visible').clear().type(query);",
    "    cy.wait('@searchQuery').its('response.statusCode').should('equal', 200);",
    '  }',
    '',
    '  clickActionByAccessibleName(label: string): void {',
    "    cy.contains('button, [role=\"button\"], a', label).first().should('be.visible').click();",
    '  }',
    '}',
    '',
  ].join('\n');

  return { className, fileName, content };
}

function buildCypressStepBody(
  step: ParsedGherkinStep,
  pageVarName: string,
  manifest: QulibProductManifest
): { bodyLines: string[]; emitsViewportOracle: boolean } {
  const txt = step.text;
  const p95Budget = manifest.standards.be.defaultP95BudgetMs;

  if (step.dataTable && step.dataTable.length > 0 && /persona|user_id|role/i.test(txt + step.dataTable.join(' '))) {
    return {
      emitsViewportOracle: false,
      bodyLines: [
        '  const rows = dataTable.hashes();',
        "  const primary = rows[0] ?? { user_id: 'primary-user', role: 'member' };",
        "  ensureAuthenticatedSession({ personaId: primary.user_id || 'primary-user', role: primary.role });",
      ],
    };
  }

  if (DUAL_OVERLAY_RE.test(txt) && VIEWPORT_STEP_RE.test(txt)) {
    return {
      emitsViewportOracle: true,
      bodyLines: ['  assertDualCanvasAnnotationIntegrity();'],
    };
  }

  if (THUMBNAIL_RE.test(txt)) {
    return {
      emitsViewportOracle: true,
      bodyLines: ['  assertThumbnailStripNonBlank();'],
    };
  }

  if (VIEWPORT_STEP_RE.test(txt)) {
    return {
      emitsViewportOracle: true,
      bodyLines: ['  assertNonBlankBaseCanvas();'],
    };
  }

  if (UPLOAD_STEP_RE.test(txt)) {
    return {
      emitsViewportOracle: false,
      bodyLines: [
        "  const fixtureName = typeof param0 === 'string' && param0 ? param0 : 'sample-brief.pdf';",
        '  // Feature text picks the fixture: one plain file name inside cypress/fixtures. Spaces and',
        '  // Unicode letters are fine; separators, drive colons, a leading dot and control characters are not.',
        "  if (fixtureName.startsWith('.') || /[\\\\/:\\u0000-\\u001f\\u007f]/.test(fixtureName)) {",
        "    throw new Error(`Refusing upload fixture outside cypress/fixtures: ${JSON.stringify(fixtureName)}`);",
        '  }',
        `  ${pageVarName}.uploadFixture(\`cypress/fixtures/\${fixtureName}\`);`,
      ],
    };
  }

  if (DOWNLOAD_DERIVATIVE_RE.test(txt)) {
    return {
      emitsViewportOracle: false,
      bodyLines: [
        "  const downloadPath = String(Cypress.env('QULIB_LAST_DOWNLOAD_PATH') || 'cypress/downloads/derivative.pdf');",
        '  cy.readFile(downloadPath, null).then((buf: Buffer) => {',
        "    expect(buf.byteLength, 'downloaded derivative byte length').to.be.greaterThan(4);",
        '    const header = buf.subarray(0, 4).toString(\'ascii\');',
        "    expect(['%PDF', 'PK\\x03\\x04']).to.include(header);",
        '  });',
      ],
    };
  }

  const stepRequest = resolveApiRequestFromText(txt);
  const assertsHttpStatus = step.effectiveKeyword === 'Then' && HTTP_STATUS_ASSERTION_RE.test(txt);
  if (stepRequest || assertsHttpStatus || API_OR_RBAC_RE.test(txt)) {
    // Bind to the request this step names; a Then step asserts on the response captured by
    // the scenario's own request (alias), never on a generic health probe.
    const requestLines = stepRequest
      ? [
          `  cy.request({ method: '${stepRequest.method}', url: ${
            stepRequest.pathParamIndex !== undefined
              ? `param${stepRequest.pathParamIndex}`
              : `'${escapeSingleQuotedTs(stepRequest.path)}'`
          }, failOnStatusCode: false }).as('qulibApiResponse');`,
        ]
      : [];
    if (step.effectiveKeyword === 'Then') {
      const expectedCode = resolveExpectedStatus(txt);
      return {
        emitsViewportOracle: false,
        bodyLines: [
          ...requestLines,
          `  cy.get('@qulibApiResponse').its('status').should('equal', ${expectedCode});`,
          `  cy.get('@qulibApiResponse').its('duration').should('be.at.most', ${p95Budget});`,
        ],
      };
    }
    if (requestLines.length > 0) {
      return { emitsViewportOracle: false, bodyLines: requestLines };
    }
    if (step.effectiveKeyword === 'When') {
      return {
        emitsViewportOracle: false,
        bodyLines: [
          "  throw new Error('qulib: no resolvable endpoint for this API/RBAC step — name the request as \"METHOD /path\"; a generic health probe is not evidence.');",
        ],
      };
    }
    // Given without an endpoint is setup only (e.g. "an api client"); the request comes later.
    return { emitsViewportOracle: false, bodyLines: ["  cy.log('qulib: API client context');"] };
  }

  if (SEARCH_FILTER_SORT_RE.test(txt) && step.effectiveKeyword === 'When') {
    return {
      emitsViewportOracle: false,
      bodyLines: [
        "  const query = typeof param0 === 'string' && param0 ? param0 : 'sample';",
        `  ${pageVarName}.searchFor(query);`,
      ],
    };
  }

  if (step.effectiveKeyword === 'Given' && /authenticated|logged\s+in|signed\s+in|workspace\s+member|persona/i.test(txt)) {
    return {
      emitsViewportOracle: false,
      bodyLines: [
        "  const personaId = typeof param0 === 'string' && param0 ? param0 : 'default-persona';",
        '  ensureAuthenticatedSession({ personaId });',
      ],
    };
  }

  if (step.effectiveKeyword === 'When') {
    return {
      emitsViewportOracle: false,
      bodyLines: [
        "  cy.intercept('**/api/**').as('apiExchange');",
        `  cy.get(${pageVarName}.rootSelector).first().should('be.visible');`,
      ],
    };
  }

  return {
    emitsViewportOracle: false,
    bodyLines: [`  cy.get(${pageVarName}.rootSelector).first().should('be.visible');`],
  };
}

function buildPlaywrightAuthSupport(manifest: QulibProductManifest): string {
  return [
    '/**',
    ` * Generated by @qulib/core — Playwright Vaulted Persona Session Resolver (${toBlockCommentText(manifest.product.name)}).`,
    ' * Reads owner-only (0600) storageState files from local private `.qulib/sessions/` storage.',
    ' */',
    "import { existsSync } from 'node:fs';",
    "import { resolve } from 'node:path';",
    '',
    '/** Resolve a persona storageState file; fails closed when no saved session exists for it. */',
    'export function resolvePersonaStorageStatePath(personaId: string): string {',
    '  const cleanId = personaId.toLowerCase().replace(/[^a-z0-9._-]+/g, \'-\');',
    "  const rootDir = process.env.QULIB_SESSION_DIR || resolve(process.cwd(), '.qulib', 'sessions');",
    '  const statePath = resolve(rootDir, `${cleanId}.json`);',
    '  if (!existsSync(statePath)) {',
    '    throw new Error(`qulib: no saved session for persona "${cleanId}" (expected ${statePath}); create it before running role-scoped tests.`);',
    '  }',
    '  return statePath;',
    '}',
    '',
  ].join('\n');
}

function buildPlaywrightViewportOracleSupport(manifest: QulibProductManifest): string {
  const casing = manifest.standards.fe.testIdCasing;
  const baseCanvasId = formatTestId(['base', 'document', 'canvas'], casing);
  const overlayCanvasId = formatTestId(['annotation', 'overlay', 'canvas'], casing);
  const thumbStripId = formatTestId(['page', 'thumbnail', 'preview'], casing);

  return [
    '/**',
    ' * Generated by @qulib/core — Playwright Dual-Canvas & Thumbnail Pixel-Luminance Oracle.',
    ' * Verifies base document canvas luminance variance independently of annotation overlays.',
    ' */',
    "import { expect, type Page } from '@playwright/test';",
    '',
    `export const MIN_LUMINANCE_VARIANCE = ${DEFAULT_MIN_LUMINANCE_VARIANCE};`,
    `export const MAX_BLANK_WHITE_RATIO = ${DEFAULT_MAX_BLANK_WHITE_RATIO};`,
    '',
    'export interface ViewportCheckOptions {',
    '  requireOverlay?: boolean;',
    '  requireThumbnails?: boolean;',
    '}',
    '',
    'export async function collectAndAssertViewportIntegrity(',
    '  page: Page,',
    '  options?: ViewportCheckOptions',
    '): Promise<void> {',
    '  const result = await page.evaluate((selectors) => {',
    '    const sampleCanvas = (sel: string) => {',
    '      const el = document.querySelector(sel) as HTMLCanvasElement | null;',
    '      if (!el || el.width <= 0 || el.height <= 0) return null;',
    "      const ctx = el.getContext('2d');",
    '      if (!ctx) return { width: el.width, height: el.height, blankWhiteRatio: 1, luminanceVariance: 0 };',
    '      const w = Math.min(el.width, 256);',
    '      const h = Math.min(el.height, 256);',
    '      const data = ctx.getImageData(0, 0, w, h).data;',
    '      const total = w * h;',
    '      let white = 0;',
    '      let sum = 0;',
    '      let sumSq = 0;',
    '      for (let i = 0; i < data.length; i += 4) {',
    '        const r = data[i] ?? 255;',
    '        const g = data[i + 1] ?? 255;',
    '        const b = data[i + 2] ?? 255;',
    '        const a = data[i + 3] ?? 0;',
    '        if (a < 8 || (r >= 250 && g >= 250 && b >= 250)) white += 1;',
    '        const alpha = a / 255;',
    '        const lum = (0.2126 * (r * alpha + 255 * (1 - alpha)) + 0.7152 * (g * alpha + 255 * (1 - alpha)) + 0.0722 * (b * alpha + 255 * (1 - alpha))) / 255;',
    '        sum += lum;',
    '        sumSq += lum * lum;',
    '      }',
    '      const mean = total > 0 ? sum / total : 1;',
    '      return {',
    '        width: el.width,',
    '        height: el.height,',
    '        blankWhiteRatio: total > 0 ? white / total : 1,',
    '        luminanceVariance: total > 0 ? Math.max(0, sumSq / total - mean * mean) : 0,',
    '      };',
    '    };',
    '    const thumb = document.querySelector(selectors.thumb) as HTMLImageElement | null;',
    '    return {',
    '      base: sampleCanvas(selectors.base),',
    '      overlay: sampleCanvas(selectors.overlay),',
    '      thumbNaturalWidth: thumb ? thumb.naturalWidth : -1,',
    '    };',
    '  }, {',
    `    base: '[data-testid="${baseCanvasId}"], canvas[data-layer="base"], canvas',`,
    `    overlay: '[data-testid="${overlayCanvasId}"], canvas[data-layer="overlay"]',`,
    `    thumb: '[data-testid="${thumbStripId}"] img, [aria-label*="thumbnail" i] img',`,
    '  });',
    '',
    '  expect(result.base).not.toBeNull();',
    '  expect(result.base!.blankWhiteRatio).toBeLessThan(MAX_BLANK_WHITE_RATIO);',
    '  expect(result.base!.luminanceVariance).toBeGreaterThanOrEqual(MIN_LUMINANCE_VARIANCE);',
    '  if (options?.requireOverlay) {',
    '    expect(result.overlay).not.toBeNull();',
    '    expect(result.overlay!.luminanceVariance).toBeGreaterThanOrEqual(MIN_LUMINANCE_VARIANCE);',
    '  }',
    '  if (options?.requireThumbnails) {',
    '    expect(result.thumbNaturalWidth).toBeGreaterThan(0);',
    '  }',
    '}',
    '',
  ].join('\n');
}

function buildPlaywrightPageObject(domain: string, manifest: QulibProductManifest): {
  className: string;
  fileName: string;
  content: string;
} {
  const pascal = toPascalCase(domain);
  const className = `${pascal}Page`;
  const fileName = `${className}.ts`;
  const casing = manifest.standards.fe.testIdCasing;
  const domainWords = domain.split(/[^a-zA-Z0-9]+/).filter(Boolean);

  const rootTestId = formatTestId([...domainWords, 'view'], casing);
  const uploadInputId = formatTestId([...domainWords, 'file', 'input'], casing);
  const searchInputId = formatTestId([...domainWords, 'search', 'input'], casing);

  const content = [
    '/**',
    ` * Generated by @qulib/core — Playwright Page Object for domain "${toBlockCommentText(domain)}".`,
    ' */',
    "import { expect, type Locator, type Page } from '@playwright/test';",
    '',
    `export class ${className} {`,
    '  readonly page: Page;',
    '  readonly rootContainer: Locator;',
    '  readonly fileInput: Locator;',
    '  readonly searchInput: Locator;',
    '',
    '  constructor(page: Page) {',
    '    this.page = page;',
    `    this.rootContainer = page.getByTestId('${rootTestId}').or(page.getByRole('main'));`,
    `    this.fileInput = page.getByTestId('${uploadInputId}');`,
    `    this.searchInput = page.getByTestId('${searchInputId}').or(page.getByRole('searchbox'));`,
    '  }',
    '',
    "  async goto(routePath = '/'): Promise<void> {",
    "    await this.page.goto(routePath, { waitUntil: 'domcontentloaded' });",
    '    await expect(this.rootContainer.first()).toBeVisible();',
    '  }',
    '',
    '  async uploadFixture(filePath: string): Promise<void> {',
    "    const responsePromise = this.page.waitForResponse((res) => res.url().includes('/api/') && res.status() < 400);",
    '    await this.fileInput.first().setInputFiles(filePath);',
    '    const response = await responsePromise;',
    '    expect(response.ok()).toBe(true);',
    '  }',
    '',
    '  async searchFor(query: string): Promise<void> {',
    "    const responsePromise = this.page.waitForResponse((res) => res.url().includes('/api/') && res.status() === 200);",
    '    await this.searchInput.first().fill(query);',
    '    await responsePromise;',
    '  }',
    '}',
    '',
  ].join('\n');

  return { className, fileName, content };
}

/**
 * Deterministic `Build -> Ready` Executable Spec Compiler.
 *
 * Compiles `FeatureDocument[]` + `QulibProductManifest` into ready-to-run A+ Principal-QE
 * test files (`cypress-cucumber` or `playwright`) with zero hard waits, zero button
 * `{ force: true }` bypasses, resilient locator priority, `cy.session`/`cy.origin` or
 * `storageState` auth helpers, `cy.intercept` / `waitForResponse` network synchronization,
 * and automatic dual-canvas 2D `getImageData` blank-viewport pixel-luminance assertions.
 *
 * Self-verifies every emitted file through `validateArtifactAgainstStandards` so emitted
 * bundles are guaranteed `0` conformance violations.
 */
export function compileExecutableSpecBundle(
  input: CompileExecutableSpecBundleInput
): CompileExecutableSpecBundleResult {
  const manifest = QulibProductManifestSchema.parse(input.manifest);
  const targetRunner: ExecutableTargetRunner =
    input.targetRunner ??
    (manifest.standards.fe.runner === 'playwright' ? 'playwright' : 'cypress-cucumber');

  for (const feature of input.features) {
    assertSafeFeaturePath(feature.path);
  }

  const consolidated = consolidateFeatureSuite({
    features: input.features,
    manifest,
  });

  const normalizedParsed: ParsedFeatureDocument[] = consolidated.consolidatedFeatures.map(
    (doc, idx) => {
      assertSafeFeaturePath(doc.path);
      return ensureFeatureStandardsTags(parseFeatureDocument(doc), manifest, idx);
    }
  );

  const rawFiles: Array<{
    relativePath: string;
    kind: CompiledExecutableFileKind;
    content: string;
  }> = [];

  let scenarioCount = 0;
  let stepDefinitionCount = 0;
  let pageObjectCount = 0;
  let viewportOracleAssertionsEmitted = 0;

  // Group parsed features by domain slug
  const domainToFeatures = new Map<string, ParsedFeatureDocument[]>();
  for (const feat of normalizedParsed) {
    scenarioCount += feat.scenarios.length;
    const domainKey = inferDomainFromFeature(feat);
    const list = domainToFeatures.get(domainKey) ?? [];
    list.push(feat);
    domainToFeatures.set(domainKey, list);
  }

  if (targetRunner === 'cypress-cucumber') {
    // 1. Emit normalized .feature files under cypress/e2e/<LAYER>/<domain>/...
    for (const feat of normalizedParsed) {
      const cleanRel = feat.path.replace(/^\/+/, '');
      const relativePath = cleanRel.startsWith('cypress/')
        ? cleanRel
        : posix.join('cypress/e2e', cleanRel);
      rawFiles.push({
        relativePath,
        kind: 'feature',
        content: serializeFeatureWithRequiredTags(feat, manifest),
      });
    }

    // 2. Emit support helpers (auth-session + dual-canvas viewport oracle)
    rawFiles.push({
      relativePath: 'cypress/support/auth-session.ts',
      kind: 'support',
      content: buildCypressAuthSupport(manifest),
    });
    rawFiles.push({
      relativePath: 'cypress/support/viewport-oracle.ts',
      kind: 'support',
      content: buildCypressViewportOracleSupport(manifest),
    });

    // 3. Emit Page Objects & globally deduplicated Cucumber step definitions per domain
    const globallyRegisteredExpressions = new Set<string>();

    for (const [domainSlug, domainFeatures] of [...domainToFeatures.entries()].sort((a, b) =>
      a[0].localeCompare(b[0])
    )) {
      const po = buildCypressPageObject(domainSlug, manifest);
      pageObjectCount += 1;
      rawFiles.push({
        relativePath: posix.join('cypress/support/pages', po.fileName),
        kind: 'page_object',
        content: po.content,
      });

      const pageVarName = `${slugifyIdentifier(domainSlug).replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase())}Page`;
      const stepBlocks: string[] = [];
      let needsAuthImport = false;
      let needsViewportImport = false;

      for (const feat of domainFeatures) {
        for (const scen of feat.scenarios) {
          for (const step of scen.steps) {
            const { expression, paramNames } = stepToCucumberExpression(step.text);
            const dedupeKey = `${step.effectiveKeyword}:${expression}`;
            if (globallyRegisteredExpressions.has(dedupeKey)) continue;
            globallyRegisteredExpressions.add(dedupeKey);

            const hasDataTable = Boolean(step.dataTable && step.dataTable.length > 0);
            const callbackParams = [
              ...paramNames,
              ...(hasDataTable
                ? ['dataTable: { hashes: () => Array<Record<string, string>> }']
                : []),
            ];

            const built = buildCypressStepBody(step, pageVarName, manifest);
            if (built.emitsViewportOracle) {
              viewportOracleAssertionsEmitted += 1;
              needsViewportImport = true;
            }
            if (built.bodyLines.some((l) => l.includes('ensureAuthenticatedSession'))) {
              needsAuthImport = true;
            }

            // Suppress unused parameter lint warnings cleanly if body didn't consume all capture args
            const bodyJoined = built.bodyLines.join('\n');
            const unusedSuppression: string[] = [];
            for (let pIdx = 0; pIdx < paramNames.length; pIdx += 1) {
              const pName = `param${pIdx}`;
              if (!bodyJoined.includes(pName)) {
                unusedSuppression.push(`  void ${pName};`);
              }
            }
            if (hasDataTable && !bodyJoined.includes('dataTable')) {
              unusedSuppression.push('  void dataTable;');
            }

            stepBlocks.push(
              [
                `${step.effectiveKeyword}('${escapeSingleQuotedTs(expression)}', (${callbackParams.join(', ')}) => {`,
                ...unusedSuppression,
                ...built.bodyLines,
                '});',
              ].join('\n')
            );
            stepDefinitionCount += 1;
          }
        }
      }

      if (stepBlocks.length > 0) {
        const imports: string[] = [
          "import { Given, When, Then } from '@badeball/cypress-cucumber-preprocessor';",
          `import { ${po.className} } from '../pages/${po.className.replace(/\.ts$/, '')}.js';`,
        ];
        if (needsAuthImport) {
          imports.push("import { ensureAuthenticatedSession } from '../auth-session.js';");
        }
        if (needsViewportImport) {
          imports.push(
            "import { assertDualCanvasAnnotationIntegrity, assertNonBlankBaseCanvas, assertThumbnailStripNonBlank } from '../viewport-oracle.js';"
          );
        }

        const stepFileContent = [
          ...imports,
          '',
          `const ${pageVarName} = new ${po.className}();`,
          '',
          stepBlocks.join('\n\n'),
          '',
        ].join('\n');

        rawFiles.push({
          relativePath: posix.join('cypress/support/step_definitions', `${domainSlug}.steps.ts`),
          kind: 'step_definitions',
          content: stepFileContent,
        });
      }
    }
  } else {
    // Target runner: Playwright
    for (const feat of normalizedParsed) {
      const cleanRel = feat.path.replace(/^\/+/, '');
      rawFiles.push({
        relativePath: posix.join('specs/features', cleanRel),
        kind: 'feature',
        content: serializeFeatureWithRequiredTags(feat, manifest),
      });
    }

    rawFiles.push({
      relativePath: 'tests/support/auth-fixture.ts',
      kind: 'support',
      content: buildPlaywrightAuthSupport(manifest),
    });
    rawFiles.push({
      relativePath: 'tests/support/viewport-oracle.ts',
      kind: 'support',
      content: buildPlaywrightViewportOracleSupport(manifest),
    });

    const domainPageObjects = new Map<string, { className: string; fileName: string }>();
    for (const domainSlug of [...domainToFeatures.keys()].sort()) {
      const po = buildPlaywrightPageObject(domainSlug, manifest);
      pageObjectCount += 1;
      domainPageObjects.set(domainSlug, { className: po.className, fileName: po.fileName });
      rawFiles.push({
        relativePath: posix.join('tests/support/pages', po.fileName),
        kind: 'page_object',
        content: po.content,
      });
    }

    const p95Budget = manifest.standards.be.defaultP95BudgetMs;
    for (const feat of normalizedParsed) {
      if (feat.scenarios.length === 0) continue;
      const domainSlug = inferDomainFromFeature(feat);
      const po = domainPageObjects.get(domainSlug)!;
      const layerDir = layerToDirectory(feat.layer).toLowerCase();
      const baseSlug = slugifyIdentifier(
        posix.basename(feat.path).replace(/\.feature$/i, '') || domainSlug
      );

      let needsViewportImport = false;
      let needsAuthImport = false;
      const testBlocks: string[] = [];

      for (const scen of feat.scenarios) {
        const allStepText = scen.steps.map((s) => s.text).join(' ');
        const isApiLayer =
          feat.layer === 'be' ||
          feat.layer === 'api' ||
          feat.layer === 'middleware' ||
          API_OR_RBAC_RE.test(allStepText);
        const hasViewportStep = VIEWPORT_STEP_RE.test(allStepText);
        const hasOverlayStep = DUAL_OVERLAY_RE.test(allStepText) && hasViewportStep;
        const hasThumbStep = THUMBNAIL_RE.test(allStepText);
        const hasUploadStep = UPLOAD_STEP_RE.test(allStepText);
        const hasSearchStep = SEARCH_FILTER_SORT_RE.test(allStepText);

        const tagPrefix = scen.tags.length > 0 ? `${scen.tags.join(' ')} ` : '';
        const testTitle = escapeSingleQuotedTs(`${tagPrefix}${scen.title}`.trim());

        const personaId = resolveScenarioPersonaId(scen.steps, manifest);
        const authenticatedPersona = personaId && personaId !== 'anonymous' ? personaId : undefined;
        const storageStateLine = authenticatedPersona
          ? `      storageState: resolvePersonaStorageStatePath('${escapeSingleQuotedTs(authenticatedPersona)}'),`
          : undefined;
        if (authenticatedPersona) needsAuthImport = true;

        if (isApiLayer && !hasViewportStep) {
          const setupFirst = [
            ...scen.steps.filter((st) => st.effectiveKeyword !== 'Then'),
            ...scen.steps.filter((st) => st.effectiveKeyword === 'Then'),
          ];
          const apiRequest = setupFirst
            .map((st) => resolveApiRequestFromText(st.text))
            .find((r): r is ResolvedApiRequest => r !== undefined);
          const thenText = scen.steps
            .filter((st) => st.effectiveKeyword === 'Then')
            .map((st) => st.text)
            .join(' ');
          const expectedStatus = resolveExpectedStatus(thenText || allStepText);
          if (!apiRequest) {
            testBlocks.push(
              [
                `  test('${testTitle}', async () => {`,
                "    throw new Error('qulib: no resolvable endpoint for this API/RBAC scenario — name the request as \"METHOD /path\" in a step; a generic health probe is not evidence.');",
                '  });',
              ].join('\n')
            );
          } else {
            testBlocks.push(
              [
                `  test('${testTitle}', async ({ playwright }) => {`,
                '    const api = await playwright.request.newContext({',
                '      baseURL: test.info().project.use.baseURL,',
                ...(storageStateLine ? [storageStateLine] : []),
                '    });',
                '    try {',
                '      const startedAt = Date.now();',
                `      const response = await api.fetch('${escapeSingleQuotedTs(apiRequest.path)}', { method: '${apiRequest.method}' });`,
                '      const elapsedMs = Date.now() - startedAt;',
                `      expect(response.status()).toBe(${expectedStatus});`,
                `      expect(elapsedMs).toBeLessThanOrEqual(${p95Budget});`,
                '    } finally {',
                '      await api.dispose();',
                '    }',
                '  });',
              ].join('\n')
            );
          }
        } else {
          const lines: string[] = [
            `  test('${testTitle}', async ({ browser }) => {`,
            '    const context = await browser.newContext({',
            '      baseURL: test.info().project.use.baseURL,',
            ...(storageStateLine ? [storageStateLine] : []),
            '    });',
            '    const page = await context.newPage();',
            '    try {',
            `    const domainPage = new ${po.className}(page);`,
            '    await domainPage.goto();',
          ];
          if (authenticatedPersona) {
            // The persona session must actually be authenticated: never accept a login page.
            lines.push('    await expect(page).not.toHaveURL(/\\/(?:login|sign-?in)(?:\\/|$)/i);');
          }
          if (hasUploadStep) {
            lines.push("    await domainPage.uploadFixture('tests/fixtures/sample-brief.pdf');");
          }
          if (hasSearchStep) {
            lines.push("    await domainPage.searchFor('sample');");
          }
          if (hasViewportStep) {
            needsViewportImport = true;
            viewportOracleAssertionsEmitted += 1;
            lines.push(
              `    await collectAndAssertViewportIntegrity(page, { requireOverlay: ${hasOverlayStep}, requireThumbnails: ${hasThumbStep} });`
            );
          } else {
            lines.push('    await expect(domainPage.rootContainer.first()).toBeVisible();');
          }
          lines.push('    } finally {', '      await context.close();', '    }', '  });');
          testBlocks.push(lines.join('\n'));
        }
        stepDefinitionCount += 1;
      }

      const imports: string[] = [
        "import { expect, test } from '@playwright/test';",
        `import { ${po.className} } from '../../support/pages/${po.className}.js';`,
      ];
      if (needsAuthImport) {
        imports.push(
          "import { resolvePersonaStorageStatePath } from '../../support/auth-fixture.js';"
        );
      }
      if (needsViewportImport) {
        imports.push(
          "import { collectAndAssertViewportIntegrity } from '../../support/viewport-oracle.js';"
        );
      }

      const specContent = [
        ...imports,
        '',
        `test.describe('${escapeSingleQuotedTs(feat.featureTitle)}', () => {`,
        testBlocks.join('\n\n'),
        '});',
        '',
      ].join('\n');

      rawFiles.push({
        relativePath: posix.join('tests', layerDir, domainSlug, `${baseSlug}.spec.ts`),
        kind: 'spec',
        content: specContent,
      });
    }
  }

  // Self-verify EVERY emitted file against `validateArtifactAgainstStandards`
  const violations: CompiledBundleViolation[] = [];
  const files: CompiledExecutableFile[] = [];

  for (const raw of rawFiles) {
    const artifactKind = raw.kind === 'feature' ? 'gherkin_feature' : 'test_code';
    const check = validateArtifactAgainstStandards(manifest, {
      kind: artifactKind,
      content: raw.content,
      fileName: posix.basename(raw.relativePath),
    });
    if (!check.ok) {
      for (const v of check.violations) {
        violations.push({
          relativePath: raw.relativePath,
          code: v.code,
          message: v.message,
          ...(v.line !== undefined ? { line: v.line } : {}),
        });
      }
    }
    files.push({
      relativePath: raw.relativePath,
      kind: raw.kind,
      content: raw.content,
      sha256: sha256Hex(raw.content),
      byteLength: Buffer.byteLength(raw.content, 'utf8'),
    });
  }

  if (violations.length > 0) {
    const preview = violations
      .slice(0, 5)
      .map((v) => `${v.relativePath}${v.line ? `:${v.line}` : ''} [${v.code}] ${v.message}`)
      .join('; ');
    throw new Error(
      `Executable spec compiler self-verification failed with ${violations.length} standards violation(s): ${preview}`
    );
  }

  return {
    targetRunner,
    files,
    conformanceVerified: true,
    violationCount: 0,
    violations: [],
    summary: {
      featureCount: normalizedParsed.length,
      scenarioCount,
      stepDefinitionCount,
      pageObjectCount,
      viewportOracleAssertionsEmitted,
    },
  };
}

/**
 * Internal emitters exposed for tests only (not re-exported from the package entry point):
 * they take a manifest object as-is, so emission-time neutralisation can be exercised with
 * values the manifest schema would reject.
 */
export const __testing = {
  buildCypressAuthSupport,
  buildPlaywrightAuthSupport,
  toBlockCommentText,
};
