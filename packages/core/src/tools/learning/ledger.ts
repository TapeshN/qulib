import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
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
    ruleDirective: secretFreeText(1, 240, 'ruleDirective'),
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
    ruleDirective: secretFreeText(1, 240, 'ruleDirective'),
    severity: CorrectionSeveritySchema.optional(),
  })
  .strict();

export type AppendCorrectionInput = z.infer<typeof AppendCorrectionInputSchema>;

export interface CorrectionLedgerOptions {
  /**
   * Local/private path to the JSONL correction ledger.
   * Defaults to `~/.qulib/learning/corrections.jsonl` (owner-only 0600, never inside a tracked public repo).
   */
  ledgerPath?: string;
  /** Optional allowed root directories when restricting filesystem access. */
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
  return join(homedir(), '.qulib', 'learning', 'corrections.jsonl');
}

function resolveLedgerPath(ledgerPath?: string): string {
  const raw = ledgerPath?.trim() || defaultCorrectionLedgerPath();
  return isAbsolute(raw) ? resolve(raw) : resolve(process.cwd(), raw);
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
 * Returns `[]` cleanly if the ledger file does not exist yet.
 */
export async function readCorrectionLedger(
  options: ReadCorrectionLedgerOptions = {}
): Promise<CorrectionRecord[]> {
  const absPath = resolveLedgerPath(options.ledgerPath);
  const allowedRoots = options.allowedRoots ?? parseAllowedFilesystemRootsEnv();

  if (!existsSync(absPath)) {
    return [];
  }

  const raw = await readBoundedRegularFile(absPath, {
    maxBytes: MAX_LEDGER_BYTES,
    allowedRoots,
    label: 'correction ledger',
  });

  const parsed: CorrectionRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      const checked = CorrectionRecordSchema.safeParse(obj);
      if (checked.success) {
        parsed.push(checked.data);
      }
    } catch {
      // Skip malformed line safely
    }
  }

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
 */
export async function appendCorrectionRecord(
  input: AppendCorrectionInput,
  options: CorrectionLedgerOptions = {}
): Promise<{ record: CorrectionRecord; ledgerPath: string; totalRecords: number; deduplicated: boolean }> {
  const validInput = AppendCorrectionInputSchema.parse(input);
  const absPath = resolveLedgerPath(options.ledgerPath);
  const allowedRoots = options.allowedRoots ?? parseAllowedFilesystemRootsEnv();

  const existing = await readCorrectionLedger({
    ledgerPath: absPath,
    allowedRoots,
  });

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

  const parentDir = dirname(absPath);
  const fileName = basename(absPath);
  const writtenPath = await safeWriteFileWithinRoot(parentDir, fileName, jsonl, {
    mode: 0o600,
    dirMode: 0o700,
    ...(allowedRoots && allowedRoots.length === 1 ? { trustedBaseDir: allowedRoots[0] } : {}),
  });

  return {
    record: resultRecord!,
    ledgerPath: writtenPath,
    totalRecords: bounded.length,
    deduplicated,
  };
}
