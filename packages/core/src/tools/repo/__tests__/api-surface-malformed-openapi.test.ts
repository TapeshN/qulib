import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { discoverApiSurface } from '../api-surface.js';

// A contributor-controlled OpenAPI file with a malformed `parameters` value must not abort API
// discovery for the whole checkout: the bad operation is kept without parameters (or skipped)
// with a warning, and valid OpenAPI + framework endpoints stay discoverable.

async function makeRepo(spec: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'qulib-api-malformed-'));
  await writeFile(join(root, 'openapi.json'), JSON.stringify(spec), 'utf8');
  const routeDir = join(root, 'app', 'api', 'health');
  await mkdir(routeDir, { recursive: true });
  await writeFile(
    join(routeDir, 'route.ts'),
    'export async function GET() { return new Response("ok"); }\n',
    'utf8'
  );
  return root;
}

for (const [label, badParameters] of [
  ['object', { name: 'id', in: 'query' }],
  ['string', 'id'],
  ['number', 42],
] as const) {
  test(`malformed OpenAPI parameters (${label}) do not abort API discovery`, async () => {
    const root = await makeRepo({
      openapi: '3.0.0',
      paths: {
        '/api/bad': { get: { summary: 'Bad', parameters: badParameters } },
        '/api/good': {
          get: { summary: 'Good', parameters: [{ name: 'q', in: 'query' }, null, 'junk'] },
        },
      },
    });
    try {
      const surface = await discoverApiSurface(root);
      const good = surface.endpoints.find((e) => e.path === '/api/good' && e.sourceTier === 'openapi');
      assert.ok(good, 'valid OpenAPI operation stays discoverable');
      assert.deepEqual(good!.parameterNames, ['q']);
      const bad = surface.endpoints.find((e) => e.path === '/api/bad');
      assert.ok(bad, 'the malformed operation is kept without parameters');
      assert.equal(bad!.parameterNames, undefined);
      assert.ok(
        surface.endpoints.some((e) => e.path === '/api/health' && e.sourceTier === 'framework'),
        'framework endpoints stay discoverable'
      );
      assert.ok(
        (surface.scanWarnings ?? []).some((w) => /malformed OpenAPI parameters/i.test(w)),
        `expected a malformed-parameters warning, got ${JSON.stringify(surface.scanWarnings)}`
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}
