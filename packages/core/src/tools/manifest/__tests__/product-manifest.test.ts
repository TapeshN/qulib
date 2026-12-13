import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QulibProductManifestSchema,
  VaultRefSchema,
  compileStandardsCapsule,
  createDefaultProductManifest,
  inferProductManifestFromRepo,
  validateArtifactAgainstStandards,
} from '../../../index.js';
import {
  runManifestCapsule,
  runManifestCheckArtifact,
  runManifestInit,
  runManifestValidate,
} from '../../../cli/manifest-run.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CORE_ROOT = resolve(HERE, '..', '..', '..', '..');
const CLI_DIST = join(CORE_ROOT, 'dist', 'cli', 'index.js');

// Dynamically assembled synthetic secret fixtures so static secret scanners never flag test source
const SYNTH_SK_TOKEN = ['sk_', 'live_', 'acme1234567890abcdef'].join('');
const SYNTH_GHP_TOKEN = ['ghp_', 'acme1234567890abcdef1234'].join('');
const SYNTH_GLPAT_TOKEN = ['glpat-', 'acme1234567890abcdef'].join('');
const SYNTH_JWT_TOKEN = ['eyJ', 'hbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjM0NSJ9', '.', 'syntheticSig123'].join('');
const SYNTH_USERINFO_URL = ['https://', 'admin', ':', 'hunter2secret', '@staging.example.com'].join('');
const SYNTH_PEM_LINE = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qulib-manifest-test-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('VaultRefSchema & QulibProductManifestSchema', () => {
  it('accepts valid secret-free vault:// references and rejects traversal or raw tokens', () => {
    assert.equal(VaultRefSchema.safeParse('vault://staging/acme-shop/admin').success, true);
    assert.equal(VaultRefSchema.safeParse('vault://prod/example.saas_api/token-1').success, true);

    assert.equal(VaultRefSchema.safeParse('vault://staging/../secret').success, false);
    assert.equal(VaultRefSchema.safeParse('vault://staging//double').success, false);
    assert.equal(VaultRefSchema.safeParse('vault://staging/trailing/').success, false);
    assert.equal(VaultRefSchema.safeParse('https://vault.example.com/secret').success, false);
    assert.equal(VaultRefSchema.safeParse(SYNTH_SK_TOKEN).success, false);
    assert.equal(VaultRefSchema.safeParse('').success, false);
  });

  it('validates createDefaultProductManifest defaults and full multi-tool manifests', () => {
    const defaults = createDefaultProductManifest();
    assert.equal(defaults.schemaVersion, '1.0');
    assert.equal(QulibProductManifestSchema.safeParse(defaults).success, true);

    const full = createDefaultProductManifest({
      product: {
        name: 'acme-shop',
        surfaces: ['web', 'api'],
        frameworks: { frontend: ['nextjs', 'react'], backend: ['express'] },
        releaseCadence: 'daily',
      },
      environments: [
        {
          id: 'staging',
          name: 'Staging',
          tier: 'staging',
          url: 'https://staging.example.com',
          access: 'protected',
          authStrategy: 'oidc_sso',
          credentialRef: 'vault://staging/acme-shop/qa-user',
        },
        {
          id: 'preview',
          name: 'Unconfigured Preview',
          tier: 'preview',
          url: null,
          access: 'public',
        },
      ],
      infra: {
        cloudHosts: ['vercel', 'aws'],
        database: 'postgresql',
        authProvider: 'oidc',
        networkWaf: ['cloudflare'],
        primaryRegion: 'us-east-1',
      },
      tools: {
        vcs: [
          {
            id: 'web-repo',
            provider: 'github',
            label: 'Acme Shop Web',
            repoUrl: 'https://github.com/example-org/acme-shop',
            defaultBranch: 'main',
            scopeTag: 'monorepo',
            accessTier: 'tier1_read',
            credentialRef: 'vault://vcs/acme-shop/read-token',
          },
        ],
        tracker: {
          provider: 'linear',
          projectOrBoard: 'ACME-QA',
          publishPolicy: 'manual_one_click',
          externalTestPlanId: 'PLAN-101',
          credentialRef: 'vault://tracker/acme-shop/linear',
        },
        telemetry: [
          {
            provider: 'sentry',
            projectRef: 'acme-shop-web',
            credentialRef: 'vault://telemetry/acme-shop/sentry',
          },
        ],
        cicd: [
          {
            provider: 'github-actions',
            workflowOrBranch: '.github/workflows/ci.yml',
            targetTier: 'staging',
          },
        ],
      },
    });

    const parsed = QulibProductManifestSchema.safeParse(full);
    assert.equal(parsed.success, true);
  });

  it('rejects raw URLs containing username:password@, token query params, API key prefixes, JWTs, and inline secret keys', () => {
    const base = createDefaultProductManifest({
      product: {
        name: 'acme-shop',
        surfaces: ['web'],
        frameworks: { frontend: ['nextjs'], backend: [] },
      },
    });

    // 1. Embedded URL userinfo
    const withUserinfo = {
      ...base,
      environments: [
        {
          id: 'stg',
          name: 'Staging',
          tier: 'staging' as const,
          url: SYNTH_USERINFO_URL,
          access: 'protected' as const,
        },
      ],
    };
    assert.equal(QulibProductManifestSchema.safeParse(withUserinfo).success, false);

    // 2. Credential query parameter in URL
    const withSecretQuery = {
      ...base,
      environments: [
        {
          id: 'stg',
          name: 'Staging',
          tier: 'staging' as const,
          url: `https://staging.example.com/?api_key=${['abc123', '456789'].join('')}`,
          access: 'protected' as const,
        },
      ],
    };
    assert.equal(QulibProductManifestSchema.safeParse(withSecretQuery).success, false);

    // 3. Raw secret prefixes across strings
    for (const secretSample of [SYNTH_SK_TOKEN, SYNTH_GHP_TOKEN, SYNTH_GLPAT_TOKEN, SYNTH_JWT_TOKEN]) {
      const tainted = {
        ...base,
        standards: {
          ...base.standards,
          codeAndPr: {
            ...base.standards.codeAndPr,
            agentRulesMarkdown: `Use token ${secretSample} for staging`,
          },
        },
      };
      assert.equal(
        QulibProductManifestSchema.safeParse(tainted).success,
        false,
        `Expected schema to reject secret sample prefix`
      );
    }

    // 4. Inline secret object fields rejected via .strict()
    const withInlineSecretField = {
      ...base,
      environments: [
        {
          id: 'stg',
          name: 'Staging',
          tier: 'staging',
          url: 'https://staging.example.com',
          access: 'protected',
          password: 'not-allowed-inline-secret',
        },
      ],
    };
    assert.equal(QulibProductManifestSchema.safeParse(withInlineSecretField).success, false);

    const withTopLevelApiKey = {
      ...base,
      apiKey: 'inline-secret-field',
    };
    assert.equal(QulibProductManifestSchema.safeParse(withTopLevelApiKey).success, false);

    // 5. agentRulesMarkdown > 4000 chars rejected
    const tooLongRules = {
      ...base,
      standards: {
        ...base.standards,
        codeAndPr: {
          ...base.standards.codeAndPr,
          agentRulesMarkdown: 'a'.repeat(4001),
        },
      },
    };
    assert.equal(QulibProductManifestSchema.safeParse(tooLongRules).success, false);
  });
});

describe('inferProductManifestFromRepo', () => {
  it('infers a Playwright + Next.js + OpenAPI + GitHub Actions manifest and sanitizes AGENTS.md', async () => {
    await withTempDir(async (repoDir) => {
      await mkdir(join(repoDir, 'app', 'api', 'orders'), { recursive: true });
      await mkdir(join(repoDir, 'app', 'checkout'), { recursive: true });
      await mkdir(join(repoDir, '.github', 'workflows'), { recursive: true });
      await mkdir(join(repoDir, 'tests', 'page-objects'), { recursive: true });

      await writeFile(
        join(repoDir, 'package.json'),
        JSON.stringify(
          {
            name: '@acme/acme-shop',
            repository: 'https://github.com/example-org/acme-shop.git',
            dependencies: {
              next: '15.0.0',
              react: '19.0.0',
              zod: '4.0.0',
              '@sentry/nextjs': '8.0.0',
              '@clerk/nextjs': '6.0.0',
              '@neondatabase/serverless': '1.0.0',
            },
            devDependencies: {
              '@playwright/test': '1.50.0',
              typescript: '5.7.0',
            },
          },
          null,
          2
        )
      );
      await writeFile(join(repoDir, 'next.config.mjs'), 'export default {};\n');
      await writeFile(join(repoDir, 'vercel.json'), '{}\n');
      await writeFile(join(repoDir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n');
      await writeFile(join(repoDir, 'app', 'layout.tsx'), 'export default function L({children}:any){return children;}\n');
      await writeFile(join(repoDir, 'app', 'checkout', 'page.tsx'), 'export default function P(){return <main/>;}\n');
      await writeFile(
        join(repoDir, 'app', 'api', 'orders', 'route.ts'),
        'export async function GET() { return Response.json({ ok: true }); }\n'
      );
      await writeFile(
        join(repoDir, 'openapi.yaml'),
        'openapi: 3.0.0\ninfo:\n  title: Acme Shop API\n  version: 1.0.0\npaths:\n  /api/orders:\n    get:\n      summary: List orders\n'
      );
      await writeFile(join(repoDir, '.github', 'workflows', 'ci-staging.yml'), 'name: CI Staging\n');
      await writeFile(join(repoDir, 'tests', 'page-objects', 'CheckoutPage.ts'), 'export class CheckoutPage {}\n');
      await writeFile(
        join(repoDir, 'AGENTS.md'),
        [
          '# Engineering Rules',
          '- Always use data-testid in kebab-case.',
          '- Contact qa-lead@example.com for staging access.',
          `- Never commit ${SYNTH_SK_TOKEN} or ${SYNTH_USERINFO_URL} into specs.`,
          '- Poll UI state instead of hard waits.',
        ].join('\n')
      );

      const manifest = await inferProductManifestFromRepo({
        repoPath: repoDir,
        stagingUrl: 'https://staging.example.com',
        productionUrl: 'https://app.example.com',
      });

      assert.equal(manifest.schemaVersion, '1.0');
      assert.equal(manifest.product.name, 'acme-shop');
      assert.ok(manifest.product.surfaces.includes('web'));
      assert.ok(manifest.product.surfaces.includes('api'));
      assert.ok(manifest.product.frameworks.frontend.includes('nextjs'));
      assert.ok(manifest.product.frameworks.frontend.includes('react'));
      assert.equal(manifest.standards.fe.runner, 'playwright');
      assert.equal(manifest.standards.spec.format, 'playwright_ts');
      assert.equal(manifest.standards.fe.pattern, 'page-object-model');
      assert.equal(manifest.standards.be.clientPattern, 'openapi-contract');
      assert.equal(manifest.standards.be.requireJsonSchemaValidation, true);
      assert.ok(manifest.infra.cloudHosts.includes('vercel'));
      assert.equal(manifest.infra.database, 'postgresql');
      assert.equal(manifest.infra.authProvider, 'clerk');
      assert.equal(manifest.tools.telemetry.some((t) => t.provider === 'sentry'), true);
      assert.equal(manifest.tools.cicd.some((c) => c.provider === 'github-actions' && c.targetTier === 'staging'), true);
      assert.equal(manifest.tools.vcs[0]?.provider, 'github');
      assert.equal(manifest.environments.length, 2);
      assert.equal(manifest.environments[0]?.url, 'https://staging.example.com');

      const rules = manifest.standards.codeAndPr.agentRulesMarkdown;
      assert.ok(rules.includes('Always use data-testid in kebab-case.'));
      assert.ok(rules.length <= 3000);
      assert.equal(rules.includes('qa-lead@example.com'), false, 'emails must be scrubbed');
      assert.equal(rules.includes(SYNTH_SK_TOKEN), false, 'API keys must be scrubbed');
      assert.equal(rules.includes('hunter2secret'), false, 'URL passwords must be scrubbed');
      assert.equal(QulibProductManifestSchema.safeParse(manifest).success, true);
    });
  });

  it('infers a Cypress + Cucumber BDD layout with Azure Pipelines and B2C OIDC', async () => {
    await withTempDir(async (repoDir) => {
      await mkdir(join(repoDir, 'cypress', 'e2e'), { recursive: true });
      await mkdir(join(repoDir, 'cypress', 'support'), { recursive: true });

      await writeFile(
        join(repoDir, 'package.json'),
        JSON.stringify(
          {
            name: 'example-saas',
            dependencies: {
              react: '18.3.0',
              '@azure/msal-browser': '3.0.0',
            },
            devDependencies: {
              cypress: '13.15.0',
              '@badeball/cypress-cucumber-preprocessor': '21.0.0',
            },
          },
          null,
          2
        )
      );
      await writeFile(
        join(repoDir, 'cypress', 'e2e', 'checkout.feature'),
        '@fe\nFeature: Checkout\n  Scenario: Complete purchase\n    Given I open the cart\n'
      );
      await writeFile(join(repoDir, 'cypress', 'support', 'commands.ts'), 'export {};\n');
      await writeFile(join(repoDir, 'azure-pipelines.yml'), 'trigger:\n  - main\n');

      const manifest = await inferProductManifestFromRepo({ repoPath: repoDir });

      assert.equal(manifest.product.name, 'example-saas');
      assert.equal(manifest.standards.fe.runner, 'cypress-cucumber');
      assert.equal(manifest.standards.spec.format, 'gherkin_bdd');
      assert.equal(manifest.standards.fe.pattern, 'commands');
      assert.equal(manifest.infra.authProvider, 'azure-b2c');
      assert.equal(manifest.standards.be.authInjection, 'oidc-bearer-helper');
      assert.ok(manifest.infra.cloudHosts.includes('azure'));
      assert.equal(manifest.tools.cicd.some((c) => c.provider === 'azure-pipelines'), true);
    });
  });

  it('ignores symlinked AGENTS.md escaping the repository root', async () => {
    await withTempDir(async (outerDir) => {
      const repoDir = join(outerDir, 'repo');
      const outsideFile = join(outerDir, 'outside-secret.md');
      await mkdir(repoDir, { recursive: true });
      await writeFile(outsideFile, 'TOP SECRET OUTSIDE REPO CONTENT\n');
      await writeFile(join(repoDir, 'package.json'), JSON.stringify({ name: 'acme-shop' }));
      await symlink(outsideFile, join(repoDir, 'AGENTS.md'));

      const manifest = await inferProductManifestFromRepo({ repoPath: repoDir });
      assert.equal(manifest.standards.codeAndPr.agentRulesMarkdown.includes('OUTSIDE REPO'), false);
    });
  });
});

describe('compileStandardsCapsule', () => {
  it('compiles deterministically and guarantees <= 4096 UTF-8 bytes even with multi-byte agentRulesMarkdown', () => {
    const multiByteRules = `${'Rule: prefer deterministic selectors — ✅ 日本語テスト\n'.repeat(120)}`.slice(0, 3950);
    const manifest = createDefaultProductManifest({
      product: {
        name: 'acme-shop',
        surfaces: ['web', 'api'],
        frameworks: { frontend: ['nextjs'], backend: ['express'] },
      },
      standards: {
        ...createDefaultProductManifest().standards,
        codeAndPr: {
          ...createDefaultProductManifest().standards.codeAndPr,
          agentRulesMarkdown: multiByteRules,
        },
      },
    });

    const first = compileStandardsCapsule(manifest);
    const second = compileStandardsCapsule(manifest);

    assert.equal(first.markdown, second.markdown);
    assert.equal(first.sha256, second.sha256);
    assert.match(first.sha256, /^[a-f0-9]{64}$/);
    assert.equal(first.byteLength, Buffer.byteLength(first.markdown, 'utf8'));
    assert.ok(first.byteLength <= 4096, `Expected <= 4096 bytes, got ${first.byteLength}`);
    assert.ok(first.markdown.includes('# Standards Capsule: acme-shop'));
    assert.ok(first.markdown.includes('## Agent Rules'));
    assert.equal(first.markdown.includes('\uFFFD'), false, 'must not split multi-byte UTF-8 code points');

    // Custom small maxBytes cap
    const small = compileStandardsCapsule(manifest, { maxBytes: 512 });
    assert.ok(small.byteLength <= 512);
    assert.equal(small.byteLength, Buffer.byteLength(small.markdown, 'utf8'));

    assert.throws(() => compileStandardsCapsule(manifest, { maxBytes: 64 }), /maxBytes/);
  });
});

describe('validateArtifactAgainstStandards', () => {
  const manifest = createDefaultProductManifest({
    product: {
      name: 'acme-shop',
      surfaces: ['web', 'api'],
      frameworks: { frontend: ['nextjs'], backend: ['express'] },
    },
    standards: {
      spec: {
        format: 'gherkin_bdd',
        layers: ['fe', 'api'],
        enforceSingleLayerPerSpec: true,
        requiredTags: ['@smoke'],
        traceabilityTagPrefix: '@REQ-',
      },
      fe: {
        runner: 'playwright',
        pattern: 'page-object-model',
        selectorPriority: ['data-testid', 'aria-role', 'semantic-id', 'text'],
        testIdCasing: 'kebab-case',
        forbidSelectorsInSpecs: true,
        asyncPolicy: 'poll-only-no-hard-waits',
      },
      be: {
        clientPattern: 'openapi-contract',
        authInjection: 'oidc-bearer-helper',
        requireJsonSchemaValidation: true,
        defaultP95BudgetMs: 800,
        fixtureStrategy: 'ephemeral-seed-teardown',
      },
      codeAndPr: {
        commitConvention: 'conventional-commits',
        allowedCommitTypes: ['feat', 'fix', 'test', 'chore'],
        fixBranchPattern: 'fix/{ticket}-{slug}',
        targetBranch: 'main',
        agentRulesMarkdown: '',
      },
      tickets: {
        titleTemplate: '[{severity}] {area}: {summary}',
        severityMapping: {
          critical: 'P0',
          high: 'P1',
          medium: 'P2',
          low: 'P3',
        },
        defaultLabels: ['qa-verified'],
        includeCodeDiffInTicket: false,
      },
    },
  });

  it('validates gherkin_feature for raw selectors, hardcoded URLs, required tags, traceability, and single layer', () => {
    const clean = validateArtifactAgainstStandards(manifest, {
      kind: 'gherkin_feature',
      content: [
        '@smoke @fe @REQ-104',
        'Feature: Cart checkout',
        '  Scenario: Guest submits cart',
        '    Given the guest opens the cart page',
        '    When the guest confirms the order',
        '    Then the order confirmation message is displayed',
      ].join('\n'),
    });
    assert.equal(clean.ok, true);
    assert.deepEqual(clean.violations, []);

    const bad = validateArtifactAgainstStandards(manifest, {
      kind: 'gherkin_feature',
      content: [
        '@fe @api',
        'Feature: Leaky spec',
        '  Scenario: Bad selectors and URL',
        '    Given I visit https://staging.example.com/checkout',
        '    When I click "#submit-btn"',
        '    And I click [data-testid="pay-now"]',
        '    And I use xpath=//button[@id="ok"]',
      ].join('\n'),
    });
    assert.equal(bad.ok, false);
    const codes = bad.violations.map((v) => v.code);
    assert.ok(codes.includes('MISSING_REQUIRED_TAG'));
    assert.ok(codes.includes('MISSING_TRACEABILITY_TAG'));
    assert.ok(codes.includes('MULTI_LAYER_SPEC_VIOLATION'));
    assert.ok(codes.includes('HARDCODED_URL_IN_SPEC'));
    assert.ok(codes.includes('FORBIDDEN_SELECTOR_IN_SPEC'));
    const urlViolation = bad.violations.find((v) => v.code === 'HARDCODED_URL_IN_SPEC');
    assert.equal(urlViolation?.line, 4);
  });

  it('validates test_code for hard waits, testId casing, and secret leaks while allowing alias waits', () => {
    const clean = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'checkout.spec.ts',
      content: [
        "import { test, expect } from '@playwright/test';",
        "test('submits order', async ({ page }) => {",
        "  await page.getByTestId('checkout-submit-btn').click();",
        "  cy.wait('@createOrder');",
        '});',
      ].join('\n'),
    });
    assert.equal(clean.ok, true);

    const bad = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'checkout.spec.ts',
      content: [
        `const apiKey = "${SYNTH_SK_TOKEN}";`,
        "await page.getByTestId('submitOrderBtn').click();",
        'await page.waitForTimeout(3000);',
        'cy.wait(1500);',
        'await sleep(500);',
      ].join('\n'),
    });
    assert.equal(bad.ok, false);
    const codes = bad.violations.map((v) => v.code);
    assert.ok(codes.includes('SECRET_LEAK'));
    assert.ok(codes.includes('TEST_ID_CASING_MISMATCH'));
    assert.equal(bad.violations.filter((v) => v.code === 'HARDCODED_WAIT_FORBIDDEN').length, 3);
  });

  it('validates commit_message and branch_name against codeAndPr standards', () => {
    assert.equal(
      validateArtifactAgainstStandards(manifest, {
        kind: 'commit_message',
        content: 'fix(checkout): prevent duplicate order submission',
      }).ok,
      true
    );

    const badCommit = validateArtifactAgainstStandards(manifest, {
      kind: 'commit_message',
      content: 'updated checkout button',
    });
    assert.equal(badCommit.ok, false);
    assert.equal(badCommit.violations[0]?.code, 'INVALID_CONVENTIONAL_COMMIT');

    const disallowedType = validateArtifactAgainstStandards(manifest, {
      kind: 'commit_message',
      content: 'docs(readme): add notes',
    });
    assert.equal(disallowedType.ok, false);
    assert.equal(disallowedType.violations[0]?.code, 'DISALLOWED_COMMIT_TYPE');

    assert.equal(
      validateArtifactAgainstStandards(manifest, {
        kind: 'branch_name',
        content: 'fix/QA-42-checkout-button',
      }).ok,
      true
    );

    const badBranch = validateArtifactAgainstStandards(manifest, {
      kind: 'branch_name',
      content: 'hotfix/checkout-button',
    });
    assert.equal(badBranch.ok, false);
    assert.equal(badBranch.violations[0]?.code, 'BRANCH_PATTERN_MISMATCH');
  });

  it('validates bug_ticket title template, severity map, diff policy, and secret-free output', () => {
    const cleanTicket = validateArtifactAgainstStandards(manifest, {
      kind: 'bug_ticket',
      content: '# [P1] Checkout: Submit button remains disabled after valid address entry\n\nRepro steps...',
    });
    assert.equal(cleanTicket.ok, true);

    const badTicket = validateArtifactAgainstStandards(manifest, {
      kind: 'bug_ticket',
      content: [
        'Broken checkout page',
        '```diff',
        '- old()',
        '+ new()',
        '```',
        `Token: ${SYNTH_GHP_TOKEN}`,
      ].join('\n'),
    });
    assert.equal(badTicket.ok, false);
    const codes = badTicket.violations.map((v) => v.code);
    assert.ok(codes.includes('TICKET_TITLE_TEMPLATE_MISMATCH'));
    assert.ok(codes.includes('FORBIDDEN_DIFF_IN_TICKET'));
    assert.ok(codes.includes('SECRET_LEAK'));

    const requireDiffManifest = createDefaultProductManifest({
      standards: {
        ...manifest.standards,
        tickets: {
          ...manifest.standards.tickets,
          includeCodeDiffInTicket: true,
        },
      },
    });
    const missingDiff = validateArtifactAgainstStandards(requireDiffManifest, {
      kind: 'bug_ticket',
      content: '[P1] Checkout: Missing diff section',
    });
    assert.equal(missingDiff.ok, false);
    assert.ok(missingDiff.violations.some((v) => v.code === 'MISSING_CODE_DIFF_IN_TICKET'));
  });

  it('validates code_patch structure, added hard waits, and secret leaks', () => {
    const cleanPatch = validateArtifactAgainstStandards(manifest, {
      kind: 'code_patch',
      content: [
        'diff --git a/src/cart.ts b/src/cart.ts',
        '--- a/src/cart.ts',
        '+++ b/src/cart.ts',
        '@@ -1,2 +1,2 @@',
        '-export const retry = 0;',
        '+export const retry = 1;',
      ].join('\n'),
    });
    assert.equal(cleanPatch.ok, true);

    const badPatch = validateArtifactAgainstStandards(manifest, {
      kind: 'code_patch',
      content: [
        'diff --git a/tests/cart.spec.ts b/tests/cart.spec.ts',
        '--- a/tests/cart.spec.ts',
        '+++ b/tests/cart.spec.ts',
        '@@ -1,1 +1,3 @@',
        '+await page.waitForTimeout(2000);',
        `+${SYNTH_PEM_LINE}`,
      ].join('\n'),
    });
    assert.equal(badPatch.ok, false);
    const codes = badPatch.violations.map((v) => v.code);
    assert.ok(codes.includes('HARDCODED_WAIT_FORBIDDEN'));
    assert.ok(codes.includes('SECRET_LEAK'));
  });
});

describe('qulib manifest CLI subcommands', () => {
  it('runs init (refusing path traversal), validate, capsule, and check-artifact cleanly', async () => {
    await withTempDir(async (repoDir) => {
      await writeFile(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'acme-shop',
          dependencies: { next: '15.0.0', react: '19.0.0' },
          devDependencies: { '@playwright/test': '1.50.0' },
        })
      );

      // Path traversal out of repo MUST be refused
      await assert.rejects(
        () =>
          runManifestInit(
            { repo: repoDir, out: '../outside.json', cwd: repoDir },
            () => {}
          ),
        /Security violation/
      );

      // Init valid manifest
      const initOut: string[] = [];
      const initRes = await runManifestInit(
        { repo: repoDir, name: 'acme-shop', json: true, cwd: repoDir },
        (line) => initOut.push(line)
      );
      assert.ok(initRes.outPath.endsWith('qulib.manifest.json'));
      const savedText = await readFile(initRes.outPath, 'utf8');
      assert.equal(QulibProductManifestSchema.safeParse(JSON.parse(savedText)).success, true);

      // Validate valid manifest
      const valOk = await runManifestValidate(
        { file: initRes.outPath, json: true, cwd: repoDir },
        () => {}
      );
      assert.equal(valOk.valid, true);

      // Capsule
      const capRes = await runManifestCapsule(
        { file: initRes.outPath, maxBytes: 4096, json: true, cwd: repoDir },
        () => {}
      );
      assert.ok(capRes.byteLength <= 4096);
      assert.match(capRes.sha256, /^[a-f0-9]{64}$/);

      // Check-artifact via real compiled CLI binary: exit 0 on pass, exit non-zero on violation
      const goodCommitFile = join(repoDir, 'good-commit.txt');
      const badCommitFile = join(repoDir, 'bad-commit.txt');
      await writeFile(goodCommitFile, 'fix(cart): guard null subtotal\n');
      await writeFile(badCommitFile, 'random non-conventional commit\n');

      const cliPass = execFileSync(
        process.execPath,
        [
          CLI_DIST,
          'manifest',
          'check-artifact',
          '--manifest',
          initRes.outPath,
          '--kind',
          'commit_message',
          '--input',
          goodCommitFile,
          '--json',
        ],
        { encoding: 'utf8' }
      );
      assert.equal(JSON.parse(cliPass).ok, true);

      let failedCode: number | undefined;
      try {
        execFileSync(
          process.execPath,
          [
            CLI_DIST,
            'manifest',
            'check-artifact',
            '--manifest',
            initRes.outPath,
            '--kind',
            'commit_message',
            '--input',
            badCommitFile,
            '--json',
          ],
          { encoding: 'utf8' }
        );
      } catch (err) {
        const execErr = err as { status?: number; stdout?: string };
        failedCode = execErr.status;
        const parsedOut = JSON.parse(String(execErr.stdout ?? '{}')) as { ok?: boolean };
        assert.equal(parsedOut.ok, false);
      }
      assert.equal(failedCode, 1, 'check-artifact must exit non-zero on violations');

      // Also verify direct helper check-artifact
      const checkRes = await runManifestCheckArtifact(
        {
          manifest: initRes.outPath,
          kind: 'commit_message',
          input: badCommitFile,
          json: true,
          cwd: repoDir,
        },
        () => {}
      );
      assert.equal(checkRes.ok, false);
    });
  });
});
