import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Command } from 'commander';
import type { BlastRadiusResult } from '../schemas/blast-radius.schema.js';
import { computeBlastRadius } from '../tools/repo/blast-radius.js';

export interface BlastRadiusCliOptions {
  repo: string;
  diff?: string;
  json?: boolean;
}

export function formatBlastRadiusReport(res: BlastRadiusResult): string {
  const lines: string[] = [];
  lines.push(`[qulib] Blast radius for ${res.repoPath} (diff: ${res.diffRef})`);
  lines.push(`  changed files: ${res.changedFiles.length}  |  transitive files reached: ${res.reachedFiles.length}`);
  if (res.globalImpact) {
    lines.push(`  global impact: YES (${res.globalImpactReasons.join('; ')})`);
  }
  lines.push(
    `  affected UI routes (${res.affectedRoutes.length}): ${res.affectedRoutes.length > 0 ? res.affectedRoutes.join(', ') : 'none'}`
  );
  if (res.untestedAffectedRoutes.length > 0) {
    lines.push(
      `  untested affected routes (${res.untestedAffectedRoutes.length}): ${res.untestedAffectedRoutes.join(', ')}`
    );
  }
  lines.push(
    `  affected API endpoints (${res.affectedApis.length}): ${
      res.affectedApis.length > 0
        ? res.affectedApis.map((a) => `${a.method} ${a.path}`).join(', ')
        : 'none'
    }`
  );
  return lines.join('\n');
}

export async function runBlastRadius(
  options: BlastRadiusCliOptions,
  out: (line: string) => void = (line) => console.log(line)
): Promise<BlastRadiusResult> {
  const absRepo = resolve(process.cwd(), options.repo.trim());
  if (!existsSync(absRepo) || !statSync(absRepo).isDirectory()) {
    throw new Error(`--repo path is not an existing directory: ${absRepo}`);
  }
  const result = await computeBlastRadius(absRepo, {
    diffRef: options.diff ?? 'HEAD',
  });
  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(formatBlastRadiusReport(result));
  }
  return result;
}

export function registerBlastRadiusCommand(program: Command): void {
  program
    .command('blast-radius')
    .description(
      'Map a git diff through the reverse-import graph to exact affected UI routes, API endpoints, and untested changed routes'
    )
    .requiredOption('--repo <path>', 'Path to the local git repository')
    .option('--diff <gitRef>', 'Git ref or range to diff against (e.g. origin/main or HEAD~1)', 'HEAD')
    .option('--json', 'Emit BlastRadiusResult JSON to stdout', false)
    .action(async (options: { repo: string; diff?: string; json?: boolean }) => {
      await runBlastRadius({
        repo: options.repo,
        diff: options.diff,
        json: Boolean(options.json),
      });
    });
}
