/**
 * `qulib learn` — Self-Improving Private Mistake Memory & 3-Layer Evolvable Turn Prompt Compiler.
 *
 * Data-protection default: correction ledgers default to `~/.qulib/learning/corrections.jsonl`
 * (owner-only 0600, local/private user directory — never committed to public repositories).
 */
import { isAbsolute, resolve } from 'node:path';
import type { Command } from 'commander';
import {
  QulibProductManifestSchema,
  SpecLayerSchema,
  type SpecLayer,
} from '../schemas/product-manifest.schema.js';
import { readBoundedRegularFile } from '../security/bounded-read.js';
import {
  CORRECTION_CATEGORIES,
  CorrectionCategorySchema,
  CorrectionSeveritySchema,
  TURN_TYPES,
  TurnTypeSchema,
  appendCorrectionRecord,
  compileEvolvableTurnPrompt,
  defaultCorrectionLedgerPath,
  readCorrectionLedger,
} from '../tools/learning/index.js';

export async function runLearnRecord(
  options: {
    category: string;
    mistake: string;
    correction: string;
    rule: string;
    severity?: string;
    layer?: string;
    product?: string;
    archetype?: string;
    ledger?: string;
    json?: boolean;
  },
  out: (line: string) => void = (line) => console.log(line)
) {
  const category = CorrectionCategorySchema.parse(options.category.trim());
  const severity = options.severity
    ? CorrectionSeveritySchema.parse(options.severity.trim())
    : 'high';
  const layer: SpecLayer | undefined = options.layer
    ? SpecLayerSchema.parse(options.layer.trim().toLowerCase())
    : undefined;

  const result = await appendCorrectionRecord(
    {
      category,
      mistake: options.mistake,
      correction: options.correction,
      ruleDirective: options.rule,
      severity,
      ...(layer ? { layer } : {}),
      ...(options.product ? { productName: options.product } : {}),
      ...(options.archetype ? { archetype: options.archetype } : {}),
    },
    {
      ...(options.ledger ? { ledgerPath: options.ledger } : {}),
    }
  );

  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else {
    out(
      `[qulib] ${result.deduplicated ? 'Updated' : 'Recorded'} correction ${result.record.id} (occurrences=${result.record.occurrences})\n` +
        `  ledger: ${result.ledgerPath}\n` +
        `  rule:   ${result.record.ruleDirective}`
    );
  }
  return result;
}

export async function runLearnCompilePrompt(
  options: {
    manifest: string;
    turn: string;
    ledger?: string;
    layer?: string;
    context?: string;
    maxCapsuleBytes?: number;
    maxCorrectionsBytes?: number;
    json?: boolean;
    cwd?: string;
  },
  out: (line: string) => void = (line) => console.log(line)
) {
  const cwd = options.cwd ?? process.cwd();
  const manifestAbs = isAbsolute(options.manifest)
    ? resolve(options.manifest)
    : resolve(cwd, options.manifest);
  const rawManifest = await readBoundedRegularFile(manifestAbs, {
    maxBytes: 1024 * 1024,
    label: 'manifest file',
  });
  const manifest = QulibProductManifestSchema.parse(JSON.parse(rawManifest));
  const turnType = TurnTypeSchema.parse(options.turn.trim());
  const targetLayer = options.layer
    ? SpecLayerSchema.parse(options.layer.trim().toLowerCase())
    : undefined;

  const corrections = await readCorrectionLedger({
    ...(options.ledger ? { ledgerPath: options.ledger } : {}),
    productName: manifest.product.name,
  });

  const compiled = compileEvolvableTurnPrompt({
    turnType,
    manifest,
    corrections,
    ...(targetLayer ? { targetLayer } : {}),
    ...(options.context ? { taskContext: options.context } : {}),
    ...(options.maxCapsuleBytes !== undefined ? { maxCapsuleBytes: options.maxCapsuleBytes } : {}),
    ...(options.maxCorrectionsBytes !== undefined
      ? { maxCorrectionsBytes: options.maxCorrectionsBytes }
      : {}),
  });

  if (options.json) {
    out(JSON.stringify(compiled, null, 2));
  } else {
    out(compiled.prompt);
  }
  return compiled;
}

export function registerLearnCommand(program: Command): void {
  const learn = program
    .command('learn')
    .description(
      `Self-improving QA mistake memory and 3-layer evolvable turn prompt compiler (ledgers default to private ${defaultCorrectionLedgerPath()} — never commit client ledgers to public GitHub).`
    );

  learn
    .command('record')
    .description('Record a secret-free mistake and imperative correction rule into the private local ledger')
    .requiredOption('--category <cat>', `Category (${CORRECTION_CATEGORIES.join(' | ')})`)
    .requiredOption('--mistake <text>', 'Concise description of the observed mistake')
    .requiredOption('--correction <text>', 'Concrete remediation applied')
    .requiredOption('--rule <text>', 'Short imperative directive injected into future prompts')
    .option('--severity <sev>', 'critical | high | medium | low', 'high')
    .option('--layer <layer>', 'Optional spec layer scope (fe | be | middleware | etl | ...)')
    .option('--product <name>', 'Optional product name scope')
    .option('--archetype <id>', 'Optional UI archetype id')
    .option(
      '--ledger <path>',
      `Private JSONL ledger path (default: ${defaultCorrectionLedgerPath()}; must be inside that directory unless QULIB_MCP_ALLOWED_ROOTS lists the directory holding it)`
    )
    .option('--json', 'Emit JSON output to stdout', false)
    .action(
      async (opts: {
        category: string;
        mistake: string;
        correction: string;
        rule: string;
        severity?: string;
        layer?: string;
        product?: string;
        archetype?: string;
        ledger?: string;
        json?: boolean;
      }) => {
        await runLearnRecord({ ...opts, json: Boolean(opts.json) });
      }
    );

  learn
    .command('compile-prompt')
    .description('Compile a deterministic 3-layer Turn Prompt (Rubric + <=4KB Capsule + <=1KB Corrections)')
    .requiredOption('--manifest <path>', 'Path to local private manifest JSON')
    .requiredOption('--turn <type>', `Turn type (${TURN_TYPES.join(' | ')})`)
    .option(
      '--ledger <path>',
      `Private JSONL ledger path (default: ${defaultCorrectionLedgerPath()}; must be inside that directory unless QULIB_MCP_ALLOWED_ROOTS lists the directory holding it)`
    )
    .option('--layer <layer>', 'Optional target spec layer')
    .option('--context <text>', 'Optional secret-free task context')
    .option('--json', 'Emit JSON output to stdout', false)
    .action(
      async (opts: {
        manifest: string;
        turn: string;
        ledger?: string;
        layer?: string;
        context?: string;
        json?: boolean;
      }) => {
        await runLearnCompilePrompt({ ...opts, json: Boolean(opts.json) });
      }
    );
}
