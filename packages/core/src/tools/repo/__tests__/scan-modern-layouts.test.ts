import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanRepo } from '../scan.js';

describe('scanRepo modern route layouts and accessible selector hygiene', () => {
  it('discovers src/app route groups, monorepo apps/*/src/app routes, and credits aria-label/role hooks', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'qulib-scan-test-'));
    try {
      await mkdir(join(dir, 'src', 'app', '(marketing)', 'pricing'), { recursive: true });
      await mkdir(join(dir, 'src', 'app', '(protected)', 'dashboard'), { recursive: true });
      await mkdir(join(dir, 'apps', 'portal', 'src', 'app', 'settings'), { recursive: true });
      await mkdir(join(dir, 'components'), { recursive: true });

      await writeFile(
        join(dir, 'src', 'app', '(marketing)', 'pricing', 'page.tsx'),
        'export default function Pricing() { return <main><h1>Pricing</h1></main>; }'
      );
      await writeFile(
        join(dir, 'src', 'app', '(protected)', 'dashboard', 'page.tsx'),
        'export default function Dashboard() { return <button aria-label="Refresh metrics">Refresh</button>; }'
      );
      await writeFile(
        join(dir, 'apps', 'portal', 'src', 'app', 'settings', 'page.tsx'),
        'export default function Settings() { return <button>Bare Unlabeled Button</button>; }'
      );
      await writeFile(
        join(dir, 'components', 'AccessibleNav.tsx'),
        'export function AccessibleNav() { return <a href="/pricing" role="menuitem">Pricing</a>; }'
      );

      const analysis = await scanRepo(dir);
      const discoveredPaths = analysis.routes.map((r) => r.path).sort();

      assert.deepEqual(discoveredPaths, ['/dashboard', '/pricing', '/settings']);
      // 3 interactive TSX files scanned: dashboard (aria-label), settings (bare), AccessibleNav (role=)
      assert.equal(analysis.interactiveTsxFilesScanned, 3);
      assert.deepEqual(analysis.missingTestIds, ['apps/portal/src/app/settings/page.tsx']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
