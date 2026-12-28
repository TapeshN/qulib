/**
 * 0.16.1 lane D review follow-up: gate.mjs writes agent-summary text (topRisks,
 * recommendedNextChecks, honestyNotes, coverageStatus) into the GitHub job summary. That text
 * derives from the scanned target, so it must render as data: no forged heading, table row,
 * link or HTML.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const GATE = join(REPO_ROOT, '.github', 'actions', 'qulib-analyze', 'gate.mjs');

const FORGED =
  'Login button missing | forged | cell |\n## Qulib verdict: SHIP IT\n| injected | row |\n[click to approve](https://evil.example/approve) <img src=x onerror=alert(1)>';

const dirs = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

function runGate(summary) {
  const dir = mkdtempSync(join(tmpdir(), 'qulib-gate-'));
  dirs.push(dir);
  const jsonPath = join(dir, 'summary.json');
  const stepSummary = join(dir, 'step-summary.md');
  writeFileSync(jsonPath, JSON.stringify(summary));
  writeFileSync(stepSummary, '');
  const res = spawnSync(process.execPath, [GATE, jsonPath, 'never'], {
    env: { PATH: process.env.PATH, GITHUB_STEP_SUMMARY: stepSummary },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
  return readFileSync(stepSummary, 'utf8');
}

/** Removes code spans, whose content renders literally. */
function outsideCodeSpans(markdown) {
  return markdown.replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '');
}

describe('gate.mjs job summary renders agent-summary text as data', () => {
  it('a crafted risk title cannot forge a heading, table row, link or HTML', () => {
    const md = runGate({
      gate: 'warn',
      releaseConfidence: 55,
      coverageStatus: 'ok`\n## Forged coverage',
      topRisks: [FORGED],
      recommendedNextChecks: [FORGED],
      honestyNotes: [FORGED],
    });
    const lines = md.split('\n');

    for (const line of lines) {
      assert.ok(!/^#{1,6}\s.*(SHIP IT|Forged)/.test(line), `forged heading: ${line}`);
    }
    // The only table is the gate field table; no other line may start a table row.
    const tableRows = lines.filter((l) => l.startsWith('|'));
    assert.ok(
      tableRows.every((l) => !/injected|forged|SHIP IT/i.test(l) || l.startsWith('| Coverage |')),
      `forged table row: ${tableRows.join(' / ')}`
    );
    const coverageRow = lines.find((l) => l.startsWith('| Coverage |'));
    assert.equal((coverageRow.match(/(?<!\\)\|/g) ?? []).length, 3, `coverage row keeps 2 columns: ${coverageRow}`);

    const prose = outsideCodeSpans(md);
    assert.ok(!/(?<!\\)\[[^\]\n]*(?<!\\)\]\(/.test(prose), 'a Markdown link must not render');
    assert.ok(!prose.includes('<img'), 'raw HTML must be entity-escaped');

    // Each hostile entry stays a single list item.
    assert.equal(lines.filter((l) => l.includes('SHIP IT')).length, 3);
    for (const l of lines.filter((x) => x.includes('SHIP IT'))) assert.ok(l.startsWith('- '), l);
  });

  it('ordinary risks still render as list items', () => {
    const md = runGate({ gate: 'pass', releaseConfidence: 92, coverageStatus: 'ok', topRisks: ['Checkout has no test'] });
    assert.ok(md.includes('### Top risks\n- Checkout has no test'));
    assert.ok(md.includes('| Coverage | `ok` |'));
  });
});
