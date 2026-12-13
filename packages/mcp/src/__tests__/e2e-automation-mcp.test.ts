import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultProductManifest } from '@qulib/core';
import {
  handleArchitectSuiteTopology,
  handleBenchmarkAndRefineSuite,
  handleCompileCypressProfile,
  handleCompileExecutableSpecs,
  handleCompileTurnPrompt,
  handleDetectUiArchetypes,
  handleDiscoverSuite,
  handleEvaluatePostRunJudge,
  handleEvolveSuiteTags,
  handleRecordCorrection,
  handleRouteOrConsolidateScenario,
} from '../index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_INDEX_SRC = resolve(HERE, '..', 'index.ts');

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qulib-mcp-e2e-pillars-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('MCP 0.16 E2E Automation Tools (8 new local OSS stdio tools)', () => {
  it('registers all 8 new canonical tools in packages/mcp/src/index.ts', async () => {
    const src = await readFile(MCP_INDEX_SRC, 'utf8');
    for (const name of [
      'qulib_architect_suite_topology',
      'qulib_detect_ui_archetypes',
      'qulib_route_or_consolidate_scenario',
      'qulib_benchmark_and_refine_suite',
      'qulib_evolve_suite_tags',
      'qulib_evaluate_post_run_judge',
      'qulib_record_correction',
      'qulib_compile_turn_prompt',
      'qulib_compile_cypress_profile',
      'qulib_discover_suite',
      'qulib_compile_executable_specs',
    ]) {
      assert.ok(src.includes(`'${name}'`), `Expected ${name} to be registered`);
    }
  });

  it('runs topology, archetypes, routing, benchmark, evolution, post-run judge, ledger, and turn prompt end-to-end on free OSS tier', async () => {
    await withTempDir(async (dir) => {
      const prevTier = process.env.TAP_TIER;
      const prevAllowedRoots = process.env.QULIB_MCP_ALLOWED_ROOTS;
      process.env.TAP_TIER = 'free';
      try {
        const manifest = createDefaultProductManifest({
          product: {
            name: 'example-workspace',
            surfaces: ['web', 'api'],
            frameworks: { frontend: ['nextjs'], backend: ['express'] },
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
                smokeMaxScenarios: 10,
                autoPromoteBugRegressionsToSmoke: true,
                ticketDiffTriggersSanity: true,
              },
              parameterizationPolicy: 'cucumber-datatable-and-placeholders',
              canonicalStanzas: [],
              domainGlossary: [{ preferred: 'document', avoid: ['attachment'] }],
            },
          },
        });

        const snapshots = [
          {
            path: '/workspace/upload',
            fileAccepts: ['.pdf,.png,.jpg,.docx'],
            canvasCount: 2,
            hasThumbnails: true,
            hasAnnotationTools: true,
            hasSearchInput: true,
            hasSortControl: true,
            hasFilterDrawer: true,
            mediaStreamsDetected: true,
            hasDownloadAll: true,
          },
        ];

        // 1. Architect topology
        const topoRes = await handleArchitectSuiteTopology({ manifest, crawledSnapshots: snapshots });
        const topo = JSON.parse(topoRes.content[0].text) as { activeLayers: string[] };
        assert.ok(topo.activeLayers.includes('etl'));
        assert.ok(topo.activeLayers.includes('be'));

        // 2. Detect UI archetypes
        const archRes = await handleDetectUiArchetypes({ snapshots });
        const arch = JSON.parse(archRes.content[0].text) as { detected: Array<{ archetype: string }> };
        assert.equal(arch.detected.length, 5);

        // 3. Route scenario
        const existingFeatures = [
          {
            path: 'FE/documents/messy.feature',
            content: [
              '@fe',
              'Feature: Messy upload',
              '',
              '  @fe @p2 @regression @automated @e2e @wip @ac-DOC-001',
              '  Scenario: Upload attachment',
              '    Given user visits https://staging.example.com/upload',
              '    When user uploads attachment "a.pdf"',
              '    Then toast shows success',
            ].join('\n'),
          },
        ];
        const routeRes = await handleRouteOrConsolidateScenario({
          mode: 'route',
          manifest,
          existingFeatures,
          rawInput: {
            title: 'Search and sort documents',
            steps: ['Given user opens search', 'When user filters by status', 'Then matching rows display'],
          },
        });
        const routed = JSON.parse(routeRes.content[0].text) as { decision: string };
        assert.equal(routed.decision, 'append_to_existing_feature');

        const routeNewRes = await handleRouteOrConsolidateScenario({
          mode: 'route',
          manifest,
          existingFeatures,
          rawInput: {
            title: 'Filter billing invoices',
            domainHint: 'billing',
            steps: ['Given user opens billing', 'When user filters by unpaid', 'Then unpaid invoices display'],
          },
        });
        const routedNew = JSON.parse(routeNewRes.content[0].text) as { decision: string };
        assert.equal(routedNew.decision, 'create_new_feature');

        // 4. Benchmark & refine suite
        const benchRes = await handleBenchmarkAndRefineSuite({
          manifest,
          existingFeatures,
          crawledSnapshots: snapshots,
        });
        const bench = JSON.parse(benchRes.content[0].text) as { passedAllGates: boolean };
        assert.equal(bench.passedAllGates, true);

        // 5. Evolve tags from verified blank-viewport bug
        const evolveRes = await handleEvolveSuiteTags({
          manifest,
          existingFeatures,
          event: {
            kind: 'verified_bug',
            bugId: 'BUG-901',
            title: 'Blank white base canvas under annotation pen on PNG upload',
            summary: 'Green toast fired on HTTP 200 while base canvas was 100% white.',
            severity: 'critical',
            isBlankViewportRender: true,
          },
        });
        const evolved = JSON.parse(evolveRes.content[0].text) as {
          addedScenarios: Array<{ tags: string[] }>;
        };
        assert.equal(evolved.addedScenarios.length, 1);
        assert.ok(evolved.addedScenarios[0]!.tags.includes('@p0'));
        assert.ok(evolved.addedScenarios[0]!.tags.includes('@smoke'));

        // 6. Post-run judge catches blank viewport false positive
        const judgeRes = await handleEvaluatePostRunJudge({
          observation: {
            scenarioId: 'ac-PNG-901',
            runnerReportedStatus: 'passed',
            uiToasts: ['Upload complete'],
            viewportMetrics: {
              canvases: [
                { role: 'base_document', width: 1000, height: 1400, whitePixelRatio: 1.0, luminanceVariance: 0 },
                { role: 'annotation_overlay', width: 1000, height: 1400, whitePixelRatio: 0.92, luminanceVariance: 0.03 },
              ],
            },
          },
        });
        const verdict = JSON.parse(judgeRes.content[0].text) as { verdict: string; shipGate: string };
        assert.equal(verdict.verdict, 'false_positive_blank_render_or_overlay');
        assert.equal(verdict.shipGate, 'no_ship');

        // 7. Record correction to private local ledger
        // (a ledger outside ~/.qulib/learning/ is only accepted inside an operator-allowed root)
        process.env.QULIB_MCP_ALLOWED_ROOTS = dir;
        const ledgerPath = join(dir, 'private-corrections.jsonl');
        const recRes = await handleRecordCorrection({
          category: 'blank_viewport_oracle',
          productName: 'example-workspace',
          layer: 'fe',
          mistake: 'Accepted green upload toast on blank PNG render',
          correction: 'Checked base canvas luminance variance prior to annotation overlay',
          ruleDirective: 'Verify base document canvas luminance variance separately from annotation overlay.',
          severity: 'critical',
          ledgerPath,
        });
        const recorded = JSON.parse(recRes.content[0].text) as { record: { id: string } };
        assert.ok(recorded.record.id.startsWith('corr-'));

        // 8. Compile 3-layer evolvable turn prompt reading from ledger
        const promptRes = await handleCompileTurnPrompt({
          turnType: 'post_run_triage',
          manifest,
          ledgerPath,
          maxCapsuleBytes: 4096,
          maxCorrectionsBytes: 1024,
        });
        const compiled = JSON.parse(promptRes.content[0].text) as {
          layers: {
            standardsCapsule: { byteLength: number };
            learnedCorrections: { byteLength: number; includedCount: number };
          };
        };
        assert.ok(compiled.layers.standardsCapsule.byteLength <= 4096);
        assert.ok(compiled.layers.learnedCorrections.byteLength <= 1024);
        assert.equal(compiled.layers.learnedCorrections.includedCount, 1);
        if (prevAllowedRoots === undefined) delete process.env.QULIB_MCP_ALLOWED_ROOTS;
        else process.env.QULIB_MCP_ALLOWED_ROOTS = prevAllowedRoots;

        // 9. Compile Cypress Principal-QE Capability Profile
        const cyRes = await handleCompileCypressProfile({
          manifest: {
            ...manifest,
            standards: {
              ...manifest.standards,
              fe: { ...manifest.standards.fe, runner: 'cypress-cucumber' },
            },
          },
          crawledSnapshots: snapshots,
        });
        const cyProfile = JSON.parse(cyRes.content[0].text) as {
          applicable: boolean;
          selectorPolicy: { priority: string[] };
          browserLaunchNodeEvents: { injectFakeMediaArgs: boolean };
        };
        assert.equal(cyProfile.applicable, true);
        assert.ok(cyProfile.selectorPolicy.priority.includes('data-testid'));
        assert.equal(cyProfile.browserLaunchNodeEvents.injectFakeMediaArgs, true);

        // 10. Compile ready-to-run executable spec bundle (0 standards violations)
        const execRes = await handleCompileExecutableSpecs({
          manifest: {
            ...manifest,
            standards: {
              ...manifest.standards,
              fe: { ...manifest.standards.fe, runner: 'cypress-cucumber' },
            },
          },
          features: [
            {
              path: 'FE/documents/viewport.feature',
              content: [
                '@fe',
                'Feature: Document viewport rendering',
                '',
                '  @p0 @smoke @ac-DOC-101',
                '  Scenario: Uploaded PNG renders non-blank base viewport canvas',
                '    Given an authenticated workspace member opens the documents library',
                '    When the member uploads fixture "scan-page.png" of type "image/png"',
                '    Then opening the converted document displays a non-blank base viewport canvas',
              ].join('\n'),
            },
          ],
          targetRunner: 'cypress-cucumber',
        });
        const execBundle = JSON.parse(execRes.content[0].text) as {
          conformanceVerified: boolean;
          violationCount: number;
          files: Array<{ relativePath: string }>;
        };
        assert.equal(execBundle.conformanceVerified, true);
        assert.equal(execBundle.violationCount, 0);
        assert.ok(
          execBundle.files.some((f) => f.relativePath === 'cypress/support/viewport-oracle.ts')
        );

        // 11. qulib_discover_suite enforces MCP form-login host policy & unapproved origin guard
        const prevFormLogin = process.env.QULIB_MCP_ALLOW_FORM_LOGIN;
        const prevMut = process.env.QULIB_MCP_ALLOW_MUTATIONS;
        delete process.env.QULIB_MCP_ALLOW_FORM_LOGIN;
        delete process.env.QULIB_MCP_ALLOW_MUTATIONS;
        try {
          const deniedFormLogin = await handleDiscoverSuite({
            url: 'https://staging.example.com/workspace',
            auth: {
              type: 'form-login',
              loginUrl: 'https://staging.example.com/login',
              credentialsHandle: 'staging-reviewer',
            },
          });
          assert.ok(deniedFormLogin.content[0].text.includes('QULIB_POLICY_VIOLATION'));

          const deniedOrigin = await handleDiscoverSuite({
            url: 'https://staging.example.com/workspace',
            auth: {
              type: 'storage-state',
              path: 'staging-session',
              allowedOrigins: ['https://unapproved-idp.example.org'],
            },
          });
          assert.ok(deniedOrigin.content[0].text.includes('QULIB_POLICY_VIOLATION'));
        } finally {
          if (prevFormLogin !== undefined) process.env.QULIB_MCP_ALLOW_FORM_LOGIN = prevFormLogin;
          if (prevMut !== undefined) process.env.QULIB_MCP_ALLOW_MUTATIONS = prevMut;
        }
      } finally {
        if (prevAllowedRoots === undefined) delete process.env.QULIB_MCP_ALLOWED_ROOTS;
        else process.env.QULIB_MCP_ALLOWED_ROOTS = prevAllowedRoots;
        if (prevTier === undefined) delete process.env.TAP_TIER;
        else process.env.TAP_TIER = prevTier;
      }
    });
  });
});
