/**
 * 0.16.1 lane D. Finding: A caller-supplied gate input can execute commands in the CI job.
 *
 * GitHub substitutes `${{ ... }}` expressions into a `run:` script BEFORE Bash parses it, so an
 * input interpolated there is shell source. This test emulates that substitution for the
 * composite action's "Evaluate gate" step, runs the result with Bash, and checks that hostile
 * input values stay data.
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { load as loadYaml } from 'js-yaml';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const ACTION_DIR = join(REPO_ROOT, '.github', 'actions', 'qulib-analyze');
const action = loadYaml(readFileSync(join(ACTION_DIR, 'action.yml'), 'utf8'));

/** Emulates GitHub's pre-shell expression substitution for the inputs this step can see. */
function substitute(text, inputs) {
  return String(text).replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => {
    if (expr === 'github.action_path') return ACTION_DIR;
    const m = /^inputs\.([\w-]+)$/.exec(expr);
    if (m) return inputs[m[1]] ?? '';
    throw new Error(`unhandled expression in test emulation: ${expr}`);
  });
}

function runGateStep(work, inputs) {
  const step = action.runs.steps.find((s) => s.id === 'gate');
  assert.ok(step, 'expected the "Evaluate gate" step (id: gate)');
  const env = { PATH: process.env.PATH, GITHUB_ACTION_PATH: ACTION_DIR };
  for (const [k, v] of Object.entries(step.env ?? {})) env[k] = substitute(v, inputs);
  const script = substitute(step.run, inputs);
  return spawnSync('bash', ['-e', '-c', script], { cwd: work, env, encoding: 'utf8' });
}

const dirs = [];
function workDir() {
  const dir = mkdtempSync(join(tmpdir(), 'qulib-action-'));
  dirs.push(dir);
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({ gate: 'pass', releaseConfidence: 90 }));
  return dir;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

describe('qulib-analyze composite action keeps inputs out of shell source', () => {
  it('no run: script in the action interpolates an expression', () => {
    for (const step of action.runs.steps) {
      if (typeof step.run === 'string') {
        assert.ok(!step.run.includes('${{'), `step "${step.name}" interpolates an expression into run:`);
      }
    }
  });

  it('a command substitution in fail-on or output-path is not executed', () => {
    const work = workDir();
    const res = runGateStep(work, {
      'fail-on': 'fail$(touch pwned-fail-on)',
      'output-path': 'summary.json$(touch pwned-output-path)',
    });
    assert.equal(existsSync(join(work, 'pwned-fail-on')), false, 'fail-on input was executed');
    assert.equal(existsSync(join(work, 'pwned-output-path')), false, 'output-path input was executed');
    assert.notEqual(res.status, 0);
  });

  it('a fail-on value outside fail, warn, never fails without running the gate', () => {
    const res = runGateStep(workDir(), { 'fail-on': 'sometimes', 'output-path': 'summary.json' });
    assert.equal(res.status, 2);
    assert.match(res.stderr, /invalid fail-on/);
  });

  it('valid inputs still evaluate the gate', () => {
    const res = runGateStep(workDir(), { 'fail-on': 'Warn', 'output-path': 'summary.json' });
    assert.equal(res.status, 0, res.stderr);
  });
});
