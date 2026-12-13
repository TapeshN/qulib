import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  PlaywrightExplorer,
  RouteUiSignalsSchema,
  bootstrapAuthenticatedStorageState,
  compileExecutableSpecBundle,
  createAuthenticatedContext,
  createDefaultProductManifest,
  discoverAuthenticatedSuite,
  launchBrowser,
  validateArtifactAgainstStandards,
} from '../index.js';
import { runSuiteCompile } from '../cli/suite-run.js';

interface EphemeralServer {
  url: string;
  close: () => Promise<void>;
}

async function startEphemeralServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void
): Promise<EphemeralServer> {
  const srv = createServer(handler);
  await new Promise<void>((resolvePromise) => srv.listen(0, '127.0.0.1', resolvePromise));
  const addr = srv.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolvePromise) => srv.close(() => resolvePromise())),
  };
}

describe('0.16 Authenticated SSO/B2C Crawler, UI Signals & Executable Spec Compiler', () => {
  it('exports PlaywrightExplorer, createAuthenticatedContext, bootstrapAuthenticatedStorageState, discoverAuthenticatedSuite, and compileExecutableSpecBundle from root @qulib/core', () => {
    assert.equal(typeof PlaywrightExplorer, 'function');
    assert.equal(typeof createAuthenticatedContext, 'function');
    assert.equal(typeof bootstrapAuthenticatedStorageState, 'function');
    assert.equal(typeof discoverAuthenticatedSuite, 'function');
    assert.equal(typeof compileExecutableSpecBundle, 'function');
    assert.ok(RouteUiSignalsSchema);
  });

  it('authenticates across cross-origin 2-step JS/XHR B2C-style IdP + OIDC form_post callback, captures owner-only storageState, extracts live uiSignals, and passes 4-gate suite discovery', async () => {
    let appUrl = '';
    const postLog: string[] = [];

    const idpServer = await startEphemeralServer((req, res) => {
      if (req.url?.startsWith('/oauth2/v2.0/authorize') && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <head><title>Synthetic IdP Sign In</title></head>
  <body>
    <div id="api">
      <form id="localAccountForm" action="JavaScript:void(0);">
        <input id="signInName" type="email" placeholder="Email Address" />
        <div id="password-slot"></div>
        <button id="next" type="submit">Next</button>
      </form>
    </div>
    <script>
      let step = 1;
      document.getElementById('localAccountForm').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (step === 1) {
          const email = document.getElementById('signInName').value;
          const r1 = await fetch('/SelfAsserted/step1', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email }),
          });
          if (r1.ok) {
            step = 2;
            const slot = document.getElementById('password-slot');
            slot.innerHTML = '<input id="password" type="password" placeholder="Password" />';
            document.getElementById('next').textContent = 'Sign in';
          }
          return;
        }
        const pw = document.getElementById('password').value;
        const r2 = await fetch('/SelfAsserted/step2', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ok: Boolean(pw) }),
        });
        if (r2.ok) {
          window.location.href = '/api/CombinedSigninAndSignup/confirmed';
        }
      });
    </script>
  </body>
</html>`);
        return;
      }

      if (req.url === '/SelfAsserted/step1' && req.method === 'POST') {
        postLog.push('idp:step1');
        res.writeHead(200, {
          'content-type': 'application/json',
          'set-cookie': 'idp_directory_session=active_idp_1; Path=/; HttpOnly',
        });
        res.end(JSON.stringify({ status: '200' }));
        return;
      }

      if (req.url === '/SelfAsserted/step2' && req.method === 'POST') {
        postLog.push('idp:step2');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: '200' }));
        return;
      }

      if (req.url === '/api/CombinedSigninAndSignup/confirmed' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html>
  <body>
    <form id="oidcCallback" method="post" action="${appUrl}/signin-oidc">
      <input type="hidden" name="code" value="synthetic_oidc_code_123" />
      <input type="hidden" name="state" value="synthetic_state_456" />
    </form>
    <script>document.getElementById('oidcCallback').submit();</script>
  </body>
</html>`);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    const appServer = await startEphemeralServer((req, res) => {
      const cookieHeader = req.headers.cookie ?? '';
      const isAuthed = cookieHeader.includes('acme_app_session=authenticated_member_1');

      if (req.url === '/login' && req.method === 'GET') {
        res.writeHead(302, {
          location: `${idpServer.url}/oauth2/v2.0/authorize?client_id=acme-web`,
        });
        res.end();
        return;
      }

      if (req.url === '/signin-oidc' && req.method === 'POST') {
        postLog.push('app:signin-oidc');
        res.writeHead(302, {
          'set-cookie': 'acme_app_session=authenticated_member_1; Path=/; HttpOnly',
          location: '/workspace',
        });
        res.end();
        return;
      }

      if (req.url === '/api/documents' && req.method === 'GET') {
        res.writeHead(isAuthed ? 200 : 401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ items: [{ id: 'doc-1', title: 'Sample Brief' }] }));
        return;
      }

      if ((req.url === '/' || req.url === '/workspace') && req.method === 'GET') {
        if (!isAuthed) {
          res.writeHead(302, { location: '/login' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html>
<html lang="en">
  <head><title>Acme Workspace Documents</title></head>
  <body>
    <header>
      <span data-testid="active-role">Workspace Admin</span>
    </header>
    <main data-testid="documents-view">
      <h1>Workspace Reviewer Portal</h1>
      <input type="search" aria-label="Search documents" placeholder="Search files..." />
      <select aria-label="Sort by"><option value="recent">Recent</option></select>
      <button type="button">Filter</button>
      <input type="file" accept=".pdf,.png,.jpg,.docx" aria-label="Upload document" />
      <div data-testid="page-thumbnail-preview">
        <img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7" alt="Page 1 thumbnail" />
      </div>
      <div>Page 1 / 4 <button type="button" aria-label="Zoom in">Zoom In</button></div>
      <canvas data-layer="base" width="320" height="240"></canvas>
      <canvas data-layer="overlay" width="320" height="240"></canvas>
      <button type="button" data-testid="freehand-pen-tool">Freehand Pen</button>
      <button type="button" data-testid="apply-stamp-btn">Apply Stamp</button>
      <button type="button" data-testid="download-all-btn">Download All</button>
    </main>
    <script>
      fetch('/api/documents').catch(() => {});
    </script>
  </body>
</html>`);
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });
    appUrl = appServer.url;

    const tmpDir = mkdtempSync(join(tmpdir(), 'qulib-sso-b2c-'));
    try {
      // 1. Without allowInitialIdpRedirect, cross-origin redirect to idpServer MUST be rejected
      const browser = await launchBrowser();
      try {
        await assert.rejects(
          () =>
            createAuthenticatedContext(
              browser,
              {
                type: 'form-login',
                loginUrl: `${appServer.url}/login`,
                credentials: {
                  username: 'reviewer@example.test',
                  password: ['Synthetic', 'Pass', '!42'].join(''),
                },
              },
              10_000,
              appServer.url,
              { allowPrivateTargets: true }
            ),
          /unapproved origin/i
        );
      } finally {
        await browser.close();
      }

      // 1b. allowInitialIdpRedirect alone never approves the IdP origin (Daybreak ab1842c0)
      const flagOnlyBrowser = await launchBrowser();
      try {
        await assert.rejects(
          () =>
            createAuthenticatedContext(
              flagOnlyBrowser,
              {
                type: 'form-login',
                loginUrl: `${appServer.url}/login`,
                allowInitialIdpRedirect: true,
                credentials: {
                  username: 'reviewer@example.test',
                  password: ['Synthetic', 'Pass', '!42'].join(''),
                },
              },
              10_000,
              appServer.url,
              { allowPrivateTargets: true }
            ),
          /unapproved origin[\s\S]*allowInitialIdpRedirect never approves/i
        );
      } finally {
        await flagOnlyBrowser.close();
      }
      assert.deepEqual(postLog, [], 'no credential POST may reach an IdP the operator did not approve');

      // 2. With the IdP listed in allowedAuthOrigins and omitted selectors, 2-step JS/XHR B2C + OIDC form_post succeeds
      const stateFile = join(tmpDir, 'session.json');
      const bootstrapped = await bootstrapAuthenticatedStorageState({
        auth: {
          type: 'form-login',
          loginUrl: `${appServer.url}/login`,
          allowedAuthOrigins: [idpServer.url],
          allowInitialIdpRedirect: true,
          credentials: {
            username: 'reviewer@example.test',
            password: ['Synthetic', 'Pass', '!42'].join(''),
          },
        },
        targetUrl: `${appServer.url}/workspace`,
        outPath: stateFile,
        timeoutMs: 15_000,
        networkPolicy: { allowPrivateTargets: true },
      });

      assert.ok(bootstrapped.savedPath && existsSync(bootstrapped.savedPath));
      if (process.platform !== 'win32') {
        const mode = statSync(bootstrapped.savedPath!).mode & 0o077;
        assert.equal(mode, 0, 'saved storageState must enforce owner-only 0600 permissions');
      }
      assert.ok(bootstrapped.approvedOrigins.includes(new URL(appServer.url).origin));
      assert.ok(bootstrapped.approvedOrigins.includes(new URL(idpServer.url).origin));
      assert.deepEqual(postLog, ['idp:step1', 'idp:step2', 'app:signin-oidc']);

      // 3. Run discoverAuthenticatedSuite using the multi-origin bootstrapped storageState
      const manifest = createDefaultProductManifest({
        product: {
          name: 'acme-workspace',
          surfaces: ['web', 'api'],
          frameworks: { frontend: ['react'], backend: ['node'] },
          domainScope: {
            writingRegister: 'hybrid',
            coreEntities: ['Document', 'Annotation'],
            criticalInvariants: ['Uploaded documents render non-blank pixels'],
          },
        },
      });

      const discovered = await discoverAuthenticatedSuite({
        url: `${appServer.url}/workspace`,
        manifest,
        auth: {
          type: 'storage-state',
          path: stateFile,
          allowedOrigins: bootstrapped.approvedOrigins,
          strictAllEntriesApproved: true,
        },
        maxPages: 5,
        enableFakeMediaStream: true,
        networkPolicy: { allowPrivateTargets: true },
      });

      assert.equal(discovered.routeInventory.routes.length, 1);
      const workspaceRoute = discovered.routeInventory.routes[0]!;
      assert.equal(
        workspaceRoute.bodySnippet,
        undefined,
        'authenticated crawl keeps raw HTML bodySnippet redacted/omitted by default'
      );
      assert.ok(workspaceRoute.uiSignals, 'PlaywrightExplorer must populate structured uiSignals');
      assert.deepEqual(workspaceRoute.uiSignals!.fileAccepts, ['.pdf,.png,.jpg,.docx']);
      assert.equal(workspaceRoute.uiSignals!.canvasCount, 2);
      assert.equal(workspaceRoute.uiSignals!.hasThumbnails, true);
      assert.equal(workspaceRoute.uiSignals!.hasZoomControls, true);
      assert.equal(workspaceRoute.uiSignals!.hasAnnotationTools, true);
      assert.equal(workspaceRoute.uiSignals!.hasStampModal, true);
      assert.equal(workspaceRoute.uiSignals!.hasSearchInput, true);
      assert.equal(workspaceRoute.uiSignals!.hasSortControl, true);
      assert.equal(workspaceRoute.uiSignals!.hasFilterDrawer, true);
      assert.equal(workspaceRoute.uiSignals!.hasDownloadAll, true);
      assert.ok(workspaceRoute.uiSignals!.roleHints.includes('Workspace Admin'));
      assert.ok(discovered.discoveredApiEndpoints.includes('GET /api/documents'));

      const detectedIds = discovered.detectedArchetypes.map((a) => a.archetype);
      assert.ok(detectedIds.includes('file_upload_and_conversion_etl'));
      assert.ok(detectedIds.includes('document_viewport_renderer'));
      assert.ok(detectedIds.includes('canvas_annotation_and_stamping'));
      assert.ok(detectedIds.includes('search_sort_filter_list'));
      assert.ok(detectedIds.includes('webrtc_prejoin_and_post_session_portal'));

      assert.equal(discovered.passedAllGates, true, discovered.summaryMarkdown);
      assert.ok(discovered.generatedFeatures.length >= 4);
      assert.ok(discovered.after.suiteMaturityScore > discovered.before.suiteMaturityScore);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      await appServer.close();
      await idpServer.close();
    }
  });

  it('compiles FeatureDocument[] into 0-violation cypress-cucumber and playwright executable bundles with dual-canvas viewport oracles and CLI output', async () => {
    const baseManifest = createDefaultProductManifest({
      product: {
        name: 'acme-docs',
        surfaces: ['web', 'api'],
        frameworks: { frontend: ['nextjs'], backend: ['dotnet'] },
        domainScope: {
          writingRegister: 'hybrid',
          coreEntities: ['Document'],
          criticalInvariants: [],
        },
      },
      environments: [
        {
          id: 'staging',
          name: 'Staging',
          tier: 'staging',
          url: 'https://staging.example.com',
          access: 'protected',
          authStrategy: 'b2c_oidc',
          credentialRef: 'vault://acme-docs/staging/reviewer',
          personas: [
            {
              id: 'lead-reviewer',
              role: 'Lead Reviewer',
              credentialRef: 'vault://acme-docs/staging/lead-reviewer',
            },
          ],
        },
      ],
      standards: {
        ...createDefaultProductManifest().standards,
        spec: {
          ...createDefaultProductManifest().standards.spec,
          requiredTags: ['@regression'],
          traceabilityTagPrefix: '@ac-',
        },
        fe: {
          ...createDefaultProductManifest().standards.fe,
          runner: 'cypress-cucumber',
          testIdCasing: 'kebab-case',
        },
      },
    });

    const sampleFeatures = [
      {
        path: 'FE/documents/upload-and-annotate.feature',
        content: [
          '@fe',
          'Feature: Document upload, viewport rendering, and canvas annotation',
          '',
          '  @p0 @smoke @ac-DOC-001',
          '  Scenario: Uploaded PNG renders non-blank base viewport canvas under annotation overlay',
          '    Given the following active workspace personas:',
          '      | user_id       | role          |',
          '      | lead-reviewer | Lead Reviewer |',
          '    When the member uploads fixture "scan-page.png" of type "image/png"',
          '    Then opening the converted document displays a non-blank base viewport canvas',
          '    And the annotation overlay and base document canvas render together without blank white layers',
          '    And the page thumbnail strip renders visible non-blank previews',
          '    And downloading the converted derivative returns non-empty valid PDF bytes',
          '',
        ].join('\n'),
      },
      {
        path: 'MIDDLEWARE/auth/cross-role-rbac-matrix.feature',
        content: [
          '@middleware',
          'Feature: Cross-role RBAC enforcement',
          '',
          '  @p0 @smoke @ac-AUTH-RBAC-001',
          '  Scenario: Standard member receives 403 Forbidden on admin endpoint',
          '    Given an authenticated API client for the document service',
          '    When an unauthorized cross-role request targets a restricted resource',
          '    Then the API responds with status 403 Forbidden',
          '',
        ].join('\n'),
      },
    ];

    // 1. Cypress + Cucumber bundle (kebab-case + b2c_oidc cy.origin)
    const cypressBundle = compileExecutableSpecBundle({
      manifest: baseManifest,
      features: sampleFeatures,
      targetRunner: 'cypress-cucumber',
    });

    assert.equal(cypressBundle.conformanceVerified, true);
    assert.equal(cypressBundle.violationCount, 0);
    assert.ok(cypressBundle.summary.viewportOracleAssertionsEmitted >= 3);

    const authSessionFile = cypressBundle.files.find(
      (f) => f.relativePath === 'cypress/support/auth-session.ts'
    );
    assert.ok(authSessionFile, 'must emit cypress/support/auth-session.ts');
    assert.ok(authSessionFile!.content.includes('cy.session('));
    assert.ok(authSessionFile!.content.includes('cy.origin('));

    const viewportOracleFile = cypressBundle.files.find(
      (f) => f.relativePath === 'cypress/support/viewport-oracle.ts'
    );
    assert.ok(viewportOracleFile, 'must emit cypress/support/viewport-oracle.ts');
    assert.ok(viewportOracleFile!.content.includes('getImageData'));
    assert.ok(viewportOracleFile!.content.includes('luminanceVariance'));

    const docStepsFile = cypressBundle.files.find((f) =>
      f.relativePath.endsWith('documents.steps.ts')
    );
    assert.ok(docStepsFile, 'must emit documents.steps.ts');
    assert.ok(docStepsFile!.content.includes('assertDualCanvasAnnotationIntegrity'));
    assert.ok(docStepsFile!.content.includes('assertThumbnailStripNonBlank'));

    for (const file of cypressBundle.files) {
      const check = validateArtifactAgainstStandards(baseManifest, {
        kind: file.kind === 'feature' ? 'gherkin_feature' : 'test_code',
        content: file.content,
        fileName: file.relativePath.split('/').pop(),
      });
      assert.equal(
        check.ok,
        true,
        `Expected 0 violations in ${file.relativePath}, got: ${JSON.stringify(check.violations)}`
      );
    }

    // 2. Playwright bundle with snake_case testIdCasing
    const playwrightManifest = {
      ...baseManifest,
      standards: {
        ...baseManifest.standards,
        fe: {
          ...baseManifest.standards.fe,
          runner: 'playwright' as const,
          testIdCasing: 'snake_case' as const,
        },
      },
    };

    const pwBundle = compileExecutableSpecBundle({
      manifest: playwrightManifest,
      features: sampleFeatures,
      targetRunner: 'playwright',
    });
    assert.equal(pwBundle.conformanceVerified, true);
    assert.equal(pwBundle.violationCount, 0);
    assert.ok(pwBundle.summary.viewportOracleAssertionsEmitted >= 1);
    assert.ok(
      pwBundle.files.some(
        (f) => f.kind === 'spec' && f.content.includes('collectAndAssertViewportIntegrity')
      )
    );

    for (const file of pwBundle.files) {
      const check = validateArtifactAgainstStandards(playwrightManifest, {
        kind: file.kind === 'feature' ? 'gherkin_feature' : 'test_code',
        content: file.content,
        fileName: file.relativePath.split('/').pop(),
      });
      assert.equal(
        check.ok,
        true,
        `Expected 0 violations in ${file.relativePath}, got: ${JSON.stringify(check.violations)}`
      );
    }

    // 3. CLI runSuiteCompile writes private output cleanly
    const tmpDir = mkdtempSync(join(tmpdir(), 'qulib-compile-cli-'));
    try {
      const suiteDir = join(tmpDir, 'features');
      const outDir = join(tmpDir, '.qulib', 'compiled');
      const manifestPath = join(tmpDir, 'qulib.manifest.json');
      writeFileSync(manifestPath, JSON.stringify(baseManifest, null, 2), 'utf8');
      const featDir = join(suiteDir, 'FE', 'documents');
      rmSync(suiteDir, { recursive: true, force: true });
      const { mkdirSync } = await import('node:fs');
      mkdirSync(featDir, { recursive: true });
      writeFileSync(
        join(featDir, 'upload-and-annotate.feature'),
        sampleFeatures[0]!.content,
        'utf8'
      );

      const lines: string[] = [];
      const cliRes = await runSuiteCompile(
        {
          suite: suiteDir,
          manifest: manifestPath,
          runner: 'cypress-cucumber',
          outDir,
          cwd: tmpDir,
        },
        (l) => lines.push(l)
      );
      assert.equal(cliRes.conformanceVerified, true);
      assert.ok(existsSync(join(outDir, 'cypress/support/viewport-oracle.ts')));
      assert.ok(lines.join('\n').includes('PASS (0 violations)'));
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
