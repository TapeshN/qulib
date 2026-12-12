import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { validateSpecCode } from '../../../adapters/validate-specs.js';
import {
  PRODUCT_NAME_MAX_LENGTH,
  QulibProductManifestSchema,
  createDefaultProductManifest,
  type QulibProductManifest,
} from '../../../schemas/product-manifest.schema.js';
import { inferProductManifestFromRepo } from '../../manifest/infer.js';
import {
  __testing,
  compileExecutableSpecBundle,
  type CompiledExecutableFile,
  type ExecutableTargetRunner,
} from '../compile-executable.js';
import { compileCypressCapabilityProfile } from '../cypress-capabilities.js';

/**
 * The executable spec compiler writes Cypress / Playwright source that the user then runs.
 * Manifest and scenario text is untrusted (an MCP client supplies both), so none of it may
 * ever become code. These tests assert that at two layers: the manifest schema refuses unsafe
 * product names, and the emitters neutralise whatever text they are handed regardless.
 */

const MARKER = 'qulibInjectedMarker';
const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);
const RUNNERS: ExecutableTargetRunner[] = ['cypress-cucumber', 'playwright'];

/** Identifier tokens of a TypeScript source, i.e. everything that is neither comment nor string content. */
function identifierTokens(source: string): string[] {
  const scanner = ts.createScanner(ts.ScriptTarget.ES2022, true, ts.LanguageVariant.Standard, source);
  const identifiers: string[] = [];
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.Identifier) identifiers.push(scanner.getTokenText());
  }
  return identifiers;
}

function assertTextNeverBecameCode(file: Pick<CompiledExecutableFile, 'relativePath' | 'content'>): void {
  const parsed = validateSpecCode(file.content);
  assert.deepEqual(parsed.errors, [], `${file.relativePath} must parse as TypeScript`);
  assert.equal(
    identifierTokens(file.content).includes(MARKER),
    false,
    `${file.relativePath}: injected text escaped its comment or string literal and became code`
  );
}

function manifestFor(runner: ExecutableTargetRunner): QulibProductManifest {
  const defaults = createDefaultProductManifest();
  return createDefaultProductManifest({
    standards: {
      ...defaults.standards,
      fe: { ...defaults.standards.fe, runner: runner === 'playwright' ? 'playwright' : 'cypress-cucumber' },
    },
  });
}

/** Deliberately skips the schema so the emitters can be handed a name the schema would refuse. */
function withUnvalidatedProductName(name: string): QulibProductManifest {
  const base = createDefaultProductManifest();
  return { ...base, product: { ...base.product, name } };
}

describe('executable spec compiler — manifest and scenario text never becomes code', () => {
  it('schema refuses product names carrying comment terminators, line breaks or other unsafe characters', () => {
    const unsafeNames = [
      `acme */ ${MARKER}(); /*`,
      'acme /* shop',
      `acme\n${MARKER}();`,
      'acme\rshop',
      `acme${LINE_SEPARATOR}shop`,
      `acme${PARAGRAPH_SEPARATOR}shop`,
      'acme\tshop',
      'acme`shop`',
      "acme'shop",
      'acme"shop',
      'acme\\shop',
      'acme ${shop}',
      'acme <script>',
      '# acme',
      '-acme',
      '.acme',
      '..',
      ' acme',
      'acme ',
      'a'.repeat(PRODUCT_NAME_MAX_LENGTH + 1),
      '',
    ];
    for (const name of unsafeNames) {
      const result = QulibProductManifestSchema.safeParse(withUnvalidatedProductName(name));
      assert.equal(result.success, false, `product.name ${JSON.stringify(name)} must be rejected`);
    }

    // The compiler validates its manifest, so an unsafe name never reaches an emitter.
    assert.throws(
      () =>
        compileExecutableSpecBundle({
          manifest: withUnvalidatedProductName(`acme */ ${MARKER}(); /*`),
          features: [{ path: 'FE/docs/a.feature', content: 'Feature: A\n\n  Scenario: B\n    Given a thing\n' }],
        }),
      /product\.name/
    );
  });

  it('schema still accepts ordinary product names', () => {
    const fineNames = [
      'acme-shop',
      'Acme Shop',
      'acme_shop.v2',
      'Acme Shop 2.0',
      'untitled-product',
      'unnamed-product',
      'Caf\u00e9 Manager',
      '7 Wonders',
      'a',
      'a'.repeat(PRODUCT_NAME_MAX_LENGTH),
    ];
    for (const name of fineNames) {
      const result = QulibProductManifestSchema.safeParse(withUnvalidatedProductName(name));
      assert.equal(result.success, true, `product.name ${JSON.stringify(name)} must be accepted`);
    }
  });

  it('emitters keep a hostile product name inside the header comment even when the schema is bypassed', () => {
    const hostileNames = [
      `acme */ ${MARKER}(); /*`,
      `acme\n${MARKER}();\n/*`,
      `acme\r${MARKER}();`,
      `acme${LINE_SEPARATOR}*/${MARKER}();/*`,
      `acme *\u200b/ ${MARKER}()`,
      `*/${MARKER}()//`,
    ];
    // The Cypress emitter derives a capability profile (which validates its manifest), so it is
    // handed one built from a valid manifest: only the header text under test is hostile.
    const benign = createDefaultProductManifest();
    const validProfile = compileCypressCapabilityProfile(benign);
    const headerLineCount = (content: string) => content.slice(0, content.indexOf('*/')).split('\n').length;
    const benignHeaderLines = {
      cypress: headerLineCount(__testing.buildCypressAuthSupport(benign, validProfile)),
      playwright: headerLineCount(__testing.buildPlaywrightAuthSupport(benign)),
    };
    for (const name of hostileNames) {
      const manifest = withUnvalidatedProductName(name);
      for (const [runner, content] of [
        ['cypress', __testing.buildCypressAuthSupport(manifest, validProfile)],
        ['playwright', __testing.buildPlaywrightAuthSupport(manifest)],
      ] as const) {
        assertTextNeverBecameCode({
          relativePath: `${runner} auth support for ${JSON.stringify(name)}`,
          content,
        });
        assert.equal(
          headerLineCount(content),
          benignHeaderLines[runner],
          `${runner}: the name must not add lines to, or end, the header comment`
        );
      }
    }
  });

  it('comment text helper removes comment delimiters and line breaks and bounds its output', () => {
    const inputs = [
      '*/',
      '/*',
      '*/*/*/',
      '/*/*/*',
      '**//**',
      `a\nb\rc${LINE_SEPARATOR}d${PARAGRAPH_SEPARATOR}e\u0000f\u0085g`,
      `${'*/'.repeat(300)}`,
      'ordinary product name',
    ];
    for (const input of inputs) {
      const out = __testing.toBlockCommentText(input);
      assert.equal(out.includes('*/'), false, `${JSON.stringify(input)} still closes a comment`);
      assert.equal(out.includes('/*'), false, `${JSON.stringify(input)} still opens a comment`);
      assert.doesNotMatch(out, /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/, 'no line breaks or control characters');
      assert.ok(out.length <= 200);
    }
    assert.equal(__testing.toBlockCommentText('ordinary product name'), 'ordinary product name');
  });

  it('feature, scenario and step text stays inside string literals for both runners', () => {
    const hostileTitle = `Uploads '); ${MARKER}(); ('`;
    const hostileBackslash = `Path C:\\\\'); ${MARKER}(); //`;
    const features = [
      {
        path: 'FE/documents/upload.feature',
        content: [
          '@fe',
          `Feature: ${hostileTitle} */ ${MARKER}(); /*`,
          '',
          '  @p0',
          `  Scenario: ${hostileBackslash}`,
          `    Given a workspace member opens the page '); ${MARKER}(); ('`,
          `    When the member searches for "report" \\'); ${MARKER}(); //`,
          `    Then the list shows results */ ${MARKER}(); /*`,
          '',
          '  @p1',
          `  Scenario: Template \${${MARKER}()} and backtick \`${MARKER}()\``,
          `    Given a page with \${${MARKER}()} in the title`,
          `    Then the title is shown \`${MARKER}()\``,
          '',
        ].join('\n'),
      },
      {
        // A feature title is taken verbatim after "Feature:", so it can carry separators
        // that are not line breaks to the Gherkin reader but are (or once were) to JavaScript.
        path: 'FE/reports/list.feature',
        content: [
          '@fe',
          `Feature: Reports${LINE_SEPARATOR}'); ${MARKER}(); ('${PARAGRAPH_SEPARATOR}x\r'); ${MARKER}(); ('`,
          '',
          '  @p0',
          '  Scenario: Lists reports',
          '    Given a workspace member opens the page',
          '    Then the list shows results',
          '',
        ].join('\n'),
      },
    ];

    for (const targetRunner of RUNNERS) {
      const bundle = compileExecutableSpecBundle({ manifest: manifestFor(targetRunner), features, targetRunner });
      const codeFiles = bundle.files.filter((f) => f.kind !== 'feature');
      assert.ok(codeFiles.length >= 4, `${targetRunner}: expected generated code files`);
      for (const file of codeFiles) {
        assertTextNeverBecameCode(file);
      }
      // The text is still there, as data.
      assert.ok(
        codeFiles.some((f) => f.content.includes(MARKER)),
        `${targetRunner}: scenario text should still appear inside string literals`
      );
    }
  });

  it('never returns a bundle for manifest tags that are not single Gherkin tags (pin)', () => {
    // Not a new fix: the compiler's own standards self-check already refuses these, because a
    // malformed tag can never be read back as the required tag. Pinned so that stays true.
    const defaults = createDefaultProductManifest();
    const body = 'Feature: A\n\n  @p0\n  Scenario: B\n    Given a workspace member opens the page\n';
    const withSpec = (spec: Partial<QulibProductManifest['standards']['spec']>) =>
      createDefaultProductManifest({
        standards: { ...defaults.standards, spec: { ...defaults.standards.spec, ...spec } },
      });

    for (const targetRunner of RUNNERS) {
      for (const manifest of [
        withSpec({ requiredTags: [`@regression\n  Scenario: ${MARKER}\n    Given anything`] }),
        withSpec({ requiredTags: ['@regression @extra'] }),
        withSpec({ traceabilityTagPrefix: `@ac-\n  Scenario: ${MARKER}` }),
        withSpec({ traceabilityTagPrefix: '@ac- @smoke @p0-' }),
      ]) {
        assert.throws(
          () =>
            compileExecutableSpecBundle({
              manifest,
              features: [{ path: 'FE/docs/a.feature', content: body }],
              targetRunner,
            }),
          /self-verification failed/
        );
      }

      // Well-formed tags keep working, with or without the leading "@".
      const ok = compileExecutableSpecBundle({
        manifest: withSpec({ requiredTags: ['@regression', 'nightly'], traceabilityTagPrefix: 'ac-' }),
        features: [{ path: 'FE/docs/a.feature', content: body }],
        targetRunner,
      });
      const feature = ok.files.find((f) => f.kind === 'feature')!;
      assert.match(feature.content, /@regression/);
      assert.match(feature.content, /@nightly/);
    }
  });

  it('repo inference only produces product names the tightened schema accepts', async () => {
    const root = mkdtempSync(join(tmpdir(), 'qulib-infer-name-'));
    try {
      const candidates: Array<{ dir: string; pkgName?: string; option?: string }> = [
        { dir: 'plain', pkgName: '@acme/shop-web' },
        { dir: 'hostile', pkgName: `shop */ ${MARKER}(); /*` },
        { dir: 'leading-punct', pkgName: '...-_shop' },
        { dir: 'only-punct', pkgName: '***' },
        { dir: 'long', pkgName: 'x'.repeat(400) },
        { dir: 'underscore', pkgName: 'my_shop_app' },
        { dir: '.hidden-repo' },
        { dir: 'via-option', pkgName: 'ignored', option: `  Shop\n${MARKER}  ` },
      ];
      for (const candidate of candidates) {
        const repoDir = join(root, candidate.dir);
        mkdirSync(repoDir, { recursive: true });
        if (candidate.pkgName !== undefined) {
          writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: candidate.pkgName }));
        }
        const manifest = await inferProductManifestFromRepo({
          repoPath: repoDir,
          ...(candidate.option !== undefined ? { productName: candidate.option } : {}),
        });
        const reparsed = QulibProductManifestSchema.safeParse(manifest);
        assert.equal(reparsed.success, true, `inferred manifest for ${candidate.dir} must validate`);
        assert.match(manifest.product.name, /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/);
        assert.ok(manifest.product.name.length <= PRODUCT_NAME_MAX_LENGTH);
      }

      const named = await inferProductManifestFromRepo({ repoPath: join(root, 'plain') });
      assert.equal(named.product.name, 'shop-web');
      const underscored = await inferProductManifestFromRepo({ repoPath: join(root, 'underscore') });
      assert.equal(underscored.product.name, 'my_shop_app');
      const hidden = await inferProductManifestFromRepo({ repoPath: join(root, '.hidden-repo') });
      assert.equal(hidden.product.name, 'hidden-repo');
      const empty = await inferProductManifestFromRepo({ repoPath: join(root, 'only-punct') });
      assert.equal(empty.product.name, 'unnamed-product');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
