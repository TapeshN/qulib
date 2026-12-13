/**
 * Fail-closed checks for suite-router verdicts: benchmark RBAC coverage, consolidation
 * preservation, and generated executable tests (auth / API / RBAC / role UI).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  benchmarkAndRefineSuite,
  consolidateFeatureSuite,
  createDefaultProductManifest,
} from '../../../index.js';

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

const MATRIX_SUFFIX = 'cross-role-rbac-matrix.feature';

describe('benchmark: cross-role RBAC matrix requires a parsed cross-role denial scenario', () => {
  it('a generic feature mentioning "403 Forbidden" does not suppress the matrix', () => {
    const bench = benchmarkAndRefineSuite({
      manifest: buildCypressB2cManifest(),
      existingFeatures: [
        {
          path: 'MIDDLEWARE/auth/session.feature',
          content: [
            '@middleware',
            'Feature: Session handling',
            '',
            '  @p1 @ac-AUTH-001',
            '  Scenario: Expired session is rejected',
            '    Given an expired session cookie',
            '    When the user requests the dashboard',
            '    Then the server responds 403 Forbidden',
          ].join('\n'),
        },
      ],
    });
    assert.ok(
      bench.generatedFeatures.some((f) => f.path.endsWith(MATRIX_SUFFIX)),
      `matrix must still be generated: ${bench.generatedFeatures.map((f) => f.path).join(', ')}`
    );
  });

  it('a real cross-role denial scenario satisfies the matrix requirement', () => {
    const bench = benchmarkAndRefineSuite({
      manifest: buildCypressB2cManifest(),
      existingFeatures: [
        {
          path: 'MIDDLEWARE/auth/roles.feature',
          content: [
            '@middleware',
            'Feature: Role isolation',
            '',
            '  @p1 @ac-AUTH-002',
            '  Scenario: Session Host cannot edit a Lead Reviewer document',
            '    Given a "Session Host" persona is signed in',
            '    When the "Session Host" persona attempts to update a "Lead Reviewer" document',
            '    Then the server rejects the request with HTTP 403 Forbidden and the document state is unchanged',
          ].join('\n'),
        },
      ],
    });
    assert.equal(
      bench.generatedFeatures.some((f) => f.path.endsWith(MATRIX_SUFFIX)),
      false,
      'a parsed cross-role denial scenario already covers the matrix'
    );
  });
});

describe('consolidation: role/status-distinct scenarios are never merged away', () => {
  const RBAC_FEATURE = {
    path: 'BE/admin/stats.feature',
    content: [
      '@be',
      'Feature: Admin stats',
      '',
      '  @p1 @ac-ADM-001',
      '  Scenario: Fetch admin stats',
      '    Given a "Lead Reviewer" persona is signed in',
      '    When the persona requests "/api/admin/stats"',
      '    Then the response status is 200',
      '',
      '  @p1 @ac-ADM-002',
      '  Scenario: Fetch admin stats',
      '    Given a "Session Host" persona is signed in',
      '    When the persona requests "/api/admin/stats"',
      '    Then the response status is 403',
    ].join('\n'),
  };

  it('keeps both the admin 200 and the guest 403 actor/outcome checks', () => {
    const res = consolidateFeatureSuite({ features: [RBAC_FEATURE], manifest: buildCypressB2cManifest() });
    const out = res.consolidatedFeatures.map((f) => f.content).join('\n');
    assert.match(out, /Session Host/);
    assert.match(out, /status is 403/);
    assert.match(out, /status is 200/);
    assert.equal(res.mergedDuplicates.length, 0);
    assert.equal(res.allAssertionsPreserved, true);
  });

  it('a literal-identical duplicate still merges with every assertion preserved', () => {
    // Identical literals → a legitimate duplicate merge; preservation must still hold.
    const dup = {
      path: 'BE/admin/dup.feature',
      content: [
        '@be',
        'Feature: Dup',
        '',
        '  Scenario: Fetch admin stats',
        '    Given a "Lead Reviewer" persona is signed in',
        '    When the persona requests "/api/admin/stats"',
        '    Then the response status is 200',
        '',
        '  Scenario: Fetch admin stats',
        '    Given a "Lead Reviewer" persona is signed in',
        '    When the persona requests "/api/admin/stats"',
        '    Then the response status is 200',
      ].join('\n'),
    };
    const res = consolidateFeatureSuite({ features: [dup], manifest: buildCypressB2cManifest() });
    assert.equal(res.mergedDuplicates.length, 1);
    assert.equal(res.allAssertionsPreserved, true);
  });
});
