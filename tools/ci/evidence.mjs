/**
 * Convert a tools/ci/local.sh state directory into a HEAD-pinned JSON + Markdown
 * CI evidence receipt.
 *
 *   node tools/ci/evidence.mjs --state DIR --out-dir DIR --repo-root DIR
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATUSES = ['PASS', 'WARN', 'SKIP', 'FAIL'];

function parseTsv(text) {
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => line.split('\t'));
}

export function parseMeta(text) {
  const meta = {};
  for (const [key, ...rest] of parseTsv(text)) {
    meta[key] = rest.join('\t');
  }
  return meta;
}

export function parseSteps(text) {
  return parseTsv(text).map(([name, status, seconds, ...summary]) => ({
    name,
    status,
    seconds: Number(seconds),
    summary: summary.join('\t'),
  }));
}

/** FAIL if empty, unknown status, or any step failed. */
export function overallOf(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return 'FAIL';
  return steps.every((s) => STATUSES.includes(s.status) && s.status !== 'FAIL') ? 'PASS' : 'FAIL';
}

function gitOut(cwd, ...args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

/**
 * Refuse to stamp evidence if the repository root or HEAD SHA changed mid-run.
 */
export function assertRecordsTestedTree({ meta, repoRoot }) {
  const top = realpathSync(gitOut(repoRoot, 'rev-parse', '--show-toplevel'));
  if (meta.root && realpathSync(meta.root) !== top) {
    throw new Error(`evidence refused: gate ran in ${meta.root} but is being recorded from ${top}`);
  }
  const currentHead = gitOut(repoRoot, 'rev-parse', 'HEAD');
  if (currentHead !== meta.head) {
    throw new Error(`evidence refused: gate tested ${meta.head} but ${top} is now at ${currentHead}`);
  }
  return currentHead;
}

export function buildEvidence({ meta, steps, headAfter, finished }) {
  const dirtyFiles = meta.dirty_files ? meta.dirty_files.split(',').filter(Boolean) : [];
  const cleanTree = meta.clean_tree === 'true' && dirtyFiles.length === 0;
  return {
    repo: meta.repo,
    head: meta.head,
    head_after: headAfter ?? meta.head_after ?? meta.head,
    branch: meta.branch,
    clean_tree: cleanTree,
    dirty_files: dirtyFiles,
    tree_clean_after: meta.tree_clean_after === 'true',
    node: meta.node,
    npm: meta.npm,
    profile: meta.profile,
    mode: meta.mode,
    base: meta.base,
    host: meta.host,
    runner: {
      kind: meta.runner_kind || 'local-workstation',
      host: meta.host || 'unknown',
      os: meta.runner_os || process.platform,
      arch: meta.runner_arch || process.arch,
    },
    started: meta.started,
    finished,
    steps,
    warnings: steps.filter((s) => s.status === 'WARN').map((s) => s.name),
    overall: overallOf(steps),
    runner_version: meta.runner_version || '1.0.0',
  };
}

export function renderMarkdown(evidence) {
  const lines = [
    `# Local CI evidence: ${evidence.repo} @ ${evidence.head.slice(0, 12)}`,
    '',
    `**Overall: ${evidence.overall}** · profile \`${evidence.profile}\` · runner ${evidence.runner_version}`,
    '',
    `- branch: \`${evidence.branch}\``,
    `- head: \`${evidence.head}\` (head_after: \`${evidence.head_after}\`)`,
    `- clean tree at start: ${evidence.clean_tree}${evidence.dirty_files.length ? ` (dirty: ${evidence.dirty_files.join(', ')})` : ''}; clean at end: ${evidence.tree_clean_after}`,
    `- node: ${evidence.node} · npm: ${evidence.npm}`,
    `- base ref: \`${evidence.base}\``,
    `- runner: ${evidence.runner.kind} · ${evidence.runner.host} · ${evidence.runner.os}/${evidence.runner.arch}`,
    `- started ${evidence.started} · finished ${evidence.finished}`,
    '',
    '| step | status | seconds | summary |',
    '| --- | --- | ---: | --- |',
    ...evidence.steps.map(
      (s) => `| ${s.name} | ${s.status} | ${s.seconds} | ${String(s.summary).replace(/\|/g, '\\|')} |`
    ),
    '',
  ];
  if (evidence.warnings.length > 0) {
    lines.push(`Warnings: ${evidence.warnings.join(', ')}`, '');
  }
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const out = { stateDir: '', outDirs: [], repoRoot: '' };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--state') out.stateDir = argv[++i] ?? '';
    else if (arg === '--out-dir') out.outDirs.push(argv[++i] ?? '');
    else if (arg === '--repo-root') out.repoRoot = argv[++i] ?? '';
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { stateDir, outDirs, repoRoot } = parseCliArgs(process.argv);
  if (!stateDir || outDirs.length === 0 || !repoRoot) {
    console.error('Usage: node tools/ci/evidence.mjs --state DIR --repo-root DIR --out-dir DIR [--out-dir DIR2]');
    process.exit(2);
  }
  const meta = parseMeta(readFileSync(join(stateDir, 'meta.tsv'), 'utf8'));
  const steps = parseSteps(readFileSync(join(stateDir, 'steps.tsv'), 'utf8'));
  const headAfter = assertRecordsTestedTree({ meta, repoRoot });
  const finished = new Date().toISOString();
  const evidence = buildEvidence({ meta, steps, headAfter, finished });
  const jsonText = `${JSON.stringify(evidence, null, 2)}\n`;
  const mdText = renderMarkdown(evidence);

  for (const dir of outDirs) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${evidence.head}.json`), jsonText, 'utf8');
    writeFileSync(join(dir, `${evidence.head}.md`), mdText, 'utf8');
  }

  console.log(`Evidence receipt (${evidence.overall}) written for ${evidence.head.slice(0, 12)} -> ${outDirs.join(', ')}`);
  process.exit(evidence.overall === 'PASS' ? 0 : 1);
}
