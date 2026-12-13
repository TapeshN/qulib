import {
  QulibProductManifestSchema,
  type QulibProductManifest,
} from '../../schemas/product-manifest.schema.js';
import { HEADLESS_WEBRTC_FAKE_MEDIA_ARGS } from '../explorers/browser.js';
import type { DetectedUiArchetype } from './ui-archetypes.js';

export interface CypressCapabilityProfile {
  runner: QulibProductManifest['standards']['fe']['runner'];
  applicable: boolean;
  sessionAndOrigin: {
    sessionCachePattern: string;
    requiresCyOrigin: boolean;
    authStrategiesDetected: string[];
    cyOriginGuidance: string;
  };
  networkInterception: {
    aliasWaitPattern: string;
    requireJsonSchemaValidation: boolean;
    p95BudgetMs: number;
    faultAndLatencyStubbing: string[];
  };
  fastStateSeeding: {
    pattern: string;
    guidance: string;
  };
  selectorPolicy: {
    priority: readonly string[];
    testIdCasing: QulibProductManifest['standards']['fe']['testIdCasing'];
    pattern: QulibProductManifest['standards']['fe']['pattern'];
    guidance: string;
  };
  binaryFilesClockAndCanvas: {
    uploadCommand: string;
    downloadMagicByteChecks: Array<{ format: string; magicHex: string; signatureLabel: string }>;
    clockGuidance: string;
    canvasRenderOracleGuidance: string;
  };
  browserLaunchNodeEvents: {
    injectFakeMediaArgs: boolean;
    chromiumArgs: readonly string[];
    hookSnippet: string;
  };
  compactCapsuleBlock: string;
}

export interface CompileCypressCapabilityProfileOptions {
  crawledArchetypes?: readonly DetectedUiArchetype[];
  enableMediaStreamFlags?: boolean;
}

/**
 * Compiles a Principal-QE Cypress Capability Blueprint tailored to a validated
 * `QulibProductManifest`, covering `cy.session` + `cy.origin` (OIDC/B2C),
 * `cy.intercept` + `cy.wait('@alias')` contract & fault stubbing, `cy.request`/`cy.task`
 * seeding, `cy.selectFile` + `cy.readFile(null)` magic bytes + `cy.clock`/`cy.tick` +
 * 2D `<canvas>` `getImageData` ink-ratio checks, and `before:browser:launch` fake-media
 * Chromium flags.
 *
 * Deterministic, zero-LLM, and zero network egress.
 */
export function compileCypressCapabilityProfile(
  manifest: QulibProductManifest,
  options?: CompileCypressCapabilityProfileOptions
): CypressCapabilityProfile {
  const validated = QulibProductManifestSchema.parse(manifest);
  const runner = validated.standards.fe.runner;
  const applicable = runner === 'cypress-cucumber' || runner === 'cypress-e2e';

  const authStrategiesDetected = [
    ...new Set(
      validated.environments
        .map((e) => e.authStrategy)
        .filter((s): s is NonNullable<typeof s> => Boolean(s))
    ),
  ];

  const authProviderLower = (validated.infra.authProvider ?? '').toLowerCase();
  const requiresCyOrigin =
    authStrategiesDetected.includes('oidc_sso') ||
    authStrategiesDetected.includes('b2c_oidc') ||
    /(?:b2c|oidc|auth0|okta|clerk|entra|cognito|sso)/.test(authProviderLower);

  const hasMediaArchetype =
    Boolean(options?.enableMediaStreamFlags) ||
    Boolean(
      options?.crawledArchetypes?.some(
        (a) => a.archetype === 'webrtc_prejoin_and_post_session_portal'
      )
    );

  const sessionCachePattern =
    'cy.session([personaId, baseUrl], setup, { validate, cacheAcrossSpecs: true })';
  const cyOriginGuidance = requiresCyOrigin
    ? 'Wrap external IdP login inside cy.origin(idpOrigin, { args }, ...) handling both 2-step (email -> Continue -> password) and single-screen IdP policies via deterministic element polling (zero hard waits).'
    : 'Reuse cy.session([personaId, baseUrl], setup, { validate, cacheAcrossSpecs: true }) and validate authenticated workspace readiness deterministically.';

  const aliasWaitPattern =
    "cy.intercept(method, routeMatcher).as('alias') + cy.wait('@alias') asserting status & response contract";
  const faultAndLatencyStubbing = [
    "Fault injection: cy.intercept(method, routeMatcher, { statusCode: 503, body: { error: 'upstream_unavailable' } }).as('fault')",
    `Latency resilience: cy.intercept(method, routeMatcher, (req) => req.continue((res) => res.setDelay(${Math.max(500, validated.standards.be.defaultP95BudgetMs)}))).as('slow')`,
  ];

  const hookSnippet = [
    "on('before:browser:launch', (browser, launchOptions) => {",
    "  if (browser.family === 'chromium' && browser.name !== 'electron') {",
    ...HEADLESS_WEBRTC_FAKE_MEDIA_ARGS.map((arg) => `    launchOptions.args.push('${arg}');`),
    '  }',
    '  return launchOptions;',
    '});',
  ].join('\n');

  const compactLines = [
    '## Cypress Principal-QE Blueprint',
    `- Auth: ${sessionCachePattern}${requiresCyOrigin ? ' + cy.origin() for OIDC/B2C (2-step & single-screen, zero hard waits)' : ''}.`,
    `- Network: cy.intercept().as('alias') + cy.wait('@alias') status/JSON checks; stub 503/delay for resilience; NEVER cy.wait(<ms|var>).`,
    '- Seeding: Prefer cy.request()/cy.task() in Given steps over UI setup chains.',
    '- Files/Clock/Canvas: cy.selectFile() uploads; cy.readFile(path, null) magic-bytes (%PDF-, PK\\x03\\x04); cy.clock()/cy.tick() debounce/expiry; 2D <canvas> getImageData non-white ink-ratio separate from annotation overlay.',
    `- Browser hook: setupNodeEvents before:browser:launch pushes ${HEADLESS_WEBRTC_FAKE_MEDIA_ARGS.join(' ')} for Chromium media lobbies.`,
    '- Hygiene: Zero { force: true } on click/check/uncheck/trigger; zero disjunctive expect(a || b); zero return "pending" skips; zero .parents("div").find()/.parent().parent()/.filter(":visible").last().',
  ];

  return {
    runner,
    applicable,
    sessionAndOrigin: {
      sessionCachePattern,
      requiresCyOrigin,
      authStrategiesDetected,
      cyOriginGuidance,
    },
    networkInterception: {
      aliasWaitPattern,
      requireJsonSchemaValidation: validated.standards.be.requireJsonSchemaValidation,
      p95BudgetMs: validated.standards.be.defaultP95BudgetMs,
      faultAndLatencyStubbing,
    },
    fastStateSeeding: {
      pattern: 'cy.request() / cy.task() in Given steps',
      guidance:
        'Seed entities, fixtures, and user state via cy.request() or cy.task() in Given steps instead of clicking through repetitive UI setup forms.',
    },
    selectorPolicy: {
      priority: [...validated.standards.fe.selectorPriority],
      testIdCasing: validated.standards.fe.testIdCasing,
      pattern: validated.standards.fe.pattern,
      guidance: `Follow selector priority (${validated.standards.fe.selectorPriority.join(' -> ')}) with ${validated.standards.fe.testIdCasing} data-testid values encapsulated inside ${validated.standards.fe.pattern} helpers (zero raw selectors in .feature specs).`,
    },
    binaryFilesClockAndCanvas: {
      uploadCommand: 'cy.selectFile(fixturePath, { force: true }) on hidden <input type="file">',
      downloadMagicByteChecks: [
        { format: 'PDF', magicHex: '255044462d', signatureLabel: '%PDF-' },
        { format: 'ZIP/DOCX/XLSX', magicHex: '504b0304', signatureLabel: 'PK\\x03\\x04' },
        { format: 'PNG', magicHex: '89504e47', signatureLabel: '\\x89PNG' },
      ],
      clockGuidance:
        'Use cy.clock() and cy.tick(ms) to exercise debounce timers, polling intervals, and session expiry deterministically without real-time sleeps.',
      canvasRenderOracleGuidance:
        'Sample 2D <canvas> pixels via ctx.getImageData() to assert non-white ink ratio and luminance variance on the base document canvas independently from any annotation overlay canvas.',
    },
    browserLaunchNodeEvents: {
      injectFakeMediaArgs: hasMediaArchetype,
      chromiumArgs: [...HEADLESS_WEBRTC_FAKE_MEDIA_ARGS],
      hookSnippet,
    },
    compactCapsuleBlock: compactLines.join('\n'),
  };
}
