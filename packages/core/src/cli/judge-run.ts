/**
 * `qulib judge` — Deterministic Post-Run Judge, Blank-Viewport Render Oracle,
 * and Red->Green Remediation Proof Gate.
 */
import { isAbsolute, resolve } from 'node:path';
import type { Command } from 'commander';
import { readBoundedRegularFile } from '../security/bounded-read.js';
import {
  evaluatePostRunVerdict,
  verifyRedToGreenRemediation,
  type PostRunJudgeInput,
  type PostRunJudgeResult,
  type RedToGreenProofResult,
  type RunObservationBundle,
} from '../tools/judge/index.js';

const MAX_JUDGE_INPUT_BYTES = 2 * 1024 * 1024;

export async function runJudgeCommand(
  options: {
    input: string;
    remediated?: string;
    scenario?: string;
    json?: boolean;
    cwd?: string;
  },
  out: (line: string) => void = (line) => console.log(line)
): Promise<PostRunJudgeResult | RedToGreenProofResult> {
  const cwd = options.cwd ?? process.cwd();
  const inputAbs = isAbsolute(options.input) ? resolve(options.input) : resolve(cwd, options.input);
  const rawInput = await readBoundedRegularFile(inputAbs, {
    maxBytes: MAX_JUDGE_INPUT_BYTES,
    label: 'judge observation file',
  });
  const parsedInput = JSON.parse(rawInput) as unknown;

  if (options.remediated?.trim()) {
    const remAbs = isAbsolute(options.remediated.trim())
      ? resolve(options.remediated.trim())
      : resolve(cwd, options.remediated.trim());
    const rawRem = await readBoundedRegularFile(remAbs, {
      maxBytes: MAX_JUDGE_INPUT_BYTES,
      label: 'remediated observation file',
    });
    const parsedRem = JSON.parse(rawRem) as unknown;

    const failingRun: RunObservationBundle =
      typeof parsedInput === 'object' && parsedInput !== null && 'target' in parsedInput
        ? (parsedInput as RunObservationBundle)
        : { target: parsedInput as PostRunJudgeInput };
    const remediatedRun: RunObservationBundle =
      typeof parsedRem === 'object' && parsedRem !== null && 'target' in parsedRem
        ? (parsedRem as RunObservationBundle)
        : { target: parsedRem as PostRunJudgeInput };

    const targetScenarioId =
      options.scenario?.trim() || failingRun.target.scenarioId || remediatedRun.target.scenarioId;

    const proof = verifyRedToGreenRemediation({
      failingRun,
      remediatedRun,
      targetScenarioId,
    });

    if (options.json) {
      out(JSON.stringify(proof, null, 2));
    } else {
      out(
        `[qulib] Red->Green Proof (${proof.targetScenarioId}): ${proof.proven ? 'PROVEN' : 'NOT PROVEN'} (shipGate=${proof.shipGate})\n` +
          `  before: ${proof.beforeVerdict.verdict} (${proof.beforeVerdict.shipGate})\n` +
          `  after:  ${proof.afterVerdict.verdict} (${proof.afterVerdict.shipGate})\n` +
          `  sibling regressions: ${proof.siblingRegressions.length}\n` +
          proof.reasons.map((r) => `  • ${r}`).join('\n')
      );
    }
    return proof;
  }

  const verdict = evaluatePostRunVerdict(parsedInput as PostRunJudgeInput);
  if (options.json) {
    out(JSON.stringify(verdict, null, 2));
  } else {
    out(
      `[qulib] Post-Run Judge (${verdict.scenarioId}): ${verdict.verdict} (shipGate=${verdict.shipGate})\n` +
        verdict.evidence.map((e) => `  • ${e}`).join('\n')
    );
  }
  return verdict;
}

export function registerJudgeCommand(program: Command): void {
  program
    .command('judge')
    .description(
      'Evaluate a post-run test observation JSON (including blank-viewport render oracle), or verify Red->Green remediation when --remediated is supplied. Exits non-zero on no_ship.'
    )
    .requiredOption('--input <file>', 'Path to post-run observation JSON (or failingRun bundle)')
    .option('--remediated <file>', 'Optional remediatedRun JSON for Red->Green proof gate')
    .option('--scenario <id>', 'Target scenario ID override for Red->Green proof')
    .option('--json', 'Emit JSON output to stdout', false)
    .action(
      async (opts: { input: string; remediated?: string; scenario?: string; json?: boolean }) => {
        const res = await runJudgeCommand({ ...opts, json: Boolean(opts.json) });
        if (res.shipGate === 'no_ship') {
          process.exitCode = 1;
        }
      }
    );
}
