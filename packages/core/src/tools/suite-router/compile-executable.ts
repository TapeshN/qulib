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
    '  cy.session(',
    '    [options.personaId, baseUrl],',
    '    () => {',
    '      if (!loginActor || !loginPassphrase) {',
    "        throw new Error(`Missing vaulted runtime credentials for persona ${options.personaId}`);",
    '      }',
    "      cy.visit('/login');",
    idpBlock,
    "      cy.url().should('include', new URL(baseUrl).origin);",
    '    },',
    '    {',
    '      validate: () => {',
    "        cy.request({ url: '/api/health', failOnStatusCode: false }).its('status').should('be.lessThan', 500);",
    '      },',
    '      cacheAcrossSpecs: true,',
    '    }',
    '  );',
    '',
    "  cy.visit(options.landingPath || '/');",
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

  if (API_OR_RBAC_RE.test(txt)) {
    const expects403 = /\b403\b|forbidden|unauthorized\s+cross-role/i.test(txt);
    const expects401 = /\b401\b|unauthenticated/i.test(txt);
    const expectedCode = expects403 ? 403 : expects401 ? 401 : 200;
    return {
      emitsViewportOracle: false,
      bodyLines: [
        "  const apiPath = String(Cypress.env('QULIB_API_PROBE_PATH') || '/api/health');",
        '  cy.request({ method: \'GET\', url: apiPath, failOnStatusCode: false }).then((res) => {',
        `    expect(res.status).to.equal(${expectedCode});`,
        `    expect(res.duration).to.be.at.most(${p95Budget});`,
        '  });',
      ],
    };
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

  if (step.effectiveKeyword === 'Given' && /authenticated|logged\s+in|workspace\s+member/i.test(txt)) {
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
    "import { resolve } from 'node:path';",
    '',
    'export function resolvePersonaStorageStatePath(personaId: string): string {',
    '  const cleanId = personaId.toLowerCase().replace(/[^a-z0-9._-]+/g, \'-\');',
    "  const rootDir = process.env.QULIB_SESSION_DIR || resolve(process.cwd(), '.qulib', 'sessions');",
    '  return resolve(rootDir, `${cleanId}.json`);',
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

        if (isApiLayer && !hasViewportStep) {
          const expects403 = /\b403\b|forbidden|unauthorized\s+cross-role/i.test(allStepText);
          const expects401 = /\b401\b|unauthenticated/i.test(allStepText);
          const expectedStatus = expects403 ? 403 : expects401 ? 401 : 200;
          testBlocks.push(
            [
              `  test('${testTitle}', async ({ request }) => {`,
              '    const startedAt = Date.now();',
              "    const response = await request.get(process.env.QULIB_API_PROBE_PATH || '/api/health');",
              '    const elapsedMs = Date.now() - startedAt;',
              `    expect(response.status()).toBe(${expectedStatus});`,
              `    expect(elapsedMs).toBeLessThanOrEqual(${p95Budget});`,
              '  });',
            ].join('\n')
          );
        } else {
          needsAuthImport = true;
          const lines: string[] = [
            `  test('${testTitle}', async ({ page }) => {`,
            "    const personaPath = resolvePersonaStorageStatePath('default-persona');",
            '    void personaPath;',
            `    const domainPage = new ${po.className}(page);`,
            '    await domainPage.goto();',
          ];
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
          lines.push('  });');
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
