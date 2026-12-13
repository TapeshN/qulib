import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  SpecLayerSchema,
  findSecretViolationInString,
  type SpecLayer,
} from '../../schemas/product-manifest.schema.js';
import {
  parseAllowedFilesystemRootsEnv,
  readBoundedRegularFile,
} from '../../security/bounded-read.js';
import { safeWriteFileWithinRoot } from '../../security/safe-write.js';

export const CORRECTION_CATEGORIES = [
  'selector_drift',
  'blank_viewport_oracle',
  'layer_routing',
  'tag_budget',
  'stanza_reuse',
  'hard_wait',
  'false_positive',
  'api_contract',
  'etl_conversion',
  'prompt_policy',
  'other',
] as const;

export const CorrectionCategorySchema = z.enum(CORRECTION_CATEGORIES);
export type CorrectionCategory = z.infer<typeof CorrectionCategorySchema>;

export const CorrectionSeveritySchema = z.enum(['critical', 'high', 'medium', 'low']);
export type CorrectionSeverity = z.infer<typeof CorrectionSeveritySchema>;

export const MAX_RULE_DIRECTIVE_CHARS = 240;

const DIRECTIVE_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const DIRECTIVE_CODE_FENCE = /`{3,}|~{3,}/;
const DIRECTIVE_HEADING_MARKER = /(?:^|\s)#+(?=\s|$)/;

/**
 * A rule directive is replayed into later prompts, so it has to stay one plain line of text:
 * no line breaks or control characters, no code fences, no markdown heading markers. Returns
 * what was found, or `null` when the directive is clean. ("issue #12" and "C#" are fine: a
 * heading marker is a run of "#" standing on its own.)
 */
function findDirectiveViolation(text: string): string | null {
  if (DIRECTIVE_CONTROL_CHARS.test(text)) return 'a line break or control character';
  if (DIRECTIVE_CODE_FENCE.test(text)) return 'a code fence';
  if (DIRECTIVE_HEADING_MARKER.test(text)) return 'a markdown heading marker';
  return null;
}

/**
 * Reduces directive text to a single plain line for use inside a prompt: line breaks and
 * control characters become spaces, code fences and heading markers are removed, whitespace is
 * collapsed and the length is capped. The ledger schema refuses directives that would need
 * this; the prompt compiler applies it anyway, so the text it emits never depends on where a
 * record came from.
 */
export function sanitizeCorrectionDirective(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ')
    .replace(/`{3,}|~{3,}/g, ' ')
    .replace(/(^|\s)#+(?=\s|$)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_RULE_DIRECTIVE_CHARS);
}

function secretFreeText(min: number, max: number, label: string) {
  return z
    .string()
    .min(min)
    .max(max)
    .superRefine((val, ctx) => {
      const hit = findSecretViolationInString(val);
      if (hit) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Secret-free ledger policy violation in ${label}: detected ${hit}.`,
        });
      }
    });
}

function ruleDirectiveText() {
  return secretFreeText(1, MAX_RULE_DIRECTIVE_CHARS, 'ruleDirective').superRefine((val, ctx) => {
    const hit = findDirectiveViolation(val);
    if (hit) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `ruleDirective must be a single plain-text line: detected ${hit}.`,
      });
    }
  });
}

export const CorrectionRecordSchema = z
  .object({
    id: secretFreeText(4, 96, 'id'),
    recordedAt: z.string().datetime(),
    category: CorrectionCategorySchema,
    productName: secretFreeText(1, 160, 'productName').optional(),
    layer: SpecLayerSchema.optional(),
    archetype: secretFreeText(1, 80, 'archetype').optional(),
    mistake: secretFreeText(1, 400, 'mistake'),
    correction: secretFreeText(1, 500, 'correction'),
    ruleDirective: ruleDirectiveText(),
    severity: CorrectionSeveritySchema.default('high'),
    occurrences: z.number().int().min(1).max(10000).default(1),
  })
  .strict();

export type CorrectionRecord = z.infer<typeof CorrectionRecordSchema>;

export const AppendCorrectionInputSchema = z
  .object({
    id: secretFreeText(4, 96, 'id').optional(),
    recordedAt: z.string().datetime().optional(),
    category: CorrectionCategorySchema,
    productName: secretFreeText(1, 160, 'productName').optional(),
    layer: SpecLayerSchema.optional(),
    archetype: secretFreeText(1, 80, 'archetype').optional(),
    mistake: secretFreeText(1, 400, 'mistake'),
    correction: secretFreeText(1, 500, 'correction'),
    ruleDirective: ruleDirectiveText(),
    severity: CorrectionSeveritySchema.optional(),
  })
  .strict();

export type AppendCorrectionInput = z.infer<typeof AppendCorrectionInputSchema>;

export interface CorrectionLedgerOptions {
  /**
   * Local/private path to the JSONL correction ledger.
   * Defaults to `~/.qulib/learning/corrections.jsonl` (owner-only 0600, never inside a tracked public repo).
   * Must resolve inside the default ledger directory (`~/.qulib/learning/`) unless `allowedRoots`
   * (or `QULIB_MCP_ALLOWED_ROOTS`) is configured, in which case it must resolve inside one of those roots.
   */
  ledgerPath?: string;
  /**
   * Directories the ledger may live in. When set (here or via `QULIB_MCP_ALLOWED_ROOTS`) they
   * replace the default ledger directory as the only accepted locations.
   */
  allowedRoots?: string[];
}

export interface ReadCorrectionLedgerOptions extends CorrectionLedgerOptions {
  category?: CorrectionCategory;
  layer?: SpecLayer;
  productName?: string;
  limit?: number;
}

const MAX_LEDGER_BYTES = 1024 * 1024; // 1 MiB
const MAX_LEDGER_RECORDS = 500;

const SEVERITY_RANK: Record<CorrectionSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

/**
 * Returns the default private user-local correction ledger path (`~/.qulib/learning/corrections.jsonl`).
 * Client mistakes and learned directives are kept out of public Git repositories by default.
 */
export function defaultCorrectionLedgerPath(): string {
  return join(defaultCorrectionLedgerDir(), 'corrections.jsonl');
}

function defaultCorrectionLedgerDir(): string {
  return join(homedir(), '.qulib', 'learning');
}

/**
 * Canonical form of a path that may not exist yet: the realpath of its deepest existing
 * ancestor, re-joined with the remainder. Symlinks anywhere in the existing part are resolved,
 * so containment is decided on where the path really leads.
 */
function canonicalizeExistingPrefix(absPath: string): string {
  const remainder: string[] = [];
  let current = absPath;
  for (;;) {
    try {
      const real = realpathSync(current);
      return remainder.length > 0 ? join(real, ...remainder.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absPath;
      remainder.push(basename(current));
      current = parent;
    }
  }
}

interface ConfinedLedgerPath {
  /** Canonical absolute path of the ledger file (never a symlink). */
  absPath: string;
  /** Canonical directory the ledger is confined to. */
  baseDir: string;
}

/**
 * Resolves a ledger path and refuses it unless it is a regular (or not yet existing) file
 * inside an accepted location:
 *   - no roots configured: only the default ledger directory (`~/.qulib/learning/`);
 *   - roots configured: only those roots (the default directory is no longer implied).
 *
 * The ledger is rewritten whole on every append, so an unconfined path would let a caller
 * replace any file the process can write. The location check runs before the file is looked
 * at, so a refusal says nothing about whether the named file exists or how large it is.
 */
async function resolveConfinedLedgerPath(
  ledgerPath: string | undefined,
  allowedRoots: string[] | undefined
): Promise<ConfinedLedgerPath> {
  const raw = ledgerPath?.trim() || defaultCorrectionLedgerPath();
  if (raw.includes('\0')) {
    throw new Error('Security violation: correction ledger path must not contain a NUL byte.');
  }
  const lexical = isAbsolute(raw) ? resolve(raw) : resolve(process.cwd(), raw);

  const configuredRoots = (allowedRoots ?? []).map((root) => resolve(root));
  const usingConfiguredRoots = configuredRoots.length > 0;
  const bases = usingConfiguredRoots ? configuredRoots : [defaultCorrectionLedgerDir()];
  if (bases.some((base) => base === parse(base).root)) {
    throw new Error(
      'Security violation: a filesystem root cannot be an allowed root for the correction ledger.'
    );
  }

  const canonical = canonicalizeExistingPrefix(lexical);
  const baseDir = bases
    .map((base) => canonicalizeExistingPrefix(base))
    .find((base) => canonical.startsWith(base + sep));
  if (!baseDir) {
    throw new Error(
      usingConfiguredRoots
        ? 'Security violation: correction ledger path must reside within configured QULIB_MCP_ALLOWED_ROOTS.'
        : 'Security violation: correction ledger path must reside within the default ledger directory (~/.qulib/learning/). ' +
            'Set QULIB_MCP_ALLOWED_ROOTS to the directory that holds the ledger to keep it elsewhere.'
    );
  }

  let stats;
  try {
    stats = await lstat(lexical);
  } catch {
    stats = undefined; // not created yet
  }
  if (stats?.isSymbolicLink()) {
    throw new Error('Security violation: refusing symlink at correction ledger path.');
  }
  if (stats && !stats.isFile()) {
    throw new Error('Security violation: correction ledger path must be a regular file.');
  }

  return { absPath: canonical, baseDir };
}

/**
 * Loads the records of a confined ledger file (`[]` when it does not exist yet).
 * `tolerant` skips lines that are not ledger records; `strict` refuses the file instead,
 * which is what a rewrite needs so foreign content is never silently dropped.
 */
async function loadLedgerRecords(
  confined: ConfinedLedgerPath,
  mode: 'tolerant' | 'strict'
): Promise<CorrectionRecord[]> {
  if (!existsSync(confined.absPath)) {
    return [];
  }

  const raw = await readBoundedRegularFile(confined.absPath, {
    maxBytes: MAX_LEDGER_BYTES,
    allowedRoots: [confined.baseDir],
    label: 'correction ledger',
  });

  const records: CorrectionRecord[] = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    let record: CorrectionRecord | undefined;
    try {
      const checked = CorrectionRecordSchema.safeParse(JSON.parse(trimmed) as unknown);
      if (checked.success) record = checked.data;
    } catch {
      // not JSON
    }
    if (record) {
      records.push(record);
    } else if (mode === 'strict') {
      throw new Error(
        `Security violation: refusing to rewrite correction ledger: line ${i + 1} of the existing file is not a correction ledger record. ` +
          'Repair or move the file, or choose another ledger path.'
      );
    }
  }
  return records;
}

function deterministicCorrectionId(category: string, ruleDirective: string): string {
  const hash = createHash('sha256')
    .update(`${category.toLowerCase()}::${ruleDirective.trim().toLowerCase()}`, 'utf8')
    .digest('hex')
    .slice(0, 12);
  return `corr-${hash}`;
}

function sortRecordsByPriority(records: readonly CorrectionRecord[]): CorrectionRecord[] {
  return [...records].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity];
    if (sevDiff !== 0) return sevDiff;
    if (b.occurrences !== a.occurrences) return b.occurrences - a.occurrences;
    return b.recordedAt.localeCompare(a.recordedAt);
  });
}

/**
 * Reads and validates a private JSONL correction ledger via bounded non-symlink I/O.
 * The path is confined exactly as for writes (see `CorrectionLedgerOptions.ledgerPath`).
 * Returns `[]` cleanly if the ledger file does not exist yet; lines that are not ledger
 * records are skipped.
 */
export async function readCorrectionLedger(
  options: ReadCorrectionLedgerOptions = {}
): Promise<CorrectionRecord[]> {
  const allowedRoots = options.allowedRoots ?? parseAllowedFilesystemRootsEnv();
  const confined = await resolveConfinedLedgerPath(options.ledgerPath, allowedRoots);
  const parsed = await loadLedgerRecords(confined, 'tolerant');

  let filtered = parsed;
  if (options.category) {
    filtered = filtered.filter((r) => r.category === options.category);
  }
  if (options.layer) {
    filtered = filtered.filter((r) => r.layer === options.layer);
  }
  if (options.productName) {
    const needle = options.productName.toLowerCase();
    filtered = filtered.filter((r) => !r.productName || r.productName.toLowerCase() === needle);
  }

  const sorted = sortRecordsByPriority(filtered);
  return options.limit !== undefined ? sorted.slice(0, Math.max(0, options.limit)) : sorted;
}

/**
 * Appends (or deduplicates and increments occurrences for) a validated secret-free
 * `CorrectionRecord` in the private JSONL ledger with owner-only `0o600` permissions
 * and atomic symlink-safe writes.
 *
 * The ledger file is rewritten whole, so the write is refused unless the path is confined
 * (see `CorrectionLedgerOptions.ledgerPath`), is not a symlink, and any existing file holds
 * nothing but ledger records.
 */
export async function appendCorrectionRecord(
  input: AppendCorrectionInput,
  options: CorrectionLedgerOptions = {}
): Promise<{ record: CorrectionRecord; ledgerPath: string; totalRecords: number; deduplicated: boolean }> {
  const validInput = AppendCorrectionInputSchema.parse(input);
  const allowedRoots = options.allowedRoots ?? parseAllowedFilesystemRootsEnv();
  const confined = await resolveConfinedLedgerPath(options.ledgerPath, allowedRoots);

  const existing = await loadLedgerRecords(confined, 'strict');

  const now = validInput.recordedAt ?? new Date().toISOString();
  const keyCategory = validInput.category;
  const keyDirective = validInput.ruleDirective.trim().toLowerCase();

  let deduplicated = false;
  let resultRecord: CorrectionRecord;
  const updated: CorrectionRecord[] = [];

  for (const item of existing) {
    if (
      item.category === keyCategory &&
      item.ruleDirective.trim().toLowerCase() === keyDirective &&
      (item.productName ?? '') === (validInput.productName ?? '')
    ) {
      deduplicated = true;
      const mergedSeverity =
        SEVERITY_RANK[validInput.severity ?? 'high'] > SEVERITY_RANK[item.severity]
          ? (validInput.severity ?? 'high')
          : item.severity;
      resultRecord = CorrectionRecordSchema.parse({
        ...item,
        recordedAt: now,
        mistake: validInput.mistake,
        correction: validInput.correction,
        severity: mergedSeverity,
        occurrences: Math.min(10000, item.occurrences + 1),
      });
      updated.push(resultRecord);
    } else {
      updated.push(item);
    }
  }

  if (!deduplicated) {
    resultRecord = CorrectionRecordSchema.parse({
      id: validInput.id ?? deterministicCorrectionId(validInput.category, validInput.ruleDirective),
      recordedAt: now,
      category: validInput.category,
      ...(validInput.productName ? { productName: validInput.productName } : {}),
      ...(validInput.layer ? { layer: validInput.layer } : {}),
      ...(validInput.archetype ? { archetype: validInput.archetype } : {}),
      mistake: validInput.mistake,
      correction: validInput.correction,
      ruleDirective: validInput.ruleDirective,
      severity: validInput.severity ?? 'high',
      occurrences: 1,
    });
    updated.push(resultRecord);
  }

  const bounded = sortRecordsByPriority(updated).slice(0, MAX_LEDGER_RECORDS);
  const jsonl = `${bounded.map((r) => JSON.stringify(r)).join('\n')}\n`;

  const writtenPath = await safeWriteFileWithinRoot(
    dirname(confined.absPath),
    basename(confined.absPath),
    jsonl,
    {
      mode: 0o600,
      dirMode: 0o700,
      trustedBaseDir: confined.baseDir,
    }
  );

  return {
    record: resultRecord!,
    ledgerPath: writtenPath,
    totalRecords: bounded.length,
    deduplicated,
  };
}
