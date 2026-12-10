/**
 * Evaluate an `npm audit --json` report and fail closed on any unpatched
 * root advisory at or above the configured severity floor (default: moderate).
 *
 *   node tools/ci/audit-judge.mjs <audit.json> [--fail-at moderate|high|critical] [--summary]
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };

export function rootAdvisories(report) {
  const found = new Map();
  for (const entry of Object.values(report?.vulnerabilities ?? {})) {
    for (const via of entry?.via ?? []) {
      if (via && typeof via === 'object') {
        const ghsa = /GHSA-[\w-]+/.exec(via.url ?? '')?.[0] ?? `npm-${via.source ?? 'unknown'}`;
        found.set(`${via.name}:${ghsa}`, {
          package: via.name,
          id: ghsa,
          severity: via.severity,
          title: via.title ?? '',
        });
      }
    }
  }
  return [...found.values()];
}

export function judgeAuditReport(report, { failAt = 'moderate' } = {}) {
  const minRank = RANK[failAt] ?? RANK.moderate;
  const allRoots = rootAdvisories(report);
  const failing = allRoots.filter((a) => (RANK[a.severity] ?? 99) >= minRank);
  return {
    ok: failing.length === 0,
    totalAdvisories: allRoots.length,
    failing,
    failAt,
  };
}

export function formatAuditSummary(result) {
  if (result.ok) {
    return `0 advisories at or above ${result.failAt} (${result.totalAdvisories} total root advisories)`;
  }
  return `UNPATCHED advisories (>=${result.failAt}): ${result.failing
    .map((a) => `${a.package} ${a.id} (${a.severity})`)
    .join('; ')}`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const auditPath = args[0];
  let failAt = 'moderate';
  let summaryOnly = false;
  for (let i = 1; i < args.length; i += 1) {
    if (args[i] === '--fail-at') failAt = args[++i] ?? 'moderate';
    else if (args[i] === '--summary') summaryOnly = true;
  }
  const report = JSON.parse(readFileSync(auditPath, 'utf8'));
  const result = judgeAuditReport(report, { failAt });
  if (!summaryOnly) {
    for (const f of result.failing) {
      console.error(`UNPATCHED: ${f.package} ${f.id} (${f.severity}) — ${f.title}`);
    }
  }
  console.log(formatAuditSummary(result));
  process.exit(result.ok ? 0 : 1);
}
