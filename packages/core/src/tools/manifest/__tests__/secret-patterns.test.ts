import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  QulibProductManifestSchema,
  createDefaultProductManifest,
  findSecretViolationInString,
} from '../../../schemas/product-manifest.schema.js';
import { AppendCorrectionInputSchema } from '../../learning/ledger.js';
import { validateArtifactAgainstStandards } from '../validate-artifact.js';

/**
 * Secret shapes the manifest / ledger / artifact secret check has to recognise beyond
 * provider-prefixed tokens and HTTP URLs: credentials in non-HTTP connection strings,
 * `password: value` written with a colon (YAML, JSON, prose), and Azure storage keys and SAS
 * signatures. Each positive case is paired with the look-alikes that must stay clean.
 *
 * Every secret-shaped value is assembled at runtime from fragments, so no secret-shaped
 * literal sits in the repository for a scanner (or a reader) to trip over.
 */

const join = (...parts: string[]): string => parts.join('');

// Synthetic credential material (never valid anywhere).
const PASS_MIXED = join('Sup3r', 'Secr3t', 'Pass');
const PASS_SHORT = join('hunt', 'er2');
const PASS_SYMBOL = join('Tr0ub4dor', '&', '3');
const HEX_TOKEN = join('9f8e7d6c', '5b4a3f2e', '1d0c9b8a');
const BASE64_KEY = join('Zm9vYmFyYmF6', 'cXV4cXV1eA', 'c3ludGhldGlj', 'a2V5bWF0ZXJpYWw', '==');
const SAS_SIGNATURE = join('c3ludGhldGljU2ln', 'bmF0dXJlTWF0ZXJpYWw', '%3D');

const url = (scheme: string, userinfo: string, rest: string): string => join(scheme, '://', userinfo, '@', rest);
const keyValue = (key: string, separator: string, value: string): string => join(key, separator, value);
const quotedPair = (key: string, value: string, quote = '"'): string => join(key, ': ', quote, value, quote);

function assertDetected(sample: string, labelPattern: RegExp, name: string): void {
  const hit = findSecretViolationInString(sample);
  assert.ok(hit, `${name}: expected a secret violation`);
  assert.match(hit, labelPattern, `${name}: unexpected label "${hit}"`);
}

function assertClean(sample: string, name: string = sample): void {
  assert.equal(findSecretViolationInString(sample), null, `${name}: must not be flagged`);
}

describe('manifest secret check — connection strings', () => {
  it('detects a password in a non-HTTP connection string', () => {
    const cases: Array<[string, string]> = [
      ['postgres', url('postgres', join('app_user', ':', PASS_MIXED), 'db.internal.example:5432/app')],
      ['postgresql', url('postgresql', join('app_user', ':', PASS_MIXED), 'db.internal.example/app?sslmode=require')],
      ['mysql', url('mysql', join('root', ':', PASS_SHORT), '127.0.0.1:3306/shop')],
      ['mongodb+srv', url('mongodb+srv', join('svc', ':', PASS_SYMBOL), 'cluster0.example.net/app')],
      ['amqps', url('amqps', join('worker', ':', PASS_MIXED), 'mq.internal.example:5671/vhost')],
      ['redis with empty user', url('redis', join(':', PASS_MIXED), 'cache.internal.example:6379/0')],
      ['inside prose', join('Connect with ', url('postgres', join('qa', ':', PASS_SHORT), 'db.example.test/app'), ' before running the suite.')],
    ];
    for (const [name, sample] of cases) {
      assertDetected(sample, /connection-string userinfo/, name);
    }
  });

  it('detects bare userinfo in any scheme', () => {
    assertDetected(url('redis', HEX_TOKEN, 'cache.internal.example:6379'), /connection-string userinfo/, 'redis token');
    assertDetected(url('ftp', 'deploy', 'files.example.test/releases'), /connection-string userinfo/, 'ftp user');
    assertDetected(url('ssh', 'deploy', 'bastion.example.test'), /connection-string userinfo/, 'ssh user');
  });

  it('keeps HTTP(S) URLs on their existing labels', () => {
    assertDetected(
      url('https', join('admin', ':', PASS_MIXED), 'staging.example.com'),
      /embedded URL credentials/,
      'https user:pass'
    );
    assertDetected(url('https', 'admin', 'staging.example.com'), /embedded URL userinfo/, 'https user');
  });

  it('leaves credential-free URIs and the conventional git SSH user alone', () => {
    for (const sample of [
      'ssh://git@github.com/acme/shop.git',
      'git+ssh://git@github.com/acme/shop.git',
      'redis://localhost:6379/0',
      'postgres://db.internal.example:5432/app',
      'mongodb+srv://cluster0.example.net/app',
      's3://release-bucket/builds/app@2.1.0.tgz',
      'file:///tmp/reports/qa@nightly.json',
      'mailto:qa@example.com',
      'Contact qa@example.com or see docs://handbook/onboarding',
      'vault://staging/acme-shop/reviewer',
      'npm:@acme/shop-web',
      'Use node:fs and jsr:@std/path in helpers.',
    ]) {
      assertClean(sample);
    }
  });
});

describe('manifest secret check — password written with a colon', () => {
  const KEYS = ['password', 'passwd', 'api_key', 'apiKey', 'client_secret', 'clientSecret', 'access_token', 'accessToken', 'refresh_token', 'refreshToken', 'private_key', 'privateKey'];

  it('detects JSON-style and quoted assignments for every credential key', () => {
    for (const key of KEYS) {
      assertDetected(join('{"', key, '": "', PASS_MIXED, '"}'), /inline secret assignment/, `json ${key}`);
      assertDetected(join(key, ": '", PASS_SYMBOL, "'"), /inline secret assignment/, `single-quoted ${key}`);
    }
    assertDetected(join('{ username: "qa", password: "', PASS_SHORT, '" }'), /inline secret assignment/, 'object literal');
    assertDetected(join('"password" : "', 'letmein', 'now"'), /inline secret assignment/, 'letters-only quoted value');
  });

  it('detects YAML-style and prose assignments', () => {
    assertDetected(keyValue('password', ': ', PASS_SHORT), /inline secret assignment/, 'yaml password');
    assertDetected(keyValue('PASSWORD', ': ', PASS_MIXED), /inline secret assignment/, 'upper-case key');
    assertDetected(keyValue('client_secret', ': ', HEX_TOKEN), /inline secret assignment/, 'yaml client_secret');
    assertDetected(keyValue('password', ':', PASS_SYMBOL), /inline secret assignment/, 'no space after colon');
    assertDetected(
      join('Log in as qa-admin, ', keyValue('password', ': ', PASS_MIXED), '. Then open Settings.'),
      /inline secret assignment/,
      'prose in a ticket'
    );
    assertDetected(join('  ', keyValue('password', ': ', join('123', '456'))), /inline secret assignment/, 'digits only');
  });

  it('still detects the "=" form it always did', () => {
    assertDetected(keyValue('password', '=', PASS_MIXED), /inline secret assignment/, 'equals');
  });

  it('leaves types, references, placeholders, labels and selectors alone', () => {
    for (const sample of [
      'password: string;',
      'password?: string',
      '  password: string | null,',
      'password: z.string().min(8),',
      'password: resolvedCreds.password,',
      'password: process.env.QA_PASSWORD,',
      "password: Cypress.env('QULIB_PASS_ADMIN'),",
      'password: loginPassphrase,',
      'password: `${prefix}${suffix}`,',
      // Quoted placeholders, references, masks, type names and UI labels (assembled, like the
      // positive cases, so the source holds no `key: "literal"` shape at all).
      quotedPair('"password"', '{{PASSWORD}}'),
      quotedPair('"password"', '${QA_PASSWORD}'),
      quotedPair('password', '$QA_PASSWORD'),
      quotedPair('password', '<redacted>'),
      quotedPair('password', '[REDACTED]', "'"),
      quotedPair('password', 'vault://qa/login/admin'),
      quotedPair('"password"', 'string'),
      quotedPair('password', '*'.repeat(8), "'"),
      quotedPair('password', 'x'.repeat(8)),
      join("{ email: 'Email', ", quotedPair('password', 'Password', "'"), ' }'),
      // Login page objects map the same keys to CSS selectors.
      quotedPair('password', '#password', "'"),
      quotedPair('password', '.password-field', "'"),
      quotedPair('password', 'input[name="pass"]', "'"),
      quotedPair('password', '[data-testid="login-password"]', "'"),
      quotedPair('password', "input[type='password']"),
      'password: ********',
      'password: #password',
      'Password: required',
      'Password: Required field',
      'password: at least 8 characters',
      'password: minimum 12 characters, one symbol',
      'password: case-sensitive',
      'password: see the team vault',
      'apiKey: undefined,',
      'accessToken: null',
      "cy.get('input[type=\"password\"]:visible').type(secretFromEnv, { log: false });",
      'input#password:focus { outline: 2px solid; }',
      "inputType: 'password',",
      'Given the member enters a valid password',
      '| field    | value    |',
    ]) {
      assertClean(sample);
    }
  });
});

describe('manifest secret check — Azure storage keys and SAS signatures', () => {
  it('detects AccountKey= and SharedAccessKey= in a connection string', () => {
    assertDetected(
      join('DefaultEndpointsProtocol=https;AccountName=acmeqa;', keyValue('AccountKey', '=', BASE64_KEY), ';EndpointSuffix=core.windows.net'),
      /AccountKey=/,
      'storage connection string'
    );
    assertDetected(
      join('The staging queue uses ', keyValue('SharedAccessKey', '=', BASE64_KEY), ' for now.'),
      /AccountKey=/,
      'service bus key in prose'
    );
  });

  it('detects a SAS signature in a query string', () => {
    assertDetected(
      join('https://acmeqa.blob.core.windows.net/fixtures/sample.pdf?sv=2022-11-02&sp=r&se=2030-01-01', '&', keyValue('sig', '=', SAS_SIGNATURE)),
      /SAS signature/,
      'blob URL'
    );
    assertDetected(join('Append ?sv=2022-11-02&sp=r&', keyValue('sig', '=', SAS_SIGNATURE), ' to the fixture URL.'), /SAS signature/, 'prose');
    assertDetected(join('?', keyValue('sig', '=', SAS_SIGNATURE)), /SAS signature/, 'first parameter');
  });

  it('leaves placeholders and look-alikes alone', () => {
    for (const sample of [
      'AccountName=acmeqa;EndpointSuffix=core.windows.net',
      'AccountKey=<storage-key>',
      'AccountKey=[REDACTED]',
      'AccountKey=${STORAGE_KEY}',
      'AccountKey=$STORAGE_KEY',
      'Rotate the AccountKey every 90 days.',
      '?sv=2022-11-02&sp=r&sig=[REDACTED]',
      '?sig=<signature>',
      '&sig=short',
      'const sig=computeSignatureForOutgoingRequest(payload);',
      'design=responsive&signal=strong',
    ]) {
      assertClean(sample);
    }
  });
});

describe('manifest secret check — the new shapes are enforced where the check is wired', () => {
  const pgUrl = url('postgres', join('app_user', ':', PASS_MIXED), 'db.internal.example:5432/app');

  it('manifest schema rejects them in string fields', () => {
    const base = createDefaultProductManifest();
    for (const database of [pgUrl, join('Azure Storage (', keyValue('AccountKey', '=', BASE64_KEY), ')')]) {
      const result = QulibProductManifestSchema.safeParse({ ...base, infra: { ...base.infra, database } });
      assert.equal(result.success, false);
    }
    const prose = QulibProductManifestSchema.safeParse({
      ...base,
      standards: {
        ...base.standards,
        codeAndPr: {
          ...base.standards.codeAndPr,
          agentRulesMarkdown: join('- Staging login: qa-admin, ', keyValue('password', ': ', PASS_MIXED)),
        },
      },
    });
    assert.equal(prose.success, false);
    assert.equal(
      QulibProductManifestSchema.safeParse({ ...base, infra: { ...base.infra, database: 'PostgreSQL 16 (managed)' } }).success,
      true
    );
  });

  it('correction ledger input rejects them', () => {
    const record = {
      category: 'api_contract' as const,
      mistake: 'Seeded the API client with a hardcoded login',
      correction: 'Read the login from the vault reference',
      ruleDirective: 'Resolve API logins from vault references only.',
    };
    assert.equal(AppendCorrectionInputSchema.safeParse(record).success, true);
    assert.equal(
      AppendCorrectionInputSchema.safeParse({ ...record, mistake: join('Used ', pgUrl, ' in the fixture') }).success,
      false
    );
    assert.equal(
      AppendCorrectionInputSchema.safeParse({
        ...record,
        correction: join('Removed ', keyValue('password', ': ', PASS_SHORT), ' from the page object'),
      }).success,
      false
    );
  });

  it('artifact validation flags them with the line number', () => {
    const manifest = createDefaultProductManifest();
    const ticket = validateArtifactAgainstStandards(manifest, {
      kind: 'bug_ticket',
      content: [
        '# [P1] Checkout: Submit button remains disabled after valid address entry',
        '',
        'Repro steps:',
        join('1. Log in as qa-admin, ', keyValue('password', ': ', PASS_MIXED)),
        join('2. Fixture: https://acmeqa.blob.core.windows.net/f/a.pdf?sv=2022-11-02&', keyValue('sig', '=', SAS_SIGNATURE)),
      ].join('\n'),
    });
    const leaks = ticket.violations.filter((v) => v.code === 'SECRET_LEAK');
    assert.deepEqual(
      leaks.map((v) => v.line),
      [4, 5]
    );

    const code = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'login.spec.ts',
      content: [
        "import { test } from '@playwright/test';",
        "test('logs in', async ({ page }) => {",
        join("  await login(page, { username: 'qa-admin', password: '", PASS_SYMBOL, "' });"),
        '});',
      ].join('\n'),
    });
    assert.deepEqual(
      code.violations.filter((v) => v.code === 'SECRET_LEAK').map((v) => v.line),
      [3]
    );

    const cleanCode = validateArtifactAgainstStandards(manifest, {
      kind: 'test_code',
      fileName: 'login.spec.ts',
      content: [
        "import { test } from '@playwright/test';",
        'interface Credentials { username: string; password: string; }',
        "test('logs in', async ({ page }) => {",
        '  const creds: Credentials = { username: process.env.QA_USER ?? "", password: process.env.QA_PASS ?? "" };',
        '  await login(page, { username: creds.username, password: creds.password });',
        '});',
      ].join('\n'),
    });
    assert.deepEqual(cleanCode.violations.filter((v) => v.code === 'SECRET_LEAK'), []);
  });
});
