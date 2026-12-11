import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultProductManifest } from '@qulib/core';
import {
  handleCompileStandardsCapsule,
  handleInferProductManifest,
  handleValidateStandardsConformance,
} from '../index.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_INDEX_SRC = resolve(HERE, '..', 'index.ts');

const SYNTH_USERINFO_URL = ['https://', 'user', ':', 'pass1234', '@staging.example.com'].join('');
const SYNTH_GHP_TOKEN = ['ghp_', 'acme1234567890abcdef1234'].join('');

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'qulib-mcp-manifest-'));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('MCP Product Manifest & Standards Tools (local OSS stdio)', () => {
  it('registers all three canonical tools in packages/mcp/src/index.ts', async () => {
    const src = await readFile(MCP_INDEX_SRC, 'utf8');
    assert.ok(src.includes("'qulib_infer_product_manifest'"));
    assert.ok(src.includes("'qulib_compile_standards_capsule'"));
    assert.ok(src.includes("'qulib_validate_standards_conformance'"));
  });

  it('qulib_infer_product_manifest infers a secret-free manifest and enforces path/URL guardrails', async () => {
    await withTempDir(async (repoDir) => {
      await mkdir(join(repoDir, '.github', 'workflows'), { recursive: true });
      await writeFile(
        join(repoDir, 'package.json'),
        JSON.stringify({
          name: 'acme-shop',
          dependencies: { next: '15.0.0', react: '19.0.0' },
          devDependencies: { '@playwright/test': '1.50.0' },
        })
      );
      await writeFile(join(repoDir, '.github', 'workflows', 'ci.yml'), 'name: CI\n');

      // Works even on free tier (100% OSS deterministic tool)
      const prevTier = process.env.TAP_TIER;
      process.env.TAP_TIER = 'free';
      try {
        const okRes = await handleInferProductManifest({
          repoPath: repoDir,
          stagingUrl: 'https://staging.example.com',
        });
        const parsed = JSON.parse(okRes.content[0].text) as {
          schemaVersion: string;
          product: { name: string };
          standards: { fe: { runner: string } };
          environments: Array<{ url: string }>;
        };
        assert.equal(parsed.schemaVersion, '1.0');
        assert.equal(parsed.product.name, 'acme-shop');
        assert.equal(parsed.standards.fe.runner, 'playwright');
        assert.equal(parsed.environments[0]?.url, 'https://staging.example.com');
      } finally {
        if (prevTier === undefined) delete process.env.TAP_TIER;
        else process.env.TAP_TIER = prevTier;
      }

      // Rejects relative repoPath
      const relErr = await handleInferProductManifest({ repoPath: './relative/repo' });
      const relPayload = JSON.parse(relErr.content[0].text) as { error: { code: string } };
      assert.equal(relPayload.error.code, 'QULIB_INPUT_INVALID');

      // Rejects credential-bearing stagingUrl
      const credErr = await handleInferProductManifest({
        repoPath: repoDir,
        stagingUrl: SYNTH_USERINFO_URL,
      });
      const credPayload = JSON.parse(credErr.content[0].text) as { error: { code: string } };
      assert.equal(credPayload.error.code, 'QULIB_INPUT_INVALID');

      // Enforces QULIB_MCP_ALLOWED_ROOTS
      const prevRoots = process.env.QULIB_MCP_ALLOWED_ROOTS;
      const otherDir = await mkdtemp(join(tmpdir(), 'qulib-mcp-other-'));
      process.env.QULIB_MCP_ALLOWED_ROOTS = otherDir;
      try {
        const rootErr = await handleInferProductManifest({ repoPath: repoDir });
        const rootPayload = JSON.parse(rootErr.content[0].text) as { error: { code: string } };
        assert.equal(rootPayload.error.code, 'QULIB_INPUT_INVALID');
      } finally {
        if (prevRoots === undefined) delete process.env.QULIB_MCP_ALLOWED_ROOTS;
        else process.env.QULIB_MCP_ALLOWED_ROOTS = prevRoots;
        await rm(otherDir, { recursive: true, force: true });
      }
    });
  });

  it('qulib_compile_standards_capsule compiles a <=4096 byte deterministic capsule and rejects secret-tainted manifests', async () => {
    const manifest = createDefaultProductManifest({
      product: {
        name: 'example-saas',
        surfaces: ['web', 'api'],
        frameworks: { frontend: ['nextjs'], backend: ['express'] },
      },
    });

    const res = await handleCompileStandardsCapsule({ manifest, maxBytes: 4096 });
    const parsed = JSON.parse(res.content[0].text) as {
      markdown: string;
      byteLength: number;
      sha256: string;
    };
    assert.ok(parsed.markdown.includes('# Standards Capsule: example-saas'));
    assert.ok(parsed.byteLength <= 4096);
    assert.match(parsed.sha256, /^[a-f0-9]{64}$/);

    // Secret-tainted manifest rejected cleanly
    const tainted = {
      ...manifest,
      product: { ...manifest.product, name: `bad-${SYNTH_GHP_TOKEN}` },
    };
    const errRes = await handleCompileStandardsCapsule({ manifest: tainted });
    const errPayload = JSON.parse(errRes.content[0].text) as { error: { code: string } };
    assert.equal(errPayload.error.code, 'QULIB_INPUT_INVALID');
  });

  it('qulib_validate_standards_conformance returns deterministic pass and violation reports', async () => {
    const manifest = createDefaultProductManifest({
      product: {
        name: 'acme-shop',
        surfaces: ['web'],
        frameworks: { frontend: ['nextjs'], backend: [] },
      },
    });

    const passRes = await handleValidateStandardsConformance({
      manifest,
      artifact: {
        kind: 'test_code',
        fileName: 'cart.spec.ts',
        content: "await page.getByTestId('cart-submit').click();\n",
      },
    });
    const passParsed = JSON.parse(passRes.content[0].text) as {
      ok: boolean;
      violations: unknown[];
    };
    assert.equal(passParsed.ok, true);
    assert.equal(passParsed.violations.length, 0);

    const failRes = await handleValidateStandardsConformance({
      manifest,
      artifact: {
        kind: 'test_code',
        fileName: 'cart.spec.ts',
        content: `await page.waitForTimeout(2500);\nconst tok = "${SYNTH_GHP_TOKEN}";\n`,
      },
    });
    const failParsed = JSON.parse(failRes.content[0].text) as {
      ok: boolean;
      violations: Array<{ code: string; line?: number }>;
    };
    assert.equal(failParsed.ok, false);
    assert.ok(failParsed.violations.some((v) => v.code === 'HARDCODED_WAIT_FORBIDDEN' && v.line === 1));
    assert.ok(failParsed.violations.some((v) => v.code === 'SECRET_LEAK' && v.line === 2));
  });
});
