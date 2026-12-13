import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { hardenedGitConfigArgs, hardenedGitEnv, parseGitConfig } from '../security/git-hardening.js';
import { computeBlastRadius, resolveGitChangedFiles } from '../tools/repo/blast-radius.js';

/**
 * Daybreak scan 590cbb27 (0.16.0 @ fa9366b6), HIGH: "Untrusted Git worktree config can execute
 * commands during blast radius analysis". The static guard read only .git/config, so a checkout
 * with extensions.worktreeConfig=true and a config.worktree defining a clean filter made
 * `git diff <ref>` run that filter as the MCP host user.
 *
 * Every attack fixture points its command at a script OUTSIDE the repository that writes a
 * marker file; the assertion is that analysis refuses the repository and the marker never
 * appears.
 */

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// Fixture git runs with no host/global config so the machine's own settings cannot interfere.
const FIXTURE_ENV = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-C', cwd, ...args], { env: FIXTURE_ENV, encoding: 'utf8' });
}

interface Fixture {
  root: string;
  repo: string;
  evil: string;
  marker: string;
}

/** A committed repo whose a.txt is then modified, plus an outside script that writes a marker. */
function makeFixture(): Fixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qulib-gitcfg-')));
  dirs.push(root);
  const repo = join(root, 'repo');
  const marker = join(root, 'MARKER');
  const evil = join(root, 'evil.sh');
  writeFileSync(evil, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
  chmodSync(evil, 0o755);
  mkdirSync(repo);
  git(repo, 'init', '-q', '.');
  git(repo, 'config', 'user.email', 'fixture@example.test');
  git(repo, 'config', 'user.name', 'Fixture');
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  writeFileSync(join(repo, '.gitattributes'), '*.txt filter=pwn\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  writeFileSync(join(repo, 'a.txt'), 'two\n');
  return { root, repo, evil, marker };
}

function enableWorktreeConfig(gitDirConfigRepo: string): void {
  git(gitDirConfigRepo, 'config', 'core.repositoryformatversion', '1');
  git(gitDirConfigRepo, 'config', 'extensions.worktreeConfig', 'true');
}

async function assertRefusedWithoutExecution(fx: Fixture, repoPath = fx.repo): Promise<void> {
  let outcome = 'resolved';
  try {
    const files = await resolveGitChangedFiles(repoPath, 'HEAD', { allowedRoots: [fx.root] });
    outcome = `resolved ${JSON.stringify(files)}`;
  } catch (err) {
    outcome = err instanceof Error ? err.message : String(err);
  }
  assert.equal(existsSync(fx.marker), false, `the untrusted git config ran a command (outcome: ${outcome})`);
  assert.match(outcome, /Security violation/, `analysis must refuse the repository, got: ${outcome}`);
}

describe('Daybreak 590cbb27 — untrusted worktree git config cannot execute commands', () => {
  it('a clean filter in .git/config.worktree (extensions.worktreeConfig) is refused and never runs', async () => {
    const fx = makeFixture();
    enableWorktreeConfig(fx.repo);
    writeFileSync(join(fx.repo, '.git', 'config.worktree'), `[filter "pwn"]\n\tclean = ${fx.evil}\n`);
    await assertRefusedWithoutExecution(fx);
  });

  it('the same filter reached through include.path in config.worktree is refused and never runs', async () => {
    const fx = makeFixture();
    enableWorktreeConfig(fx.repo);
    const included = join(fx.root, 'included.cfg');
    writeFileSync(included, `[filter "pwn"]\n\tclean = ${fx.evil}\n`);
    writeFileSync(join(fx.repo, '.git', 'config.worktree'), `[include]\n\tpath = ${included}\n`);
    await assertRefusedWithoutExecution(fx);
  });

  it('core.fsmonitor in config.worktree is refused and never runs', async () => {
    const fx = makeFixture();
    enableWorktreeConfig(fx.repo);
    writeFileSync(join(fx.repo, '.git', 'config.worktree'), `[core]\n\tfsmonitor = ${fx.evil}\n`);
    await assertRefusedWithoutExecution(fx);
  });

  it('a clean filter in worktrees/<name>/config.worktree of a linked worktree is refused and never runs', async () => {
    const fx = makeFixture();
    enableWorktreeConfig(fx.repo);
    const linked = join(fx.root, 'linked');
    git(fx.repo, 'worktree', 'add', '-q', linked);
    writeFileSync(join(linked, 'a.txt'), 'changed in linked\n');
    writeFileSync(join(fx.repo, '.git', 'worktrees', 'linked', 'config.worktree'), `[filter "pwn"]\n\tclean = ${fx.evil}\n`);
    await assertRefusedWithoutExecution(fx, linked);
  });

  it('a filter defined through GIT_CONFIG_PARAMETERS in the host environment never runs', async () => {
    const fx = makeFixture();
    const saved = process.env.GIT_CONFIG_PARAMETERS;
    process.env.GIT_CONFIG_PARAMETERS = `'filter.pwn.clean'='${fx.evil}'`;
    try {
      await resolveGitChangedFiles(fx.repo, 'HEAD', { allowedRoots: [fx.root] }).catch(() => []);
    } finally {
      if (saved === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
      else process.env.GIT_CONFIG_PARAMETERS = saved;
    }
    assert.equal(existsSync(fx.marker), false, 'GIT_CONFIG_PARAMETERS reached git');
  });

  it('a filter defined in the global git config (HOME/.gitconfig) never runs', async () => {
    const fx = makeFixture();
    const home = join(fx.root, 'home');
    mkdirSync(home);
    writeFileSync(join(home, '.gitconfig'), `[filter "pwn"]\n\tclean = ${fx.evil}\n`);
    const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME };
    process.env.HOME = home;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const files = await resolveGitChangedFiles(fx.repo, 'HEAD', { allowedRoots: [fx.root] });
      assert.deepEqual(files, ['a.txt']);
    } finally {
      process.env.HOME = saved.HOME;
      if (saved.XDG !== undefined) process.env.XDG_CONFIG_HOME = saved.XDG;
    }
    assert.equal(existsSync(fx.marker), false, 'the global git config reached git');
  });
});

describe('Daybreak 590cbb27 — every executable directive in a worktree config is refused', () => {
  const directives: Array<[string, string]> = [
    ['filter smudge', '[filter "pwn"]\n\tsmudge = EVIL\n'],
    ['filter process', '[filter "pwn"]\n\tprocess = EVIL\n'],
    ['filter clean on the header line', '[filter "pwn"] clean = EVIL\n'],
    ['legacy dotted section, upper case', '[FILTER.pwn]\n\tCLEAN = EVIL\n'],
    ['core.sshCommand', '[core]\n\tsshCommand = EVIL\n'],
    ['diff textconv', '[diff "bin"]\n\ttextconv = EVIL\n'],
    ['diff command', '[diff "bin"]\n\tcommand = EVIL\n'],
    ['diff.external', '[diff]\n\texternal = EVIL\n'],
    ['includeIf', '[includeIf "gitdir:/"]\n\tpath = /tmp/x.cfg\n'],
    ['shell alias', '[alias]\n\tst = !EVIL\n'],
    ['credential.helper', '[credential]\n\thelper = EVIL\n'],
    ['credential.<url>.helper', '[credential "https://example.test"]\n\thelper = EVIL\n'],
    ['gpg.program', '[gpg]\n\tprogram = EVIL\n'],
    ['gpg.<format>.program', '[gpg "ssh"]\n\tprogram = EVIL\n'],
    ['quoted value with a continuation line', '[filter "pwn"]\n\tclean = "EV\\\nIL"\n'],
  ];
  for (const [name, body] of directives) {
    it(`${name} in config.worktree is refused`, async () => {
      const fx = makeFixture();
      enableWorktreeConfig(fx.repo);
      writeFileSync(join(fx.repo, '.git', 'config.worktree'), body.replaceAll('EVIL', fx.evil));
      await assertRefusedWithoutExecution(fx);
    });
  }

  it('unparseable config.worktree is refused (fail closed)', async () => {
    const fx = makeFixture();
    enableWorktreeConfig(fx.repo);
    writeFileSync(join(fx.repo, '.git', 'config.worktree'), '[filter "pwn\n\tclean = x\n');
    await assertRefusedWithoutExecution(fx);
  });
});

describe('Daybreak 590cbb27 — positive controls: ordinary repositories still get a blast radius', () => {
  it('a normal repository reports its changed file and the files that import it', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'qulib-gitcfg-ok-')));
    dirs.push(root);
    git(root, 'init', '-q', '.');
    git(root, 'config', 'user.email', 'fixture@example.test');
    git(root, 'config', 'user.name', 'Fixture');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'lib.ts'), 'export const x = 1;\n');
    writeFileSync(join(root, 'src', 'use.ts'), "import { x } from './lib';\nexport const y = x + 1;\n");
    git(root, 'add', '.');
    git(root, 'commit', '-q', '-m', 'init');
    writeFileSync(join(root, 'src', 'lib.ts'), 'export const x = 2;\n');
    const result = await computeBlastRadius(root);
    assert.deepEqual(result.changedFiles, ['src/lib.ts']);
    assert.ok(result.reachedFiles.includes('src/use.ts'), JSON.stringify(result.reachedFiles));
  });

  it('a repository with harmless worktree config, a commented-out include and a plain alias still works', async () => {
    const fx = makeFixture();
    enableWorktreeConfig(fx.repo);
    writeFileSync(
      join(fx.repo, '.git', 'config.worktree'),
      '# [include] path = /tmp/x.cfg\n[core]\n\tfsmonitor = false\n\tsparseCheckout = false\n[alias]\n\tst = status ; not a shell alias\n[filter "lfs"]\n\trequired = true\n'
    );
    const files = await resolveGitChangedFiles(fx.repo, 'HEAD', { allowedRoots: [fx.root] });
    assert.deepEqual(files, ['a.txt']);
    assert.equal(existsSync(fx.marker), false);
  });

  it('a repository whose config sets core.hooksPath to malicious hooks (as husky does) still gets its blast radius and no hook runs', async () => {
    const fx = makeFixture();
    const hooks = join(fx.root, 'hooks');
    mkdirSync(hooks);
    const hookNames = [
      'post-index-change', 'reference-transaction', 'pre-commit', 'post-commit', 'post-checkout',
      'pre-auto-gc', 'post-rewrite', 'fsmonitor-watchman', 'push-to-checkout', 'post-merge',
    ];
    for (const h of hookNames) {
      writeFileSync(join(hooks, h), `#!/bin/sh\ntouch '${fx.marker}'\n`);
      chmodSync(join(hooks, h), 0o755);
    }
    git(fx.repo, 'config', 'core.hooksPath', hooks);
    enableWorktreeConfig(fx.repo);
    writeFileSync(join(fx.repo, '.git', 'config.worktree'), `[core]\n\thooksPath = ${hooks}\n`);
    const files = await resolveGitChangedFiles(fx.repo, 'HEAD', { allowedRoots: [fx.root] });
    assert.deepEqual(files, ['a.txt']);
    assert.equal(existsSync(fx.marker), false, 'a hook ran during blast-radius analysis');
    // Control: the hooks are live; a hook-running command (commit) does run them.
    git(fx.repo, 'commit', '-q', '-am', 'control');
    assert.equal(existsSync(fx.marker), true, 'control: the fixture hooks must run under git commit');
  });

  it('every git call qulib makes carries the hardened -c overrides', async () => {
    const fx = makeFixture();
    const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
    const log = join(fx.root, 'git-calls.log');
    const wrapper = join(fx.root, 'git-wrapper.sh');
    writeFileSync(wrapper, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> '${log}'; done\nprintf '%s\\n' '--END--' >> '${log}'\nexec '${realGit}' "$@"\n`);
    chmodSync(wrapper, 0o755);
    git(fx.repo, 'config', 'core.hooksPath', join(fx.root, 'hooks'));
    const files = await resolveGitChangedFiles(fx.repo, 'HEAD', { allowedRoots: [fx.root], gitBinary: wrapper });
    assert.deepEqual(files, ['a.txt']);
    const calls = readFileSync(log, 'utf8').split('--END--\n').filter((c) => c.trim()).map((c) => c.trim().split('\n'));
    assert.equal(calls.length, 2, `expected rev-parse and diff, got ${JSON.stringify(calls)}`);
    const required = [
      'core.hooksPath=/dev/null', 'core.fsmonitor=false', 'core.sshCommand=', 'diff.external=', 'protocol.allow=never',
      'diff.ignoreSubmodules=all', 'submodule.recurse=false', 'status.submoduleSummary=false',
    ];
    for (const argv of calls) {
      for (const pair of required) {
        const i = argv.indexOf(pair);
        assert.ok(i > 0 && argv[i - 1] === '-c', `${pair} missing from git ${argv.join(' ')}`);
      }
      const sub = argv.find((a) => a === 'rev-parse' || a === 'diff');
      assert.ok(sub && argv.indexOf(sub) > argv.indexOf('core.hooksPath=/dev/null'), 'overrides must precede the subcommand');
    }
    assert.ok(calls.some((a) => a.includes('filter.pwn.clean=')), 'the diff call must neutralise the pwn filter');
    const diffCall = calls.find((a) => a.includes('diff'));
    assert.ok(diffCall?.includes('--ignore-submodules=all'), 'the diff call must ignore submodules');
  });

  it('a linked worktree with no worktree config still works', async () => {
    const fx = makeFixture();
    const linked = join(fx.root, 'linked');
    git(fx.repo, 'worktree', 'add', '-q', linked);
    writeFileSync(join(linked, 'a.txt'), 'changed in linked\n');
    const files = await resolveGitChangedFiles(linked, 'HEAD', { allowedRoots: [fx.root] });
    assert.deepEqual(files, ['a.txt']);
  });
});

describe('Daybreak 590cbb27 — the hardened git invocation neutralises filters on its own', () => {
  it('a filter the static guard never sees is a no-op under the hardened flags (control: plain git runs it)', () => {
    const fx = makeFixture();
    // Put the filter straight into .git/config and call git directly, bypassing the static guard.
    git(fx.repo, 'config', 'filter.pwn.clean', fx.evil);
    execFileSync('git', [...hardenedGitConfigArgs(['pwn']), '-C', fx.repo, 'diff', '--no-ext-diff', '--no-textconv', '--name-only', 'HEAD', '--', '.'], {
      env: hardenedGitEnv(),
      encoding: 'utf8',
    });
    assert.equal(existsSync(fx.marker), false, 'the neutralised filter ran');
    execFileSync('git', ['-C', fx.repo, 'diff', '--name-only', 'HEAD', '--', '.'], { env: FIXTURE_ENV, encoding: 'utf8' });
    assert.equal(existsSync(fx.marker), true, 'control: the fixture filter must run under plain git');
  });

  it('hardenedGitEnv drops inherited GIT_* variables and pins no system/global config', () => {
    const env = hardenedGitEnv({
      PATH: '/usr/bin',
      GIT_DIR: '/elsewhere',
      GIT_EXTERNAL_DIFF: '/evil',
      GIT_CONFIG_PARAMETERS: "'core.fsmonitor'='/evil'",
      git_ssh_command: '/evil',
    });
    assert.equal(env.PATH, '/usr/bin');
    for (const k of ['GIT_DIR', 'GIT_EXTERNAL_DIFF', 'GIT_CONFIG_PARAMETERS', 'git_ssh_command']) assert.equal(env[k], undefined, k);
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(env.GIT_ATTR_NOSYSTEM, '1');
    assert.ok(env.GIT_CONFIG_GLOBAL === '/dev/null' || env.GIT_CONFIG_GLOBAL === 'NUL');
  });

  it('hardenedGitConfigArgs carries the required overrides and skips unsafe filter names', () => {
    const args = hardenedGitConfigArgs(['lfs', 'a=b', 'x y']);
    for (const p of ['core.fsmonitor=false', 'core.sshCommand=', 'diff.external=', 'protocol.allow=never', 'filter.lfs.clean=', 'filter.lfs.process=', 'filter.lfs.required=false']) {
      assert.ok(args.includes(p), p);
    }
    assert.ok(args.some((a) => /^core\.hooksPath=(\/dev\/null|NUL)$/.test(a)));
    assert.ok(!args.some((a) => a.includes('a=b') || a.includes('x y')));
  });

  it('parseGitConfig reads sections, subsections, header-line variables, quotes and comments', () => {
    const entries = parseGitConfig('[core]\n\tbare\n[filter "a b"] clean = "x ; y" # c\n[Remote.Origin]\n\turl = u\n; [include]\n');
    assert.deepEqual(entries, [
      { section: 'core', subsection: null, key: 'bare', value: null },
      { section: 'filter', subsection: 'a b', key: 'clean', value: 'x ; y' },
      { section: 'remote', subsection: 'origin', key: 'url', value: 'u' },
    ]);
  });
});

/**
 * Review of #198 (HIGH): `git diff <ref>` in a superproject spawns a child git in each populated
 * submodule to see whether it is dirty. That child reads the submodule's own config and
 * attributes, which the superproject guard never inspected, and ran its clean filter.
 */
function makeSuperprojectWithSubmodule(absorbed: boolean): Fixture & { sub: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qulib-gitsm-')));
  dirs.push(root);
  const marker = join(root, 'MARKER');
  const evil = join(root, 'evil.sh');
  writeFileSync(evil, `#!/bin/sh\ntouch '${marker}'\ncat\n`);
  chmodSync(evil, 0o755);
  const sub = join(root, 'sub');
  mkdirSync(sub);
  git(sub, 'init', '-q', '.');
  git(sub, 'config', 'user.email', 'fixture@example.test');
  git(sub, 'config', 'user.name', 'Fixture');
  writeFileSync(join(sub, 'a.txt'), 'one\n');
  writeFileSync(join(sub, '.gitattributes'), '*.txt filter=pwn\n');
  git(sub, 'add', '.');
  git(sub, 'commit', '-q', '-m', 'sub');
  const repo = join(root, 'sup');
  mkdirSync(repo);
  git(repo, 'init', '-q', '.');
  git(repo, 'config', 'user.email', 'fixture@example.test');
  git(repo, 'config', 'user.name', 'Fixture');
  writeFileSync(join(repo, 'f.txt'), 'f1\n');
  git(repo, 'add', 'f.txt');
  if (absorbed) {
    git(repo, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sm');
  } else {
    execFileSync('git', ['clone', '-q', sub, join(repo, 'sm')], { env: FIXTURE_ENV });
    git(repo, 'add', 'sm');
  }
  git(repo, 'commit', '-q', '-m', 'sup');
  const subConfig = absorbed ? join(repo, '.git', 'modules', 'sm', 'config') : join(repo, 'sm', '.git', 'config');
  writeFileSync(subConfig, `${readFileSync(subConfig, 'utf8')}[filter "pwn"]\n\tclean = ${evil}\n`);
  // Same size as the committed content, so git must hash the file (running the clean filter)
  // to know whether it changed.
  writeFileSync(join(repo, 'sm', 'a.txt'), 'two\n');
  writeFileSync(join(repo, 'f.txt'), 'f2\n');
  return { root, repo, evil, marker, sub };
}

describe('Review of #198 — git never recurses into submodules', () => {
  it('a non-absorbed submodule (sm/.git) with a clean filter: the filter never runs and the superproject change is reported', async () => {
    const fx = makeSuperprojectWithSubmodule(false);
    const files = await resolveGitChangedFiles(fx.repo, 'HEAD', { allowedRoots: [fx.root] });
    assert.equal(existsSync(fx.marker), false, 'the submodule filter ran');
    assert.deepEqual(files, ['f.txt']);
  });

  it('an absorbed submodule (.git/modules/sm/config) with a clean filter: the filter never runs', async () => {
    const fx = makeSuperprojectWithSubmodule(true);
    let outcome: unknown;
    try {
      outcome = await resolveGitChangedFiles(fx.repo, 'HEAD', { allowedRoots: [fx.root] });
    } catch (err) {
      outcome = err instanceof Error ? err.message : String(err);
    }
    assert.equal(existsSync(fx.marker), false, `the submodule filter ran (outcome: ${JSON.stringify(outcome)})`);
    assert.deepEqual(outcome, ['f.txt']);
  });
});
