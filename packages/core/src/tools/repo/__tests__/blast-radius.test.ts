import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeBlastRadius, validateGitDiffRef } from '../blast-radius.js';

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'ignore' });
}

describe('git diff reverse-import blast-radius mapper', () => {
  it('traces shared component & utility edits across @/ aliases and ESM .js imports to affected routes and APIs', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'qulib-blast-'));
    try {
      git(repo, 'init');
      git(repo, 'config', 'user.email', 'ci@example.com');
      git(repo, 'config', 'user.name', 'Qulib Test');

      writeFileSync(
        join(repo, 'tsconfig.json'),
        JSON.stringify({
          compilerOptions: {
            baseUrl: '.',
            paths: { '@/*': ['src/*'] },
          },
        })
      );

      mkdirSync(join(repo, 'src/lib'), { recursive: true });
      mkdirSync(join(repo, 'src/components'), { recursive: true });
      mkdirSync(join(repo, 'src/app/(dashboard)/billing'), { recursive: true });
      mkdirSync(join(repo, 'src/app/pricing'), { recursive: true });
      mkdirSync(join(repo, 'src/app/api/invoices'), { recursive: true });
      mkdirSync(join(repo, 'e2e'), { recursive: true });

      writeFileSync(
        join(repo, 'src/lib/invoice-math.ts'),
        'export function sumCents(items: number[]) { return items.reduce((a, b) => a + b, 0); }\n'
      );
      writeFileSync(
        join(repo, 'src/components/InvoiceWidget.tsx'),
        "import { sumCents } from '../lib/invoice-math.js';\nexport function InvoiceWidget() { return sumCents([100]); }\n"
      );
      writeFileSync(
        join(repo, 'src/app/(dashboard)/billing/page.tsx'),
        "import { InvoiceWidget } from '@/components/InvoiceWidget';\nexport default function BillingPage() { return InvoiceWidget(); }\n"
      );
      writeFileSync(
        join(repo, 'src/app/pricing/page.tsx'),
        'export default function PricingPage() { return "static pricing"; }\n'
      );
      writeFileSync(
        join(repo, 'src/app/api/invoices/route.ts'),
        "import { sumCents } from '@/lib/invoice-math';\nexport async function GET() { return Response.json({ total: sumCents([50]) }); }\n"
      );
      writeFileSync(
        join(repo, 'e2e/pricing.spec.ts'),
        "import { test } from '@playwright/test';\ntest('pricing', async ({ page }) => { await page.goto('/pricing'); });\n"
      );
      writeFileSync(join(repo, 'README.md'), '# Sample App\n');

      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'initial commit');

      // Commit 2: modify leaf helper `src/lib/invoice-math.ts` ONLY
      writeFileSync(
        join(repo, 'src/lib/invoice-math.ts'),
        'export function sumCents(items: number[]) { return items.reduce((a, b) => a + b, 0) + 1; }\n'
      );
      git(repo, 'add', '.');
      git(repo, 'commit', '-m', 'update invoice math');

      const res = await computeBlastRadius(repo, { diffRef: 'HEAD~1' });
      assert.deepEqual(res.changedFiles, ['src/lib/invoice-math.ts']);
      assert.deepEqual(res.affectedRoutes, ['/billing']);
      assert.deepEqual(res.untestedAffectedRoutes, ['/billing']);
      assert.equal(res.affectedRoutes.includes('/pricing'), false, 'Unrelated /pricing route must not be flagged');
      assert.equal(res.affectedApis.length, 1);
      assert.equal(res.affectedApis[0]?.method, 'GET');
      assert.equal(res.affectedApis[0]?.path, '/api/invoices');
      assert.equal(res.globalImpact, false);

      // Clean negative-control twin: docs-only commit produces 0 affected routes and 0 affected APIs
      writeFileSync(join(repo, 'README.md'), '# Sample App\nUpdated docs.\n');
      git(repo, 'add', 'README.md');
      git(repo, 'commit', '-m', 'docs update');

      const docsRes = await computeBlastRadius(repo, { diffRef: 'HEAD~1' });
      assert.deepEqual(docsRes.affectedRoutes, []);
      assert.deepEqual(docsRes.affectedApis, []);
      assert.equal(docsRes.globalImpact, false);

      // Global-impact detection when middleware changes
      const mwRes = await computeBlastRadius(repo, {
        changedFiles: ['src/middleware.ts'],
      });
      assert.equal(mwRes.globalImpact, true);
      assert.ok(mwRes.globalImpactReasons.some((r) => r.includes('middleware')));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('refuses git option-flag injection on diffRef', () => {
    assert.throws(() => validateGitDiffRef('--output=/tmp/pwn'), /starting with "-"/);
    assert.throws(() => validateGitDiffRef('   '), /must not be empty/);
    assert.equal(validateGitDiffRef('origin/main...HEAD'), 'origin/main...HEAD');
  });
});

describe('blast-radius completeness (fail closed on skipped sources)', () => {
  function makeRepo(): string {
    const repo = mkdtempSync(join(tmpdir(), 'qulib-blast-trunc-'));
    mkdirSync(join(repo, 'src/lib'), { recursive: true });
    mkdirSync(join(repo, 'src/app/billing'), { recursive: true });
    writeFileSync(join(repo, 'src/lib/money.ts'), 'export const cents = (n: number) => n * 100;\n');
    return repo;
  }

  it('reports incomplete status when an oversized page importing the changed module is skipped', async () => {
    const repo = makeRepo();
    try {
      // Page imports the changed module but is padded past the per-file read limit.
      writeFileSync(
        join(repo, 'src/app/billing/page.tsx'),
        "import { cents } from '../../lib/money';\nexport default function Billing() { return cents(1); }\n" +
          `// ${'x'.repeat(4096)}\n`
      );
      const res = await computeBlastRadius(repo, {
        changedFiles: ['src/lib/money.ts'],
        budgets: { maxFileBytes: 1024 },
      });
      assert.equal(res.truncated, true, 'skipped source must mark the result incomplete');
      assert.ok((res.omittedCount ?? 0) >= 1);
      assert.ok((res.scanWarnings ?? []).some((w) => /oversized/i.test(w)));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('a complete scan reports truncated=false and finds the affected route', async () => {
    const repo = makeRepo();
    try {
      writeFileSync(
        join(repo, 'src/app/billing/page.tsx'),
        "import { cents } from '../../lib/money';\nexport default function Billing() { return cents(1); }\n"
      );
      const res = await computeBlastRadius(repo, { changedFiles: ['src/lib/money.ts'] });
      assert.equal(res.truncated, false);
      assert.deepEqual(res.affectedRoutes, ['/billing']);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
