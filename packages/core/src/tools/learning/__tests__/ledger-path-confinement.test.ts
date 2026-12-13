import { after, afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLearnCompilePrompt, runLearnRecord } from '../../../cli/learn-run.js';
import { createDefaultProductManifest } from '../../../schemas/product-manifest.schema.js';
import {
  appendCorrectionRecord,
  defaultCorrectionLedgerPath,
  readCorrectionLedger,
  type AppendCorrectionInput,
} from '../ledger.js';

/**
 * The correction ledger rewrites its whole file on every append. These tests pin where it
 * may do that: only inside the default ledger directory (or the operator's configured roots),
 * never over a file that holds anything other than ledger records, and never through a symlink.
 *
 * Every test runs against a throwaway home directory; the real one is fingerprinted up front
 * and compared at the end so a regression can never touch a developer's actual ledger.
 */

const REAL_LEDGER_DIR = join(homedir(), '.qulib', 'learning');

function fingerprintDir(dir: string): string[] {
  if (!existsSync(dir)) return ['<absent>'];
  return readdirSync(dir)
    .sort()
    .map((name) => {
      const st = statSync(join(dir, name));
      return `${name}:${st.size}:${st.mtimeMs}`;
    });
}

const REAL_LEDGER_FINGERPRINT = fingerprintDir(REAL_LEDGER_DIR);

const SAMPLE: AppendCorrectionInput = {
  category: 'hard_wait',
  mistake: 'Used a fixed sleep before asserting the upload finished',
  correction: 'Waited on the aliased upload response instead',
  ruleDirective: 'Wait on aliased network responses instead of fixed sleeps.',
};

/** Content shaped like a personal dotfile: plain lines that are not ledger records. */
const FOREIGN_FILE_CONTENT = ['export EDITOR=vi', 'alias ll="ls -la"', 'set -o vi', ''].join('\n');

interface Sandbox {
  root: string;
  home: string;
  ledgerDir: string;
  outside: string;
}

let sandbox: Sandbox;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'qulib-ledger-confine-')));
  const home = join(root, 'home');
  const outside = join(root, 'elsewhere');
  mkdirSync(home, { recursive: true });
  mkdirSync(outside, { recursive: true });
  savedEnv = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    QULIB_MCP_ALLOWED_ROOTS: process.env.QULIB_MCP_ALLOWED_ROOTS,
  };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.QULIB_MCP_ALLOWED_ROOTS;
  sandbox = { root, home, ledgerDir: join(home, '.qulib', 'learning'), outside };
  // Fail loudly if the home redirect did not take effect, before anything is written.
  assert.equal(defaultCorrectionLedgerPath(), join(sandbox.ledgerDir, 'corrections.jsonl'));
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(sandbox.root, { recursive: true, force: true });
});

after(() => {
  assert.deepEqual(
    fingerprintDir(REAL_LEDGER_DIR),
    REAL_LEDGER_FINGERPRINT,
    'the real ledger directory must be untouched by this suite'
  );
});

function writeForeignFile(path: string): void {
  writeFileSync(path, FOREIGN_FILE_CONTENT, { mode: 0o644 });
}

function assertForeignFileIntact(path: string): void {
  assert.equal(readFileSync(path, 'utf8'), FOREIGN_FILE_CONTENT, 'foreign file content must be byte-identical');
  if (process.platform !== 'win32') {
    assert.equal(statSync(path).mode & 0o777, 0o644, 'foreign file mode must be unchanged');
  }
}

describe('correction ledger path confinement', () => {
  it('refuses to append to a file outside the default ledger directory when no roots are configured', async () => {
    const victim = join(sandbox.outside, 'profile.txt');
    writeForeignFile(victim);

    await assert.rejects(
      () => appendCorrectionRecord(SAMPLE, { ledgerPath: victim }),
      /Security violation: correction ledger path/
    );
    assertForeignFileIntact(victim);
  });

  it('refuses a not-yet-existing path outside the default directory and creates nothing', async () => {
    const target = join(sandbox.outside, 'new-dir', 'ledger.jsonl');

    await assert.rejects(
      () => appendCorrectionRecord(SAMPLE, { ledgerPath: target }),
      /Security violation: correction ledger path/
    );
    assert.equal(existsSync(join(sandbox.outside, 'new-dir')), false);
  });

  it('accepts the default path and other file names under the default ledger directory', async () => {
    const first = await appendCorrectionRecord(SAMPLE);
    assert.equal(first.ledgerPath, join(sandbox.ledgerDir, 'corrections.jsonl'));
    assert.equal(first.totalRecords, 1);

    const nested = join(sandbox.ledgerDir, 'team', 'alt.jsonl');
    const second = await appendCorrectionRecord(SAMPLE, { ledgerPath: nested });
    assert.equal(second.ledgerPath, nested);
    if (process.platform !== 'win32') {
      assert.equal(statSync(nested).mode & 0o777, 0o600);
    }
    assert.equal((await readCorrectionLedger({ ledgerPath: nested })).length, 1);
  });

  it('refuses sibling-prefix and traversal escapes from the default directory', async () => {
    const siblingPrefix = join(sandbox.home, '.qulib', 'learning-other', 'ledger.jsonl');
    const traversal = `${sandbox.ledgerDir}/../../escaped.jsonl`;

    for (const candidate of [siblingPrefix, traversal, sandbox.ledgerDir]) {
      await assert.rejects(
        () => appendCorrectionRecord(SAMPLE, { ledgerPath: candidate }),
        /Security violation: correction ledger path/,
        `expected refusal for ${candidate.slice(sandbox.root.length)}`
      );
    }
    assert.equal(existsSync(join(sandbox.home, '.qulib', 'learning-other')), false);
    assert.equal(existsSync(join(sandbox.home, 'escaped.jsonl')), false);
  });

  it('stays inside configured roots, which replace the default directory', async () => {
    const rootA = join(sandbox.root, 'allowed-a');
    mkdirSync(rootA);
    const inside = join(rootA, 'ledgers', 'corrections.jsonl');

    const ok = await appendCorrectionRecord(SAMPLE, { ledgerPath: inside, allowedRoots: [rootA] });
    assert.equal(ok.ledgerPath, inside);

    const victim = join(sandbox.outside, 'profile.txt');
    writeForeignFile(victim);
    await assert.rejects(
      () => appendCorrectionRecord(SAMPLE, { ledgerPath: victim, allowedRoots: [rootA] }),
      /Security violation: correction ledger path/
    );
    assertForeignFileIntact(victim);

    // Once roots are configured the default directory is no longer implied.
    await assert.rejects(
      () => appendCorrectionRecord(SAMPLE, { allowedRoots: [rootA] }),
      /Security violation: correction ledger path/
    );
    assert.equal(existsSync(sandbox.ledgerDir), false);

    // The environment variable configures the same roots.
    process.env.QULIB_MCP_ALLOWED_ROOTS = rootA;
    const viaEnv = await appendCorrectionRecord(SAMPLE, { ledgerPath: join(rootA, 'env.jsonl') });
    assert.equal(viaEnv.ledgerPath, join(rootA, 'env.jsonl'));
    await assert.rejects(
      () => appendCorrectionRecord(SAMPLE, { ledgerPath: victim }),
      /Security violation: correction ledger path/
    );
    assertForeignFileIntact(victim);
  });

  it('refuses a filesystem root as a configured root', async () => {
    const victim = join(sandbox.outside, 'profile.txt');
    writeForeignFile(victim);
    await assert.rejects(
      () => appendCorrectionRecord(SAMPLE, { ledgerPath: victim, allowedRoots: ['/'] }),
      /Security violation/
    );
    assertForeignFileIntact(victim);
  });

  it('refuses to rewrite an existing file that holds any line that is not a ledger record', async () => {
    const seeded = await appendCorrectionRecord(SAMPLE);
    const validLine = readFileSync(seeded.ledgerPath, 'utf8').trim();

    // A valid record followed by foreign content, inside the default directory.
    const mixed = join(sandbox.ledgerDir, 'mixed.jsonl');
    const mixedContent = `${validLine}\nalias deploy="make ship"\n`;
    writeFileSync(mixed, mixedContent, { mode: 0o600 });
    await assert.rejects(
      () => appendCorrectionRecord({ ...SAMPLE, ruleDirective: 'Another rule entirely.' }, { ledgerPath: mixed }),
      /not a correction ledger record/
    );
    assert.equal(readFileSync(mixed, 'utf8'), mixedContent);

    // Valid JSON that is not a ledger record is foreign content too.
    const jsonButForeign = join(sandbox.ledgerDir, 'settings.jsonl');
    const jsonContent = `${JSON.stringify({ theme: 'dark', fontSize: 14 })}\n`;
    writeFileSync(jsonButForeign, jsonContent, { mode: 0o600 });
    await assert.rejects(
      () => appendCorrectionRecord(SAMPLE, { ledgerPath: jsonButForeign }),
      /not a correction ledger record/
    );
    assert.equal(readFileSync(jsonButForeign, 'utf8'), jsonContent);

    // Same rule inside a configured root.
    const rootA = join(sandbox.root, 'allowed-a');
    mkdirSync(rootA);
    const foreignInRoot = join(rootA, 'notes.txt');
    writeForeignFile(foreignInRoot);
    await assert.rejects(
      () => appendCorrectionRecord(SAMPLE, { ledgerPath: foreignInRoot, allowedRoots: [rootA] }),
      /not a correction ledger record/
    );
    assertForeignFileIntact(foreignInRoot);

    // Blank lines and an empty file are fine.
    const blankish = join(sandbox.ledgerDir, 'blankish.jsonl');
    writeFileSync(blankish, `\n${validLine}\n\n`, { mode: 0o600 });
    const appended = await appendCorrectionRecord(
      { ...SAMPLE, ruleDirective: 'Another rule entirely.' },
      { ledgerPath: blankish }
    );
    assert.equal(appended.totalRecords, 2);
  });

  it(
    'refuses symlinked ledger files and symlinked directories on the way to the ledger',
    { skip: process.platform === 'win32' },
    async () => {
      const victim = join(sandbox.outside, 'profile.txt');
      writeForeignFile(victim);
      mkdirSync(sandbox.ledgerDir, { recursive: true });

      // A symlink whose target is foreign content outside the directory.
      const fileLink = join(sandbox.ledgerDir, 'link.jsonl');
      symlinkSync(victim, fileLink);
      await assert.rejects(() => appendCorrectionRecord(SAMPLE, { ledgerPath: fileLink }), /Security violation/);
      assertForeignFileIntact(victim);

      // A symlink to a genuine ledger inside the directory is still refused.
      const real = await appendCorrectionRecord(SAMPLE);
      const before = readFileSync(real.ledgerPath, 'utf8');
      const innerLink = join(sandbox.ledgerDir, 'inner-link.jsonl');
      symlinkSync(real.ledgerPath, innerLink);
      await assert.rejects(
        () => appendCorrectionRecord({ ...SAMPLE, ruleDirective: 'Another rule entirely.' }, { ledgerPath: innerLink }),
        /Security violation: refusing symlink/
      );
      assert.equal(readFileSync(real.ledgerPath, 'utf8'), before);

      // A dangling symlink must not be followed into creating its target.
      const danglingTarget = join(sandbox.outside, 'created-by-link.jsonl');
      const dangling = join(sandbox.ledgerDir, 'dangling.jsonl');
      symlinkSync(danglingTarget, dangling);
      await assert.rejects(() => appendCorrectionRecord(SAMPLE, { ledgerPath: dangling }), /Security violation/);
      assert.equal(existsSync(danglingTarget), false);

      // A symlinked directory inside the ledger directory that points outside.
      const dirLink = join(sandbox.ledgerDir, 'linked-dir');
      symlinkSync(sandbox.outside, dirLink);
      await assert.rejects(
        () => appendCorrectionRecord(SAMPLE, { ledgerPath: join(dirLink, 'profile.txt') }),
        /Security violation/
      );
      await assert.rejects(
        () => appendCorrectionRecord(SAMPLE, { ledgerPath: join(dirLink, 'fresh.jsonl') }),
        /Security violation/
      );
      assertForeignFileIntact(victim);
      assert.equal(existsSync(join(sandbox.outside, 'fresh.jsonl')), false);
    }
  );

  it('applies the same confinement to reads, with no existence or size oracle', async () => {
    const big = join(sandbox.outside, 'big.bin');
    writeFileSync(big, 'x'.repeat(2 * 1024 * 1024));
    const missing = join(sandbox.outside, 'nope.jsonl');

    for (const candidate of [big, missing, sandbox.outside]) {
      await assert.rejects(
        () => readCorrectionLedger({ ledgerPath: candidate }),
        (err: Error) => {
          assert.match(err.message, /Security violation: correction ledger path/);
          assert.doesNotMatch(err.message, /\d{4,}\s*bytes/, 'refusal must not disclose file size');
          return true;
        }
      );
    }

    // Reads stay tolerant of a missing ledger in an allowed location.
    assert.deepEqual(await readCorrectionLedger(), []);
    assert.deepEqual(await readCorrectionLedger({ ledgerPath: join(sandbox.ledgerDir, 'absent.jsonl') }), []);
  });

  it('applies the same confinement to the CLI learn commands', async () => {
    const victim = join(sandbox.outside, 'profile.txt');
    writeForeignFile(victim);
    const sink: string[] = [];

    await assert.rejects(
      () =>
        runLearnRecord(
          {
            category: SAMPLE.category,
            mistake: SAMPLE.mistake,
            correction: SAMPLE.correction,
            rule: SAMPLE.ruleDirective,
            ledger: victim,
            json: true,
          },
          (line) => sink.push(line)
        ),
      /Security violation: correction ledger path/
    );
    assertForeignFileIntact(victim);

    const manifestPath = join(sandbox.root, 'qulib.manifest.json');
    writeFileSync(manifestPath, JSON.stringify(createDefaultProductManifest()));
    await assert.rejects(
      () =>
        runLearnCompilePrompt(
          { manifest: manifestPath, turn: 'self_heal', ledger: victim, json: true },
          (line) => sink.push(line)
        ),
      /Security violation: correction ledger path/
    );

    // The CLI still works against the default directory and against configured roots.
    const recorded = await runLearnRecord(
      {
        category: SAMPLE.category,
        mistake: SAMPLE.mistake,
        correction: SAMPLE.correction,
        rule: SAMPLE.ruleDirective,
        json: true,
      },
      (line) => sink.push(line)
    );
    assert.equal(recorded.ledgerPath, join(sandbox.ledgerDir, 'corrections.jsonl'));

    const rootA = join(sandbox.root, 'allowed-a');
    mkdirSync(rootA);
    process.env.QULIB_MCP_ALLOWED_ROOTS = rootA;
    const inRoot = await runLearnRecord(
      {
        category: SAMPLE.category,
        mistake: SAMPLE.mistake,
        correction: SAMPLE.correction,
        rule: SAMPLE.ruleDirective,
        ledger: join(rootA, 'project.jsonl'),
        json: true,
      },
      (line) => sink.push(line)
    );
    assert.equal(inRoot.ledgerPath, join(rootA, 'project.jsonl'));
  });
});
