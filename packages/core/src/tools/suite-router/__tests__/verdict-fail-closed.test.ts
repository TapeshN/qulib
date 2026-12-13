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
import { __testing, compileExecutableSpecBundle, type CompiledExecutableFile } from '../compile-executable.js';
import { validateSpecCode } from '../../../adapters/validate-specs.js';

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

function assertParses(files: readonly CompiledExecutableFile[]): void {
  for (const f of files) {
    if (f.kind === 'feature') continue;
    assert.deepEqual(validateSpecCode(f.content).errors, [], `${f.relativePath} must parse as TypeScript`);
  }
}

const API_FEATURE = {
  path: 'BE/admin/access.feature',
  content: [
    '@be',
    'Feature: Admin access',
    '',
    '  @p1 @ac-ADM-010',
    '  Scenario: Reviewer reads admin stats',
    '    Given a "Lead Reviewer" persona is signed in',
    '    When the persona sends GET /api/admin/stats',
    '    Then the response status is 200',
    '',
    '  @p1 @ac-ADM-011',
    '  Scenario: Host cannot delete a reviewer document',
    '    Given a "Session Host" persona is signed in',
    '    When the persona sends DELETE /api/documents/7',
    '    Then the response status is 403',
  ].join('\n'),
};

describe('compiled API/RBAC tests bind the named request and persona (no generic probe)', () => {
  it('playwright: each scenario requests its own method + path under its own persona', () => {
    const bundle = compileExecutableSpecBundle({
      manifest: buildCypressB2cManifest(),
      features: [API_FEATURE],
      targetRunner: 'playwright',
    });
    assertParses(bundle.files);
    const spec = bundle.files.filter((f) => f.kind === 'spec').map((f) => f.content).join('\n');
    assert.doesNotMatch(spec, /api\/health/);
    assert.doesNotMatch(spec, /QULIB_API_PROBE_PATH/);
    assert.match(spec, /fetch\('\/api\/admin\/stats', \{ method: 'GET' \}\)/);
    assert.match(spec, /fetch\('\/api\/documents\/7', \{ method: 'DELETE' \}\)/);
    assert.match(spec, /resolvePersonaStorageStatePath\('lead-reviewer'\)/);
    assert.match(spec, /resolvePersonaStorageStatePath\('session-host'\)/);
    assert.match(spec, /toBe\(200\)/);
    assert.match(spec, /toBe\(403\)/);
  });

  it('playwright: an API/RBAC scenario with no resolvable endpoint fails instead of probing /api/health', () => {
    const bundle = compileExecutableSpecBundle({
      manifest: buildCypressB2cManifest(),
      targetRunner: 'playwright',
      features: [
        {
          path: 'BE/admin/vague.feature',
          content: [
            '@be',
            'Feature: Vague',
            '',
            '  @p1 @ac-ADM-012',
            '  Scenario: Protected endpoint rejects guests',
            '    Given an api client without a session',
            '    When the client calls the protected endpoint',
            '    Then the server responds with status 401',
          ].join('\n'),
        },
      ],
    });
    assertParses(bundle.files);
    const spec = bundle.files.filter((f) => f.kind === 'spec').map((f) => f.content).join('\n');
    assert.doesNotMatch(spec, /api\/health/);
    assert.match(spec, /throw new Error\('qulib: no resolvable endpoint/);
  });

  it('cypress: When steps issue the named request; Then steps assert on that response, never /api/health', () => {
    const bundle = compileExecutableSpecBundle({
      manifest: buildCypressB2cManifest(),
      features: [API_FEATURE],
      targetRunner: 'cypress-cucumber',
    });
    assertParses(bundle.files);
    const steps = bundle.files.filter((f) => f.kind === 'step_definitions').map((f) => f.content).join('\n');
    assert.doesNotMatch(steps, /api\/health/);
    assert.match(steps, /cy\.request\(\{ method: 'GET', url: '\/api\/admin\/stats', failOnStatusCode: false \}\)\.as\('qulibApiResponse'\)/);
    assert.match(steps, /cy\.request\(\{ method: 'DELETE', url: '\/api\/documents\/7', failOnStatusCode: false \}\)\.as\('qulibApiResponse'\)/);
    assert.match(steps, /cy\.get\('@qulibApiResponse'\)\.its\('status'\)\.should\('equal', 403\)/);
    assert.match(steps, /const personaId = typeof param0 === 'string' && param0 \? param0/);
    assert.match(steps, /ensureAuthenticatedSession\(\{ personaId \}\)/);
  });
});

describe('compiled Cypress auth helper validates a real authenticated identity', () => {
  it('rejects 401/403 identity responses, login-page redirects, and checks the requested role', () => {
    const helper = __testing.buildCypressAuthSupport(buildCypressB2cManifest());
    assert.doesNotMatch(helper, /'be\.lessThan', 500/, 'a <500 health check accepts 401/403 as valid');
    assert.match(helper, /QULIB_IDENTITY_PATH/);
    assert.match(helper, /\.its\('status'\)\.should\('equal', 200\)|expect\(res\.status\)\.to\.equal\(200\)/);
    assert.match(helper, /options\.role/);
    assert.match(helper, /should\('not\.match', \/\\\/\(\?:login\|sign-\?in\)/);
    assert.deepEqual(validateSpecCode(helper).errors, []);
  });
});

describe('compiled Playwright UI role tests apply the persona session', () => {
  it('each role scenario gets its own browser context with that persona storageState', () => {
    const bundle = compileExecutableSpecBundle({
      manifest: buildCypressB2cManifest(),
      targetRunner: 'playwright',
      features: [
        {
          path: 'FE/documents/review.feature',
          content: [
            '@fe',
            'Feature: Document review',
            '',
            '  @p1 @ac-DOC-010',
            '  Scenario: Reviewer opens the review queue',
            '    Given a "Lead Reviewer" persona is signed in',
            '    When the persona opens the review queue',
            '    Then the review queue is shown',
            '',
            '  @p1 @ac-DOC-011',
            '  Scenario: Host opens the session board',
            '    Given a "Session Host" persona is signed in',
            '    When the persona opens the session board',
            '    Then the session board is shown',
          ].join('\n'),
        },
      ],
    });
    assertParses(bundle.files);
    const spec = bundle.files.filter((f) => f.kind === 'spec').map((f) => f.content).join('\n');
    assert.doesNotMatch(spec, /void personaPath/);
    assert.match(spec, /browser\.newContext\(\{[^}]*storageState: resolvePersonaStorageStatePath\('lead-reviewer'\)/);
    assert.match(spec, /browser\.newContext\(\{[^}]*storageState: resolvePersonaStorageStatePath\('session-host'\)/);
    assert.match(spec, /not\.toHaveURL/);
    const fixture = bundle.files.find((f) => f.relativePath === 'tests/support/auth-fixture.ts')!;
    assert.match(fixture.content, /existsSync/);
    assert.match(fixture.content, /throw new Error/);
  });
});
