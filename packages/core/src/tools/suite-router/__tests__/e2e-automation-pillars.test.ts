import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, stat, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CHROMIUM_SECURITY_ARGS,
  HEADLESS_WEBRTC_FAKE_MEDIA_ARGS,
  QulibProductManifestSchema,
  appendCorrectionRecord,
  architectProductSuiteTopology,
  benchmarkAndRefineSuite,
  buildConfidenceInputFromQulib,
  compileEvolvableTurnPrompt,
  computeReleaseConfidence,
  consolidateFeatureSuite,
  createDefaultProductManifest,
  detectUiArchetypesAndPitfalls,
  evaluatePostRunVerdict,
  evolveSuiteFromTicketOrBug,
  inspectViewportRenderIntegrity,
  readCorrectionLedger,
  routeAndNormalizeScenario,
  suggestCompanionLayers,
  verifyRedToGreenRemediation,
  type CrawledUiSnapshot,
  type FeatureDocument,
} from '../../../index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = resolve(HERE, '..', '..', '..', '..');
const CLI_DIST = join(CORE_ROOT, 'dist', 'cli', 'index.js');

// Synthetic dynamically-assembled token so static secret scanners never flag test source
const SYNTH_SECRET = ['sk_', 'live_', 'workspace1234567890'].join('');

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qulib-e2e-pillars-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function buildWorkspaceManifest() {
  return createDefaultProductManifest({
    product: {
      name: 'example-doc-workspace',
      surfaces: ['web', 'api'],
      frameworks: { frontend: ['nextjs', 'react'], backend: ['express'] },
      releaseCadence: 'daily',
    },
    environments: [
      {
        id: 'staging',
        name: 'Staging Workspace',
        tier: 'staging',
        url: 'https://staging.example.com',
        access: 'protected',
        authStrategy: 'oidc_sso',
        credentialRef: 'vault://staging/doc-workspace/member',
      },
    ],
    infra: {
      cloudHosts: ['vercel', 'azure'],
      database: 'postgresql',
      authProvider: 'oidc',
      networkWaf: ['cloudflare'],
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
        canonicalStanzas: [
          {
            keyword: 'Given',
            pattern: 'the following active workspace personas:',
            requiresDataTable: true,
            dataTableColumns: ['user_id', 'role'],
          },
          {
            keyword: 'When',
            pattern: 'the member uploads fixture "{file}" in the workspace',
          },
          {
            keyword: 'Then',
            pattern: 'the viewport displays non-blank rendered content for "{subject}"',
          },
        ],
        domainGlossary: [
          { preferred: 'document', avoid: ['attachment', 'artifact-blob'] },
          { preferred: 'workspace', avoid: ['portal-dashboard'] },
        ],
      },
    },
  });
}

function buildRichWorkspaceSnapshots(): CrawledUiSnapshot[] {
  return [
    {
      path: '/workspace/documents',
      title: 'Workspace Documents',
      buttons: ['Upload Document', 'Filter', 'Sort by Date'],
      fileAccepts: ['.pdf,.png,.jpg,.docx'],
      hasSearchInput: true,
      hasSortControl: true,
      hasFilterDrawer: true,
      bodyText: 'Upload PDF, PNG, JPG, or DOCX documents to convert into workspace PDFs.',
    },
    {
      path: '/workspace/viewer/doc-1',
      title: 'Document Viewer 1 / 5',
      canvasCount: 2,
      hasThumbnails: true,
      hasZoomControls: true,
      hasAnnotationTools: true,
      hasStampModal: true,
      buttons: ['Stamp', 'Freehand Pen', 'Highlighter', 'Save _V1.pdf'],
      bodyText: 'Page 1 / 5 thumbnail strip zoom in annotation overlay',
    },
    {
      path: '/sessions/room-101/lobby',
      title: 'Ready to join?',
      mediaStreamsDetected: true,
      hasDownloadAll: true,
      buttons: ['Ready to join?', 'Join Session', 'Download All'],
      bodyText: 'Camera preview microphone check post-session summary Download All',
    },
  ];
}

describe('Pillar 1 — Backward-Compatible Manifest Extensions, Topology Architect & Suite Router', () => {
  it('parses legacy 0.16.0 manifests without new spec fields unchanged via Zod defaults', () => {
    const legacyManifest = {
      schemaVersion: '1.0',
      product: {
        name: 'acme-shop',
        surfaces: ['web'],
        frameworks: { frontend: ['nextjs'], backend: [] },
      },
      environments: [],
      infra: { cloudHosts: [], networkWaf: [] },
      tools: {
        vcs: [],
        tracker: { publishPolicy: 'manual_one_click' },
        telemetry: [],
        cicd: [],
      },
      standards: {
        spec: {
          format: 'playwright_ts',
          layers: ['fe', 'api'],
          enforceSingleLayerPerSpec: true,
          requiredTags: [],
        },
        fe: {
          runner: 'playwright',
          pattern: 'page-object-model',
          selectorPriority: ['data-testid', 'aria-role'],
          testIdCasing: 'kebab-case',
          forbidSelectorsInSpecs: true,
          asyncPolicy: 'poll-only-no-hard-waits',
        },
        be: {
          clientPattern: 'typed-api-client',
          authInjection: 'session-cookie',
          requireJsonSchemaValidation: true,
          defaultP95BudgetMs: 1000,
          fixtureStrategy: 'ephemeral-seed-teardown',
        },
        codeAndPr: {
          commitConvention: 'conventional-commits',
          allowedCommitTypes: ['feat', 'fix'],
          fixBranchPattern: 'fix/*',
          targetBranch: 'main',
          agentRulesMarkdown: '',
        },
        tickets: {
          titleTemplate: '[{severity}] {area}: {summary}',
          severityMapping: { critical: 'P0', high: 'P1', medium: 'P2', low: 'P3' },
          defaultLabels: ['qa-verified'],
          includeCodeDiffInTicket: false,
        },
      },
    };

    const parsed = QulibProductManifestSchema.parse(legacyManifest);
    assert.deepEqual(parsed.standards.spec.priorityLevels, ['p0', 'p1', 'p2', 'p3']);
    assert.equal(parsed.standards.spec.tagBudgetPerScenario, 4);
    assert.equal(parsed.standards.spec.suiteSlices.smokeMaxScenarios, 25);
    assert.equal(parsed.standards.spec.suiteSlices.autoPromoteBugRegressionsToSmoke, true);
    assert.equal(parsed.standards.spec.parameterizationPolicy, 'cucumber-datatable-and-placeholders');
  });

  it('architects ONLY layers the product needs with starter persona DataTables and canonical stanzas', () => {
    const manifest = buildWorkspaceManifest();
    const archetypes = detectUiArchetypesAndPitfalls(buildRichWorkspaceSnapshots()).detected;

    const topology = architectProductSuiteTopology({
      manifest,
      crawledArchetypes: archetypes,
    });

    assert.ok(topology.activeLayers.includes('fe'));
    assert.ok(topology.activeLayers.includes('be'));
    assert.ok(topology.activeLayers.includes('middleware'));
    assert.ok(topology.activeLayers.includes('etl'));
    // Product did not declare mobile or webhooks — must NOT emit unused layer dirs
    assert.equal(topology.activeLayers.includes('mobile'), false);
    assert.equal(topology.activeLayers.includes('webhooks'), false);
    assert.ok(topology.directories.some((d) => d.startsWith('FE/')));
    assert.ok(topology.directories.some((d) => d.startsWith('BE/')));
    assert.ok(topology.directories.some((d) => d.startsWith('MIDDLEWARE/')));
    assert.ok(topology.directories.some((d) => d.startsWith('ETL/')));
    assert.ok(topology.starterPersonaTable[0]?.includes('| user_id | role |'));
  });

  it('routes scenarios anti-duplicatively onto canonical stanzas + domainGlossary with zero raw CSS selectors', () => {
    const manifest = buildWorkspaceManifest();
    const existing: FeatureDocument[] = [
      {
        path: 'FE/documents/upload.feature',
        content: [
          '@fe',
          'Feature: Document upload',
          '',
          '  @p0 @smoke @ac-DOC-001',
          '  Scenario: Member uploads fixture in workspace',
          '    Given the following active workspace personas:',
          '      | user_id | role |',
          '      | qa-member-1 | member |',
          '    When the member uploads fixture "brief.pdf" in the workspace',
          '    Then the viewport displays non-blank rendered content for "brief.pdf"',
        ].join('\n'),
      },
    ];

    // Near-exact duplicate -> already_covered
    const dup = routeAndNormalizeScenario({
      rawInput: {
        title: 'Member uploads fixture in workspace',
        gherkin: [
          '  @fe @p0 @regression @automated @e2e @wip @ac-DOC-001',
          '  Scenario: Member uploads attachment in portal-dashboard',
          '    Given the following active workspace personas:',
          '      | user_id | role |',
          '      | qa-member-1 | member |',
          '    When the member uploads fixture "brief.pdf" in the workspace',
          '    Then the viewport displays non-blank rendered content for "brief.pdf"',
        ].join('\n'),
      },
      existingFeatures: existing,
      manifest,
    });
    assert.equal(dup.decision, 'already_covered');
    assert.ok(dup.overlapScore >= 0.85);
    assert.ok(dup.recommendedTags.length <= 4);
    assert.equal(dup.recommendedTags.includes('@fe'), false, 'layer tag must not be duplicated at scenario level');
    assert.equal(dup.recommendedTags.includes('@regression'), false);

    // Brand-new scenario with raw CSS selector + avoid glossary term -> normalized cleanly & routed
    const fresh = routeAndNormalizeScenario({
      rawInput: {
        title: 'Reviewer filters attachment list on portal-dashboard',
        steps: [
          'Given the reviewer opens https://staging.example.com/list',
          'When the reviewer clicks "#filter-drawer" and selects "Signed"',
          'Then only matching attachment rows appear',
        ],
        domainHint: 'search',
      },
      existingFeatures: existing,
      manifest,
    });
    assert.equal(fresh.decision, 'create_new_feature');
    assert.equal(fresh.targetLayer, 'fe');
    assert.ok(fresh.targetFeaturePath.startsWith('FE/search/'));
    assert.equal(fresh.normalizedGherkin.includes('#filter-drawer'), false);
    assert.equal(fresh.normalizedGherkin.includes('https://'), false);
    assert.equal(fresh.normalizedGherkin.includes('document'), true, 'glossary preferred term applied');
    assert.equal(fresh.normalizedGherkin.includes('attachment'), false, 'glossary avoid term replaced');

    // Companion layer suggestions for an FE upload scenario -> BE + ETL + MIDDLEWARE
    const companions = suggestCompanionLayers({
      scenario: { title: 'Multi-format PNG upload and conversion', layer: 'fe', domain: 'documents' },
      manifest,
    });
    const compLayers = companions.map((c) => c.layer);
    assert.ok(compLayers.includes('be'));
    assert.ok(compLayers.includes('etl'));
    assert.ok(compLayers.includes('middleware'));
  });
});

describe('Pillar 2 — UI Archetypes & Headless WebRTC Fake-Media Flags', () => {
  it('detects all 5 UI archetypes and emits pitfall-aware FE/BE/ETL scenarios', () => {
    const res = detectUiArchetypesAndPitfalls(buildRichWorkspaceSnapshots());
    const ids = res.detected.map((d) => d.archetype);
    assert.ok(ids.includes('file_upload_and_conversion_etl'));
    assert.ok(ids.includes('document_viewport_renderer'));
    assert.ok(ids.includes('canvas_annotation_and_stamping'));
    assert.ok(ids.includes('search_sort_filter_list'));
    assert.ok(ids.includes('webrtc_prejoin_and_post_session_portal'));

    const uploadArch = res.detected.find((d) => d.archetype === 'file_upload_and_conversion_etl')!;
    const uploadLayers = new Set(uploadArch.recommendedScenarios.map((s) => s.layer));
    assert.equal(uploadLayers.has('fe'), true);
    assert.equal(uploadLayers.has('be'), true);
    assert.equal(uploadLayers.has('etl'), true);

    assert.ok(HEADLESS_WEBRTC_FAKE_MEDIA_ARGS.includes('--use-fake-ui-for-media-stream'));
    assert.ok(HEADLESS_WEBRTC_FAKE_MEDIA_ARGS.includes('--use-fake-device-for-media-stream'));
    assert.ok(DEFAULT_CHROMIUM_SECURITY_ARGS.includes('--webrtc-ip-handling-policy=disable_non_proxied_udp'));
  });
});

describe('Pillar 3 — Hard 4-Gate Suite Refinement & Unbuilt-Coverage Benchmark', () => {
  it('passes all 4 quantitative gates on a messy single-layer suite with bloated tags and drifted steps', () => {
    const manifest = buildWorkspaceManifest();
    const messyFeatures: FeatureDocument[] = [
      {
        path: 'FE/documents/messy.feature',
        content: [
          '@fe',
          'Feature: Messy workspace tests',
          '',
          '  @fe @p1 @smoke @regression @automated @e2e @wip @ac-MESSY-001',
          '  Scenario: Upload attachment in portal-dashboard',
          '    Given the user visits https://staging.example.com/docs',
          '    When the member uploads attachment "one.pdf" in portal-dashboard',
          '    Then a green toast appears for upload one',
          '',
          '  @fe @p2 @smoke @regression @automated @manual @ac-MESSY-002',
          '  Scenario: Upload second document in workspace',
          '    Given user opens "#docs-panel" on portal-dashboard',
          '    When the member uploads document "two.pdf" in the workspace',
          '    Then the second document is listed in the library',
          '',
          '  @fe @p3 @smoke @regression @qa @ac-MESSY-003',
          '  Scenario: Third smoke upload check',
          '    Given an authenticated member opens workspace',
          '    When the member uploads fixture "three.pdf" in the workspace',
          '    Then the third document count increments',
          '',
          '  @fe @p3 @smoke @regression @qa @ac-MESSY-004',
          '  Scenario: Fourth smoke exceeds smokeMaxScenarios cap of 3',
          '    Given an authenticated member opens workspace',
          '    When clicking ".settings-btn" opens workspace settings',
          '    Then settings panel opens',
        ].join('\n'),
      },
    ];

    const bench = benchmarkAndRefineSuite({
      existingFeatures: messyFeatures,
      manifest,
      crawledSnapshots: buildRichWorkspaceSnapshots(),
    });

    assert.equal(bench.gates.gate1StanzaConsolidation.passed, true, bench.gates.gate1StanzaConsolidation.detail);
    assert.ok(
      bench.gates.gate1StanzaConsolidation.afterUniqueStepTemplates <
        bench.gates.gate1StanzaConsolidation.beforeUniqueStepTemplates
    );
    assert.equal(bench.gates.gate1StanzaConsolidation.assertionsPreserved, true);

    assert.equal(bench.gates.gate2LeanTagsAndSlices.passed, true, bench.gates.gate2LeanTagsAndSlices.detail);
    assert.equal(bench.gates.gate2LeanTagsAndSlices.afterOverBudgetScenarios, 0);
    assert.ok(bench.gates.gate2LeanTagsAndSlices.afterSmokeCount <= 3);

    assert.equal(bench.gates.gate3UnbuiltGapExpansion.passed, true, bench.gates.gate3UnbuiltGapExpansion.detail);
    assert.ok(bench.gates.gate3UnbuiltGapExpansion.generatedFeaturesCount > 0);
    assert.ok(bench.gates.gate3UnbuiltGapExpansion.addedLayers.includes('be'));
    assert.ok(bench.gates.gate3UnbuiltGapExpansion.addedLayers.includes('etl'));
    assert.ok(bench.gates.gate3UnbuiltGapExpansion.addedLayers.includes('middleware'));

    assert.equal(bench.gates.gate4MonotonicQualityDelta.passed, true, bench.gates.gate4MonotonicQualityDelta.detail);
    assert.ok(bench.after.suiteMaturityScore > bench.before.suiteMaturityScore);
    assert.equal(bench.passedAllGates, true);

    // Also verify consolidateFeatureSuite directly preserves assertions
    const consolidated = consolidateFeatureSuite({ features: messyFeatures, manifest });
    assert.equal(consolidated.allAssertionsPreserved, true);
    assert.ok(consolidated.trimmedTagsCount > 0);
  });
});

describe('Pillars 4 & 5 — Blank-Viewport PNG False-Positive Catch, Tag Evolution, Red->Green Gate & Confidence Bridge', () => {
  it('catches a green-toast PNG upload with a 100% blank white base canvas under an annotation pen overlay, evolves a @p0 @smoke guard, and proves Red->Green remediation', async () => {
    const manifest = buildWorkspaceManifest();

    // 1. Live-like metrics: HTTP 200 + green toast + visible annotation pen strokes ON TOP OF a 100% blank white base canvas!
    const brokenViewportMetrics = {
      url: 'https://staging.example.com/workspace/viewer/png-derivative-1',
      httpStatus: 200,
      hasGreenSuccessToast: true,
      canvases: [
        {
          selector: '[data-testid="document-base-canvas"]',
          role: 'base_document' as const,
          width: 1200,
          height: 1600,
          whitePixelRatio: 1.0, // 100% solid white blank base canvas!
          luminanceVariance: 0.0,
        },
        {
          selector: '[data-testid="annotation-overlay-canvas"]',
          role: 'annotation_overlay' as const,
          width: 1200,
          height: 1600,
          whitePixelRatio: 0.94, // Visible pen ink drawn on overlay!
          luminanceVariance: 0.032,
        },
        {
          selector: '[data-testid="page-thumbnail-1"]',
          role: 'thumbnail' as const,
          width: 120,
          height: 160,
          whitePixelRatio: 0.9995,
          luminanceVariance: 0.00001,
        },
      ],
      images: [
        {
          src: 'blob:https://staging.example.com/page-1',
          alt: 'Page 1 thumbnail',
          complete: true,
          naturalWidth: 0,
          naturalHeight: 0,
          isThumbnail: true,
        },
      ],
    };

    const integrity = await inspectViewportRenderIntegrity(brokenViewportMetrics);
    assert.equal(integrity.ok, false);
    assert.equal(integrity.blankBaseDetected, true);
    assert.equal(integrity.overlayOnBlankBaseDetected, true);
    assert.ok(integrity.defects.some((d) => d.code === 'BLANK_BASE_VIEWPORT_CANVAS'));
    assert.ok(integrity.defects.some((d) => d.code === 'OVERLAY_DRAWN_ON_BLANK_BASE'));
    assert.ok(integrity.defects.some((d) => d.code === 'BLANK_PAGE_THUMBNAIL'));

    // 2. Post-Run Judge MUST override the runner's false green pass -> false_positive_blank_render_or_overlay / no_ship
    const failingObs = {
      scenarioId: 'ac-PNG-VIEWPORT-001',
      scenarioTitle: 'Uploaded PNG renders in document viewer under annotation overlay',
      runnerReportedStatus: 'passed' as const,
      httpResponses: [{ url: 'https://staging.example.com/api/documents/upload', status: 200 }],
      uiToasts: ['Upload complete'],
      viewportMetrics: brokenViewportMetrics,
    };
    const judgeResult = evaluatePostRunVerdict(failingObs);
    assert.equal(judgeResult.verdict, 'false_positive_blank_render_or_overlay');
    assert.equal(judgeResult.shipGate, 'no_ship');
    assert.equal(judgeResult.overridesFalseGreen, true);

    // 3. Confidence Layer bridge hard-blocks shipping when postRunJudge says no_ship
    const confInput = buildConfidenceInputFromQulib({
      postRunJudge: judgeResult,
      subject: { kind: 'app', ref: 'https://staging.example.com', tenantId: 'default' },
    });
    const confidence = computeReleaseConfidence(confInput);
    assert.equal(confidence.verdict, 'block');

    // 4. Tag Evolver promotes a new @p0 @smoke guard scenario and rebalances @smoke under smokeMaxScenarios=3
    const existingSuite: FeatureDocument[] = [
      {
        path: 'FE/documents/existing-smoke.feature',
        content: [
          '@fe',
          'Feature: Existing workspace smoke',
          '',
          '  @p0 @smoke @ac-CORE-001',
          '  Scenario: Core login works',
          '    Given a member opens the workspace',
          '    Then the workspace loads',
          '',
          '  @p1 @smoke @ac-CORE-002',
          '  Scenario: PDF opens cleanly',
          '    Given a member opens a PDF',
          '    Then the PDF opens',
          '',
          '  @p3 @smoke @ac-CORE-003',
          '  Scenario: Minor footer link',
          '    Given a member views the footer',
          '    Then the help link is visible',
        ].join('\n'),
      },
    ];

    const bugEvolution = evolveSuiteFromTicketOrBug({
      event: {
        kind: 'verified_bug',
        bugId: 'BUG-409',
        title: 'PNG upload renders 100% blank white base viewport canvas under annotation overlay',
        summary: 'HTTP 200 and green toast fired while converted PNG base canvas painted solid white.',
        severity: 'critical',
        isBlankViewportRender: true,
      },
      existingFeatures: existingSuite,
      manifest,
    });

    assert.equal(bugEvolution.addedScenarios.length, 1);
    const added = bugEvolution.addedScenarios[0]!;
    assert.ok(added.tags.includes('@p0'));
    assert.ok(added.tags.includes('@smoke'));
    assert.equal(bugEvolution.promotedToSmoke.includes(added.scenarioId), true);
    // Smoke cap is 3; @p3 @smoke @ac-CORE-003 must have been demoted to stay within cap!
    assert.deepEqual(bugEvolution.demotedFromSmoke, ['ac-CORE-003']);

    // 5. Ticket diff evolution selects impacted scenarios into @sanity + adds uncovered guard
    const diffEvolution = evolveSuiteFromTicketOrBug({
      event: {
        kind: 'ticket_diff',
        ticketId: 'TKT-77',
        changedPaths: ['src/app/documents/viewer.tsx', 'src/workers/conversion-etl.ts'],
        changedEndpoints: ['/api/documents/convert'],
      },
      existingFeatures: bugEvolution.evolvedFeatures,
      manifest,
    });
    assert.ok(diffEvolution.taggedForSanity.length >= 1);
    assert.ok(diffEvolution.addedScenarios.some((s) => s.layer === 'etl'));

    // 6. Red->Green Remediation Proof Gate: flipped to non-blank base canvas + 0 sibling regressions -> ship!
    const remediatedObs = {
      ...failingObs,
      viewportMetrics: {
        ...brokenViewportMetrics,
        canvases: [
          {
            selector: '[data-testid="document-base-canvas"]',
            role: 'base_document' as const,
            width: 1200,
            height: 1600,
            whitePixelRatio: 0.72,
            luminanceVariance: 0.085,
          },
          {
            selector: '[data-testid="annotation-overlay-canvas"]',
            role: 'annotation_overlay' as const,
            width: 1200,
            height: 1600,
            whitePixelRatio: 0.94,
            luminanceVariance: 0.032,
          },
          {
            selector: '[data-testid="page-thumbnail-1"]',
            role: 'thumbnail' as const,
            width: 120,
            height: 160,
            whitePixelRatio: 0.75,
            luminanceVariance: 0.07,
          },
        ],
        images: [
          {
            src: 'blob:https://staging.example.com/page-1',
            alt: 'Page 1 thumbnail',
            complete: true,
            naturalWidth: 120,
            naturalHeight: 160,
            isThumbnail: true,
          },
        ],
      },
    };

    const siblingClean = {
      scenarioId: 'ac-CORE-001',
      runnerReportedStatus: 'passed' as const,
      httpResponses: [{ url: 'https://staging.example.com/api/health', status: 200 }],
    };

    const proof = verifyRedToGreenRemediation({
      failingRun: { target: failingObs, siblings: [siblingClean] },
      remediatedRun: { target: remediatedObs, siblings: [siblingClean] },
      targetScenarioId: 'ac-PNG-VIEWPORT-001',
    });
    assert.equal(proof.proven, true);
    assert.equal(proof.targetFlippedRedToGreen, true);
    assert.equal(proof.siblingRegressions.length, 0);
    assert.equal(proof.shipGate, 'ship');

    // Suite drift classification check
    const driftJudge = evaluatePostRunVerdict({
      scenarioId: 'ac-SEARCH-001',
      runnerReportedStatus: 'failed',
      httpResponses: [{ url: 'https://staging.example.com/api/search', status: 200 }],
      failureMessage: 'locator.click: Timeout 10000ms exceeded. waiting for locator("#old-search-btn")',
    });
    assert.equal(driftJudge.verdict, 'false_failure_suite_drift');
    assert.equal(driftJudge.shipGate, 'self_heal_required');
  });
});

describe('Pillar 6 — Self-Improving Ledger, 3-Layer Prompt Compiler & CLI Subcommands', () => {
  it('stores deduplicated secret-free corrections with 0600 permissions and compiles 3-layer prompt within byte budgets', async () => {
    await withTempDir(async (dir) => {
      const ledgerPath = join(dir, '.qulib', 'corrections.jsonl');
      // A ledger outside ~/.qulib/learning/ is only accepted inside an explicitly allowed root.
      const ledgerOptions = { ledgerPath, allowedRoots: [dir] };
      const manifest = buildWorkspaceManifest();

      // Reject secret in correction record
      await assert.rejects(
        () =>
          appendCorrectionRecord(
            {
              category: 'false_positive',
              mistake: `Leaked ${SYNTH_SECRET}`,
              correction: 'Use vault ref',
              ruleDirective: 'Never emit raw keys',
            },
            ledgerOptions
          ),
        /Secret-free/
      );

      // Record & deduplicate identical rule
      const first = await appendCorrectionRecord(
        {
          category: 'blank_viewport_oracle',
          productName: 'example-doc-workspace',
          layer: 'fe',
          mistake: 'Accepted green upload toast while base PNG viewport painted 100% solid white',
          correction: 'Added base-canvas luminance variance check prior to overlay strokes',
          ruleDirective: 'Always assert non-blank base document canvas variance separately from annotation overlay ink.',
          severity: 'critical',
        },
        ledgerOptions
      );
      assert.equal(first.deduplicated, false);
      assert.equal(first.record.occurrences, 1);

      const second = await appendCorrectionRecord(
        {
          category: 'blank_viewport_oracle',
          productName: 'example-doc-workspace',
          layer: 'fe',
          mistake: 'Repeated blank PNG render false green',
          correction: 'Enforced viewport render oracle on every upload spec',
          ruleDirective: 'Always assert non-blank base document canvas variance separately from annotation overlay ink.',
          severity: 'critical',
        },
        ledgerOptions
      );
      assert.equal(second.deduplicated, true);
      assert.equal(second.record.occurrences, 2);

      // Add extra rules to test <= 1024 byte Layer 3 cap
      for (let i = 0; i < 15; i += 1) {
        await appendCorrectionRecord(
          {
            category: 'stanza_reuse',
            productName: 'example-doc-workspace',
            mistake: `Drifted stanza variant #${i}`,
            correction: 'Collapsed into canonical DataTable stanza',
            ruleDirective: `Canonical rule #${i}: always reuse parameterized workspace personas DataTables instead of inline literals.`,
            severity: 'medium',
          },
          ledgerOptions
        );
      }

      if (process.platform !== 'win32') {
        const st = await stat(ledgerPath);
        assert.equal(st.mode & 0o777, 0o600, 'correction ledger must be owner-only 0600');
      }

      const ledger = await readCorrectionLedger(ledgerOptions);
      assert.equal(ledger.length, 16);
      assert.equal(ledger[0]?.category, 'blank_viewport_oracle', 'critical rule sorted first');

      const compiled = compileEvolvableTurnPrompt({
        turnType: 'scenario_author',
        manifest,
        corrections: ledger,
        targetLayer: 'fe',
        maxCapsuleBytes: 4096,
        maxCorrectionsBytes: 1024,
      });

      assert.ok(compiled.layers.standardsCapsule.byteLength <= 4096);
      assert.ok(compiled.layers.learnedCorrections.byteLength <= 1024);
      assert.ok(compiled.layers.learnedCorrections.includedCount >= 1);
      assert.ok(compiled.prompt.includes('Layer 1 — Turn Rubric'));
      assert.ok(compiled.prompt.includes('Layer 2 — Product Standards Capsule'));
      assert.ok(compiled.prompt.includes('Layer 3 — Learned Corrections'));
      assert.ok(compiled.prompt.includes('non-blank base document canvas variance'));
    });
  });

  it('exercises compiled CLI subcommands: suite architect/benchmark, judge (exit 1 on no_ship), and learn record', async () => {
    await withTempDir(async (dir) => {
      const suiteDir = join(dir, 'suite', 'FE', 'documents');
      await mkdir(suiteDir, { recursive: true });
      const manifestPath = join(dir, '.qulib', 'qulib.manifest.json');
      await mkdir(dirname(manifestPath), { recursive: true });
      await writeFile(manifestPath, JSON.stringify(buildWorkspaceManifest(), null, 2));
      await writeFile(
        join(suiteDir, 'upload.feature'),
        [
          '@fe',
          'Feature: Document upload',
          '',
          '  @fe @p1 @smoke @regression @automated @e2e @ac-DOC-001',
          '  Scenario: Upload attachment in portal-dashboard',
          '    Given the user opens https://staging.example.com/docs',
          '    When the member uploads attachment "a.pdf" in portal-dashboard',
          '    Then a toast confirms upload',
          '',
          '  @fe @p2 @regression @ac-DOC-002',
          '  Scenario: Upload second document',
          '    Given the user opens "#docs" in workspace',
          '    When the member uploads document "b.pdf" in the workspace',
          '    Then row count increases',
        ].join('\n')
      );

      // 1. qulib suite benchmark --json
      const benchStdout = execFileSync(
        process.execPath,
        [CLI_DIST, 'suite', 'benchmark', '--suite', join(dir, 'suite'), '--manifest', manifestPath, '--json'],
        { encoding: 'utf8' }
      );
      const benchParsed = JSON.parse(benchStdout) as { passedAllGates: boolean };
      assert.equal(benchParsed.passedAllGates, true);

      // 2. qulib judge --json exits non-zero on silent blank-viewport no_ship
      const judgeInputPath = join(dir, 'obs.json');
      await writeFile(
        judgeInputPath,
        JSON.stringify({
          scenarioId: 'ac-PNG-001',
          runnerReportedStatus: 'passed',
          uiToasts: ['Upload complete'],
          viewportMetrics: {
            canvases: [
              { role: 'base_document', width: 800, height: 1000, whitePixelRatio: 1.0, luminanceVariance: 0 },
              { role: 'annotation_overlay', width: 800, height: 1000, whitePixelRatio: 0.9, luminanceVariance: 0.04 },
            ],
          },
        })
      );

      let judgeExitCode = 0;
      try {
        execFileSync(process.execPath, [CLI_DIST, 'judge', '--input', judgeInputPath, '--json'], {
          encoding: 'utf8',
        });
      } catch (err) {
        const execErr = err as { status?: number; stdout?: string };
        judgeExitCode = execErr.status ?? 0;
        const parsed = JSON.parse(String(execErr.stdout ?? '{}')) as { verdict: string; shipGate: string };
        assert.equal(parsed.verdict, 'false_positive_blank_render_or_overlay');
        assert.equal(parsed.shipGate, 'no_ship');
      }
      assert.equal(judgeExitCode, 1, 'qulib judge must exit non-zero on no_ship');

      // 3. qulib learn record --json
      const ledgerPath = join(dir, '.qulib', 'corrections.jsonl');
      const learnOut = execFileSync(
        process.execPath,
        [
          CLI_DIST,
          'learn',
          'record',
          '--category',
          'blank_viewport_oracle',
          '--mistake',
          'Trusted green toast without pixel variance check',
          '--correction',
          'Added base canvas luminance oracle',
          '--rule',
          'Assert base canvas luminance variance on all document upload flows.',
          '--ledger',
          ledgerPath,
          '--json',
        ],
        // A ledger outside ~/.qulib/learning/ is only accepted inside an explicitly allowed root.
        { encoding: 'utf8', env: { ...process.env, QULIB_MCP_ALLOWED_ROOTS: dir } }
      );
      assert.equal(JSON.parse(learnOut).record.category, 'blank_viewport_oracle');
    });
  });
});
