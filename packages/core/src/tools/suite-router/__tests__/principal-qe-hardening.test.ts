import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ALL_SPEC_LAYERS,
  HEADLESS_WEBRTC_FAKE_MEDIA_ARGS,
  QulibProductManifestSchema,
  architectProductSuiteTopology,
  benchmarkAndRefineSuite,
  buildStarterStepsForLayer,
  calibrateFeatureHeaderTags,
  compileCypressCapabilityProfile,
  compileStandardsCapsule,
  consolidateFeatureSuite,
  createDefaultProductManifest,
  evaluatePostRunVerdict,
  evolveSuiteFromTicketOrBug,
  formatTraceabilityTag,
  inferProductManifestFromRepo,
  parseFeatureDocument,
  routeAndNormalizeScenario,
  validateArtifactAgainstStandards,
  type FeatureDocument,
} from '../../../index.js';
import { applyDomainGlossary } from '../gherkin-utils.js';

const SYNTH_SECRET = ['sk_', 'live_', 'persona1234567890'].join('');

function buildCypressB2cManifest() {
  return createDefaultProductManifest({
    product: {
      name: 'example-collab-workspace',
      surfaces: ['web', 'api'],
      frameworks: { frontend: ['react'], backend: ['express'] },
      releaseCadence: 'weekly',
    },
    environments: [
      {
        id: 'staging',
        name: 'Staging',
        tier: 'staging',
        url: 'https://staging.example.com',
        access: 'protected',
        authStrategy: 'b2c_oidc',
        credentialRef: 'vault://staging/collab/default',
        personas: [
          {
            id: 'lead-reviewer',
            role: 'Lead Reviewer',
            usernameHint: 'reviewer-1@example.com',
            credentialRef: 'vault://staging/collab/lead-reviewer',
          },
          {
            id: 'session-host',
            role: 'Session Host',
            credentialRef: 'vault://staging/collab/session-host',
          },
        ],
      },
    ],
    infra: {
      cloudHosts: ['azure'],
      database: 'postgresql',
      authProvider: 'azure-b2c',
      networkWaf: [],
    },
    standards: {
      ...createDefaultProductManifest().standards,
      spec: {
        format: 'gherkin_bdd',
        layers: ['fe', 'be', 'middleware', 'etl'],
        enforceSingleLayerPerSpec: true,
        requiredTags: [],
        traceabilityTagPrefix: '@ac-',
        priorityLevels: ['p0', 'p1', 'p2', 'p3'],
        tagBudgetPerScenario: 4,
        suiteSlices: {
          smokeMaxScenarios: 3,
          autoPromoteBugRegressionsToSmoke: true,
          ticketDiffTriggersSanity: true,
        },
        parameterizationPolicy: 'cucumber-datatable-and-placeholders',
        canonicalStanzas: [],
        domainGlossary: [],
      },
      fe: {
        runner: 'cypress-cucumber',
        pattern: 'page-object-model',
        selectorPriority: ['data-testid', 'aria-role', 'semantic-id', 'text'],
        testIdCasing: 'kebab-case',
        forbidSelectorsInSpecs: true,
        asyncPolicy: 'poll-only-no-hard-waits',
      },
    },
  });
}

describe('Principal-QE Hardening 1 — Cypress & Playwright Anti-Pattern Linter', () => {
  const manifest = buildCypressB2cManifest();

  it('catches variable-masked cy.wait sleeps while allowing Cypress @alias waits', () => {
    const clean = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'documents.steps.ts',
      content: [
        "cy.intercept('POST', '/api/documents/upload').as('uploadDoc');",
        "cy.wait('@uploadDoc').its('response.statusCode').should('eq', 200);",
        "cy.wait(['@uploadDoc', '@fetchThumbnails']);",
      ].join('\n'),
    });
    assert.equal(clean.ok, true, JSON.stringify(clean.violations));

    const bad = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'documents.steps.ts',
      content: [
        'const clickPauseMs = 450;',
        'cy.wait(clickPauseMs);',
        'cy.wait(HUMAN_CLICK_PAUSE_MS);',
        'await page.waitForTimeout(retryDelayMs);',
      ].join('\n'),
    });
    assert.equal(bad.ok, false);
    const waitViolations = bad.violations.filter((v) => v.code === 'HARDCODED_WAIT_FORBIDDEN');
    assert.equal(waitViolations.length, 3);
    assert.deepEqual(
      waitViolations.map((v) => v.line),
      [2, 3, 4]
    );
  });

  it('catches { force: true } actionability bypasses while allowing .selectFile() and explicit qulib-allow-force comments', () => {
    const allowed = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'UploadPage.ts',
      content: [
        "cy.get('input[type=\"file\"]').selectFile('cypress/fixtures/scan.png', { force: true });",
        "cy.get('[data-testid=\"canvas-stage\"]').click({ force: true }); // qulib-allow-force: third-party overlay handles pointer events",
      ].join('\n'),
    });
    assert.equal(allowed.ok, true, JSON.stringify(allowed.violations));

    const forbidden = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'UploadPage.ts',
      content: [
        "cy.get('[data-testid=\"submit-btn\"]').click({ force: true });",
        "cy.get('[data-testid=\"agree-box\"]').check({ force: true });",
        "cy.get('[data-testid=\"opt-out\"]').uncheck({ force: true });",
        "cy.get('[data-testid=\"draw-layer\"]').trigger('pointerdown', { clientX: 50, force: true });",
      ].join('\n'),
    });
    assert.equal(forbidden.ok, false);
    const forceViolations = forbidden.violations.filter((v) => v.code === 'FORCE_ACTION_FORBIDDEN');
    assert.equal(forceViolations.length, 4);
  });

  it('catches disjunctive expect(a || b) assertions and silent return "pending" skips inside When/Then steps', () => {
    const bad = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'viewer.steps.ts',
      content: [
        "When('the reviewer opens the stamp drawer', () => {",
        '  if (!drawerEnabled) {',
        "    return 'pending';",
        '  }',
        '});',
        "Then('the document displays a banner or toast', () => {",
        '  expect(hasBanner || hasToast).to.equal(true);',
        '  expect(isLoaded || isFallback).toBe(true);',
        '});',
      ].join('\n'),
    });
    assert.equal(bad.ok, false);
    const weakViolations = bad.violations.filter((v) => v.code === 'WEAK_OR_DISJUNCTIVE_ASSERTION');
    assert.equal(weakViolations.length, 3);
    assert.deepEqual(
      weakViolations.map((v) => v.line),
      [3, 7, 8]
    );
  });

  it('catches brittle structural DOM traversal in *Page.ts, *.steps.ts, and *.spec.ts', () => {
    for (const fileName of ['DocumentViewerPage.ts', 'viewer.steps.ts', 'viewer.spec.ts']) {
      const bad = validateArtifactAgainstStandards(manifest, {
        kind: 'test_code',
        fileName,
        content: [
          "cy.contains('Save').parents('div').find('button').click();",
          "cy.get('[data-testid=\"row-title\"]').parent().parent().click();",
          "cy.get('button').filter(':visible').last().click();",
        ].join('\n'),
      });
      assert.equal(bad.ok, false);
      const traversalViolations = bad.violations.filter((v) => v.code === 'BRITTLE_DOM_TRAVERSAL');
      assert.equal(traversalViolations.length, 3, `Expected 3 brittle traversal violations in ${fileName}`);
    }
  });
});

describe('Principal-QE Hardening 2 — Cypress Capability Blueprint Compiler & Standards Capsule Wiring', () => {
  it('compiles a full Cypress + OIDC/B2C capability blueprint and injects a concise <=4096 byte rubric into compileStandardsCapsule', () => {
    const manifest = buildCypressB2cManifest();
    const profile = compileCypressCapabilityProfile(manifest, { enableMediaStreamFlags: true });

    assert.equal(profile.applicable, true);
    assert.equal(profile.sessionAndOrigin.requiresCyOrigin, true);
    assert.ok(profile.sessionAndOrigin.sessionCachePattern.includes('cacheAcrossSpecs: true'));
    assert.ok(profile.sessionAndOrigin.cyOriginGuidance.includes('cy.origin'));
    assert.ok(profile.networkInterception.aliasWaitPattern.includes("cy.wait('@alias')"));
    assert.ok(profile.networkInterception.faultAndLatencyStubbing.some((s) => s.includes('503')));
    assert.ok(profile.fastStateSeeding.pattern.includes('cy.request()'));
    assert.ok(profile.fastStateSeeding.pattern.includes('cy.task()'));
    assert.ok(profile.binaryFilesClockAndCanvas.uploadCommand.includes('cy.selectFile'));
    assert.ok(profile.binaryFilesClockAndCanvas.downloadMagicByteChecks.some((c) => c.signatureLabel === '%PDF-'));
    assert.ok(profile.binaryFilesClockAndCanvas.clockGuidance.includes('cy.clock()'));
    assert.ok(profile.binaryFilesClockAndCanvas.canvasRenderOracleGuidance.includes('getImageData'));
    assert.equal(profile.browserLaunchNodeEvents.injectFakeMediaArgs, true);
    for (const arg of HEADLESS_WEBRTC_FAKE_MEDIA_ARGS) {
      assert.ok(profile.browserLaunchNodeEvents.hookSnippet.includes(arg));
    }

    const capsule = compileStandardsCapsule(manifest);
    assert.ok(capsule.byteLength <= 4096);
    assert.ok(capsule.markdown.includes('## Cypress Principal-QE Blueprint'));
    assert.ok(capsule.markdown.includes('cy.session'));
    assert.ok(capsule.markdown.includes('cy.origin()'));
    assert.ok(capsule.markdown.includes('cy.intercept()'));

    // Even with a 3900-char agentRulesMarkdown, capsule stays strictly <= 4096 bytes
    const heavyManifest = createDefaultProductManifest({
      ...manifest,
      standards: {
        ...manifest.standards,
        codeAndPr: {
          ...manifest.standards.codeAndPr,
          agentRulesMarkdown: 'Rule: keep specs deterministic.\n'.repeat(120),
        },
      },
    });
    const heavyCapsule = compileStandardsCapsule(heavyManifest);
    assert.ok(heavyCapsule.byteLength <= 4096);
    assert.ok(heavyCapsule.markdown.includes('## Cypress Principal-QE Blueprint'));

    // Playwright manifest omits Cypress blueprint block from capsule
    const pwManifest = createDefaultProductManifest();
    const pwCapsule = compileStandardsCapsule(pwManifest);
    assert.equal(pwCapsule.markdown.includes('## Cypress Principal-QE Blueprint'), false);
  });
});

describe('Principal-QE Hardening 3 — Falsifiable Topology Starter Assertions & Lean Feature: Header Tags', () => {
  it('emits complete falsifiable When/Then steps for every SpecLayer without noun-phrase stubs', () => {
    const manifest = buildCypressB2cManifest();
    for (const layer of ALL_SPEC_LAYERS) {
      const { whenStep, thenStep } = buildStarterStepsForLayer(layer, 'auth', manifest);
      assert.equal(whenStep.includes('verification executes for'), false, `stub When found for ${layer}`);
      assert.ok(
        /\b(?:renders|return|receive|passes|rejected|reaches|remain|enforced|persist|degrade|denied)\b/i.test(
          thenStep
        ),
        `Expected falsifiable verb/assertion in Then step for ${layer}: "${thenStep}"`
      );
    }

    // Verify benchmark-generated middleware feature uses the falsifiable When/Then steps & manifest personas
    const bench = benchmarkAndRefineSuite({
      existingFeatures: [
        {
          path: 'FE/documents/upload.feature',
          content: [
            '@fe @meetings @meetings-in-room @deposition @staging-only',
            'Feature: Document upload',
            '',
            '  @p1 @ac-DOC-001',
            '  Scenario: Upload document',
            '    Given a reviewer opens workspace',
            '    When the reviewer uploads "sample.pdf"',
            '    Then the document appears',
          ].join('\n'),
        },
      ],
      manifest,
    });

    const mwFeature = bench.generatedFeatures.find((f) => f.path.startsWith('MIDDLEWARE/'));
    assert.ok(mwFeature, 'Expected generated MIDDLEWARE feature');
    assert.equal(mwFeature.content.includes('When the MIDDLEWARE verification executes'), false);
    assert.ok(mwFeature.content.includes('receive 401 or redirect to sign-in'));
    assert.ok(mwFeature.content.includes('| lead-reviewer | Lead Reviewer |'));
    assert.equal(mwFeature.content.includes('| qa-member-1 | member |'), false);
  });

  it('trims bloated Feature: header tags down to @<layer> + at most 1 concise domain tag', () => {
    const trimmed = calibrateFeatureHeaderTags(
      ['@fe', '@meetings', '@meetings-in-room', '@deposition', '@staging-only'],
      'fe'
    );
    assert.deepEqual(trimmed, ['@fe', '@deposition']);

    const manifest = buildCypressB2cManifest();
    const consolidated = consolidateFeatureSuite({
      features: [
        {
          path: 'FE/sessions/room.feature',
          content: [
            '@fe @meetings @meetings-in-room @deposition @staging-only',
            'Feature: Live session room',
            '',
            '  @p1 @ac-ROOM-001',
            '  Scenario: Host opens session room',
            '    Given a host signs in',
            '    When the host joins the room',
            '    Then the room toolbar is visible',
          ].join('\n'),
        },
      ],
      manifest,
    });

    const parsedAfter = parseFeatureDocument(consolidated.consolidatedFeatures[0]!);
    assert.deepEqual(parsedAfter.featureTags, ['@fe', '@deposition']);
    assert.ok(consolidated.trimmedTagsCount >= 3);
  });
});

describe('Principal-QE Hardening 4 — Bug-Evolution Missing-Format & Blank-Viewport Guard Injection', () => {
  it('promotes matched PDF scenario AND injects a dedicated @p0 @smoke PNG blank-viewport guard while rebalancing @smoke', () => {
    const manifest = buildCypressB2cManifest();
    const existingSuite: FeatureDocument[] = [
      {
        path: 'FE/sessions/annotations.feature',
        content: [
          '@fe @sessions',
          'Feature: Session document annotations',
          '',
          '  @p0 @smoke @ac-SESSION-001',
          '  Scenario: Host joins active session',
          '    Given the host opens the session lobby',
          '    Then the session room loads',
          '',
          '  @p2 @ac-SESSION-ANNOT-002',
          '  Scenario: Reviewer annotates uploaded PDF document',
          '    Given the reviewer uploads "brief.pdf"',
          '    When the reviewer draws a highlight on the PDF',
          '    Then the annotation toolbar records the stroke',
          '',
          '  @p3 @smoke @ac-SESSION-003',
          '  Scenario: Minor session footer check',
          '    Given a participant opens the session footer',
          '    Then the version string is visible',
        ].join('\n'),
      },
    ];

    const evolved = evolveSuiteFromTicketOrBug({
      event: {
        kind: 'verified_bug',
        bugId: 'BUG-512',
        title: 'PNG upload renders blank white base viewport under annotation pen overlay',
        summary: 'Uploading a PNG produces HTTP 200 and green toast while base canvas is 100% solid white.',
        severity: 'critical',
        scenarioIdHint: 'ac-SESSION-ANNOT-002',
        isBlankViewportRender: true,
      },
      existingFeatures: existingSuite,
      manifest,
    });

    // 1. Existing matched PDF scenario promoted p2 -> p0 and @smoke
    assert.equal(evolved.priorityPromotions.length, 1);
    assert.equal(evolved.priorityPromotions[0]?.scenarioId, 'ac-SESSION-ANNOT-002');
    assert.equal(evolved.priorityPromotions[0]?.from, 'p2');
    assert.equal(evolved.priorityPromotions[0]?.to, 'p0');

    // 2. Dedicated @p0 @smoke PNG blank-viewport guard ALSO injected!
    assert.equal(evolved.addedScenarios.length, 1);
    const guard = evolved.addedScenarios[0]!;
    assert.ok(guard.tags.includes('@p0'));
    assert.ok(guard.tags.includes('@smoke'));
    assert.ok(guard.title.includes('PNG'));

    const updatedDoc = evolved.evolvedFeatures[0]!.content;
    assert.ok(updatedDoc.includes('non-blank pixel variance prior to annotation overlay strokes'));

    // 3. @smoke slice rebalanced strictly within smokeMaxScenarios (3)
    const parsedFinal = parseFeatureDocument(evolved.evolvedFeatures[0]!);
    const finalSmokeCount = parsedFinal.scenarios.filter((s) =>
      s.tags.some((t) => t.toLowerCase() === '@smoke')
    ).length;
    assert.ok(finalSmokeCount <= 3, `Expected <= 3 @smoke scenarios, got ${finalSmokeCount}`);
    assert.ok(evolved.demotedFromSmoke.includes('ac-SESSION-003'));
  });
});

describe('Principal-QE Hardening 5 — Per-Environment Vaulted Personas & SPA_OR_ROUTE_404_MISMATCH Judge', () => {
  it('validates per-environment vaulted personas backward-compatibly, rejects secrets, and populates topology DataTables', () => {
    const manifest = buildCypressB2cManifest();
    assert.equal(manifest.environments[0]?.personas.length, 2);

    const topology = architectProductSuiteTopology({ manifest });
    assert.deepEqual(topology.starterPersonaTable, [
      '| user_id | role |',
      '| lead-reviewer | Lead Reviewer |',
      '| session-host | Session Host |',
    ]);

    // Rejects raw secret inside persona fields
    const tainted = {
      ...manifest,
      environments: [
        {
          ...manifest.environments[0]!,
          personas: [{ id: 'bad', role: `Admin ${SYNTH_SECRET}` }],
        },
      ],
    };
    assert.equal(QulibProductManifestSchema.safeParse(tainted).success, false);
  });

  it('detects SPA_OR_ROUTE_404_MISMATCH on auth-boundary probes and recommends dynamic post-login URL capture', () => {
    const verdict = evaluatePostRunVerdict({
      scenarioId: 'ac-AUTH-MW-001',
      scenarioTitle: 'Unauthenticated request to protected workspace route is rejected',
      runnerReportedStatus: 'failed',
      httpResponses: [{ url: 'https://staging.example.com/hardcoded-old-workspace', status: 404 }],
      failureMessage: 'Expected status 401 or redirect to login, received 404 Not Found',
    });

    assert.equal(verdict.verdict, 'false_failure_suite_drift');
    assert.equal(verdict.shipGate, 'self_heal_required');
    assert.deepEqual(verdict.diagnosticCodes, ['SPA_OR_ROUTE_404_MISMATCH']);
    assert.ok(
      verdict.recommendedActions.some((a) => /dynamic|post-login\s+workspace\s+URL/i.test(a))
    );
  });
});

describe('Frontier Hardening 6 — Role & Auth-Layer Discovery, DomainScope Register & Cross-Role RBAC Matrix', () => {
  it('infers roles, privileges, coreEntities, and auth mechanisms deterministically from Prisma, TS/Zod, C#, and OpenAPI', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qulib-role-discovery-'));
    try {
      await mkdir(join(dir, 'prisma'), { recursive: true });
      await mkdir(join(dir, 'src', 'auth'), { recursive: true });
      await mkdir(join(dir, 'api', 'Controllers'), { recursive: true });

      await writeFile(
        join(dir, 'package.json'),
        JSON.stringify({
          name: 'example-payments-api',
          dependencies: { express: '4.19.0', zod: '4.0.0' },
        })
      );
      await writeFile(
        join(dir, 'prisma', 'schema.prisma'),
        [
          'enum UserRole {',
          '  ADMIN',
          '  MANAGER',
          '  MEMBER',
          '  VIEWER',
          '}',
          'model ChargeIntent {',
          '  id String @id',
          '}',
          'model Invoice {',
          '  id String @id',
          '}',
        ].join('\n')
      );
      await writeFile(
        join(dir, 'src', 'auth', 'roles.ts'),
        "export type WorkspaceRole = 'owner' | 'auditor';\n"
      );
      await writeFile(
        join(dir, 'api', 'Controllers', 'SettlementController.cs'),
        [
          '// AddJwtBearer',
          '[Authorize(Roles = "Admin,TreasuryOperator")]',
          'public class SettlementController {}',
        ].join('\n')
      );
      await writeFile(
        join(dir, 'openapi.yaml'),
        [
          'openapi: 3.0.0',
          'info:',
          '  title: Payments API',
          '  version: 1.0.0',
          'paths:',
          '  /api/charges:',
          '    post:',
          '      summary: Create charge',
          'components:',
          '  schemas:',
          '    LedgerEntry:',
          '      type: object',
        ].join('\n')
      );

      const inferred = await inferProductManifestFromRepo({ repoPath: dir });
      const roleIds = inferred.roles.map((r) => r.id);
      assert.ok(roleIds.includes('admin'));
      assert.ok(roleIds.includes('manager'));
      assert.ok(roleIds.includes('member'));
      assert.ok(roleIds.includes('viewer'));
      assert.ok(roleIds.includes('owner'));
      assert.ok(roleIds.includes('auditor'));
      assert.ok(roleIds.includes('treasury-operator'));

      const entities = inferred.product.domainScope.coreEntities;
      assert.ok(entities.includes('ChargeIntent'));
      assert.ok(entities.includes('Invoice'));
      assert.ok(entities.includes('Settlement'));
      assert.ok(entities.includes('LedgerEntry'));
      assert.ok(inferred.standards.spec.layers.includes('middleware'));

      // Topology auto-generates cross-role RBAC matrix and populates persona table from manifest.roles
      const topology = architectProductSuiteTopology({ manifest: inferred });
      assert.ok(
        topology.featurePlan.some((f) => f.path.endsWith('cross-role-rbac-matrix.feature')),
        'Expected cross-role RBAC matrix feature for >=2 roles'
      );
      const rbacPlan = topology.featurePlan.find((f) => f.path.endsWith('cross-role-rbac-matrix.feature'))!;
      assert.ok(rbacPlan.starterThenStep.includes('403 Forbidden'));
      assert.ok(topology.starterPersonaTable.some((r) => r.includes('admin-1')));
      assert.equal(topology.starterPersonaTable.some((r) => r.includes('qa-member-1')), false);

      // Register adaptation: business_domain vs technical_contract
      const bizManifest = createDefaultProductManifest({
        product: {
          ...inferred.product,
          domainScope: { ...inferred.product.domainScope, writingRegister: 'business_domain' },
        },
      });
      const techManifest = createDefaultProductManifest({
        product: {
          ...inferred.product,
          domainScope: { ...inferred.product.domainScope, writingRegister: 'technical_contract' },
        },
      });
      const bizSteps = buildStarterStepsForLayer('be', 'charges', bizManifest);
      const techSteps = buildStarterStepsForLayer('be', 'charges', techManifest);
      assert.ok(bizSteps.thenStep.includes('business actions'));
      assert.ok(techSteps.thenStep.includes('JSON Schema') && techSteps.thenStep.includes('HTTP 400'));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Frontier Hardening 7 — Live Routing & Linter Micro-Bug Fixes', () => {
  it('applies domain glossary in a single idempotent pass without double-mutating overlapping preferred terms', () => {
    const glossary = [
      { preferred: 'Idempotent Charge Intent', avoid: ['payment', 'charge'] },
    ];
    const once = applyDomainGlossary('Submit payment and retry charge cleanly', glossary);
    assert.equal(
      once,
      'Submit Idempotent Charge Intent and retry Idempotent Charge Intent cleanly'
    );
    assert.equal(once.includes('Idempotent Idempotent'), false);

    // Second pass must be 100% idempotent!
    const twice = applyDomainGlossary(once, glossary);
    assert.equal(twice, once);
  });

  it('normalizes traceabilityTagPrefix cleanly without bare tags or double-prefixing', () => {
    assert.equal(formatTraceabilityTag('402', '@pay-'), '@pay-402');
    assert.equal(formatTraceabilityTag('pay-402', '@pay-'), '@pay-402');
    assert.equal(formatTraceabilityTag('@pay-402', '@pay-'), '@pay-402');

    const manifest = createDefaultProductManifest({
      standards: {
        ...createDefaultProductManifest().standards,
        spec: {
          ...createDefaultProductManifest().standards.spec,
          traceabilityTagPrefix: '@pay-',
        },
      },
    });
    const routed = routeAndNormalizeScenario({
      rawInput: {
        title: 'Retry idempotent payment',
        traceabilityId: '402',
        steps: ['Given an order exists', 'When payment is retried', 'Then no duplicate charge occurs'],
      },
      existingFeatures: [],
      manifest,
    });
    assert.ok(routed.recommendedTags.includes('@pay-402'));
    assert.equal(routed.recommendedTags.includes('@402'), false);
  });

  it('validates data-testid casing across both unescaped and escaped quotes', () => {
    const manifest = buildCypressB2cManifest();

    const okEscaped = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'PaymentPage.ts',
      content: [
        'cy.get("[data-testid=\\"submit-charge-btn\\"]").click();',
        "cy.get('[data-testid=\"confirm-order-btn\"]').click();",
      ].join('\n'),
    });
    assert.equal(okEscaped.ok, true, JSON.stringify(okEscaped.violations));

    const badEscaped = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'PaymentPage.ts',
      content: [
        'cy.get("[data-testid=\\"submitChargeBtn\\"]").click();',
        "cy.get('[data-testid=\"confirmOrderBtn\"]').click();",
      ].join('\n'),
    });
    assert.equal(badEscaped.ok, false);
    const casingViolations = badEscaped.violations.filter((v) => v.code === 'TEST_ID_CASING_MISMATCH');
    assert.equal(casingViolations.length, 2);
  });
});
