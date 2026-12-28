/**
 * 0.16.1 lane D: an MCP repoPath must stay bound to the directory that passed the
 * QULIB_MCP_ALLOWED_ROOTS check. The `afterRepoPathValidated` hook swaps the path at exactly
 * the check/use boundary, so the race is deterministic.
 *
 * Findings:
 * - An MCP caller can race a repository alias to scan outside configured roots
 * - A swapped repository path lets an MCP caller scan outside allowed roots
 */
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __testHooks, handleInferProductManifest, handleScoreApi } from '../index.js';

const INSIDE_MARKER = 'inside-endpoint';
const OUTSIDE_MARKER = 'outside-secret-endpoint';

async function makeRepo(dir: string, endpoint: string, productName: string): Promise<void> {
  await mkdir(join(dir, 'app', 'api', endpoint), { recursive: true });
  await writeFile(
    join(dir, 'app', 'api', endpoint, 'route.ts'),
    'export async function GET() {\n  return new Response("ok");\n}\n'
  );
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({ name: productName, dependencies: { next: '15.0.0', react: '19.0.0' } })
  );
}

let root = '';
let outside = '';
let prevRoots: string | undefined;
let prevTier: string | undefined;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'qulib-mcp-root-'));
  outside = await mkdtemp(join(tmpdir(), 'qulib-mcp-outside-'));
  await makeRepo(join(root, 'repo'), INSIDE_MARKER, 'inside-product');
  await makeRepo(join(outside, 'repo'), OUTSIDE_MARKER, 'outside-secret-product');
  prevRoots = process.env.QULIB_MCP_ALLOWED_ROOTS;
  prevTier = process.env.TAP_TIER;
  process.env.QULIB_MCP_ALLOWED_ROOTS = root;
  process.env.TAP_TIER = 'free';
});

afterEach(async () => {
  __testHooks.afterRepoPathValidated = undefined;
  if (prevRoots === undefined) delete process.env.QULIB_MCP_ALLOWED_ROOTS;
  else process.env.QULIB_MCP_ALLOWED_ROOTS = prevRoots;
  if (prevTier === undefined) delete process.env.TAP_TIER;
  else process.env.TAP_TIER = prevTier;
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

/** Re-point an in-root alias symlink at the outside repository once validation is done. */
function swapAliasAfterValidation(alias: string): void {
  __testHooks.afterRepoPathValidated = () => {
    __testHooks.afterRepoPathValidated = undefined;
    unlinkSync(alias);
    symlinkSync(join(outside, 'repo'), alias, 'dir');
  };
}

/** Replace the validated directory itself with a symlink to the outside repository. */
function swapDirectoryAfterValidation(dir: string): void {
  __testHooks.afterRepoPathValidated = () => {
    __testHooks.afterRepoPathValidated = undefined;
    renameSync(dir, `${dir}-orig`);
    symlinkSync(join(outside, 'repo'), dir, 'dir');
  };
}

describe('MCP repoPath stays bound to the directory that passed the allowed-roots check', () => {
  it('qulib_score_api: an alias swapped after validation keeps scanning the original target', async () => {
    const alias = join(root, 'alias');
    symlinkSync(join(root, 'repo'), alias, 'dir');
    swapAliasAfterValidation(alias);

    const res = await handleScoreApi({ repoPath: alias, includeEndpointDetail: true });
    const text = res.content[0].text;
    assert.ok(!text.includes(OUTSIDE_MARKER), 'outside-root endpoint must not be returned');
    assert.ok(text.includes(INSIDE_MARKER), `expected the original in-root repository to be scanned: ${text}`);
  });

  it('qulib_score_api: a repository directory swapped for an outside symlink is refused', async () => {
    swapDirectoryAfterValidation(join(root, 'repo'));

    const res = await handleScoreApi({ repoPath: join(root, 'repo'), includeEndpointDetail: true });
    const text = res.content[0].text;
    assert.ok(!text.includes(OUTSIDE_MARKER), 'outside-root endpoint must not be returned');
    assert.match(text, /repository root changed after validation/);
  });

  it('qulib_infer_product_manifest: alias and directory swaps cannot read the outside repository', async () => {
    const alias = join(root, 'alias');
    symlinkSync(join(root, 'repo'), alias, 'dir');
    swapAliasAfterValidation(alias);
    const aliasRes = await handleInferProductManifest({ repoPath: alias });
    assert.ok(!aliasRes.content[0].text.includes('outside-secret-product'));
    assert.ok(aliasRes.content[0].text.includes('inside-product'));

    mkdirSync(join(root, 'repo2'));
    await makeRepo(join(root, 'repo2'), INSIDE_MARKER, 'inside-product');
    swapDirectoryAfterValidation(join(root, 'repo2'));
    const dirRes = await handleInferProductManifest({ repoPath: join(root, 'repo2') });
    assert.ok(!dirRes.content[0].text.includes('outside-secret-product'));
    assert.match(dirRes.content[0].text, /Security violation|QULIB_MCP_ALLOWED_ROOTS/);
  });

  it('qulib_score_api: an ordinary in-root repository still scans', async () => {
    const res = await handleScoreApi({ repoPath: join(root, 'repo'), includeEndpointDetail: true });
    assert.ok(res.content[0].text.includes(INSIDE_MARKER));
  });
});
