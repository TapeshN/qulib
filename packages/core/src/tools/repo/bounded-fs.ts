import glob from 'fast-glob';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';

export interface RepoScanBudgetOptions {
  maxDepth?: number;
  maxFilesPerGlob?: number;
  maxTotalFilesRead?: number;
  maxFileBytes?: number;
  maxAggregateBytes?: number;
  maxScanDurationMs?: number;
}

export const DEFAULT_REPO_SCAN_BUDGETS: Required<RepoScanBudgetOptions> = {
  maxDepth: 12,
  maxFilesPerGlob: 2000,
  maxTotalFilesRead: 3500,
  maxFileBytes: 1024 * 1024, // 1 MiB per source/test/OpenAPI file
  maxAggregateBytes: 32 * 1024 * 1024, // 32 MiB total across one repo scan
  maxScanDurationMs: 30_000, // 30s hard scan wall-clock ceiling
};

/**
 * Stateful first-party work budget enforced across all recursive globs and file
 * reads during a repository scan (`scanRepo`, `discoverApiSurface`, `computeBlastRadius`).
 */
export class RepoScanBudgetTracker {
  readonly budgets: Required<RepoScanBudgetOptions>;
  readonly repoRootAbs: string;
  private canonicalRepoRoot: string | null = null;
  private readonly startedAt: number;
  filesRead = 0;
  aggregateBytesRead = 0;
  readonly warnings: string[] = [];
  private readonly recordedWarningKeys = new Set<string>();

  constructor(repoPath: string, overrides?: RepoScanBudgetOptions) {
    this.repoRootAbs = resolve(repoPath);
    this.budgets = { ...DEFAULT_REPO_SCAN_BUDGETS, ...(overrides ?? {}) };
    this.startedAt = Date.now();
  }

  private recordWarningOnce(key: string, message: string): void {
    if (!this.recordedWarningKeys.has(key)) {
      this.recordedWarningKeys.add(key);
      this.warnings.push(message);
    }
  }

  isDeadlineExceeded(): boolean {
    if (Date.now() - this.startedAt > this.budgets.maxScanDurationMs) {
      this.recordWarningOnce(
        'deadline',
        `Repository scan time budget (${this.budgets.maxScanDurationMs}ms) reached; returning partial bounded inventory.`
      );
      return true;
    }
    return false;
  }

  private async ensureCanonicalRoot(): Promise<string> {
    if (this.canonicalRepoRoot === null) {
      this.canonicalRepoRoot = await realpath(this.repoRootAbs);
    }
    return this.canonicalRepoRoot;
  }

  async boundedGlob(patterns: string[], options: { ignore?: string[]; onlyDirectories?: boolean; absolute?: boolean; deep?: number } = {}): Promise<string[]> {
    if (this.isDeadlineExceeded()) {
      return [];
    }
    const matches = await glob(patterns, {
      cwd: this.repoRootAbs,
      onlyFiles: !options.onlyDirectories,
      onlyDirectories: Boolean(options.onlyDirectories),
      absolute: options.absolute ?? true,
      followSymbolicLinks: false,
      suppressErrors: true,
      deep: Math.min(options.deep ?? this.budgets.maxDepth, this.budgets.maxDepth),
      ignore: options.ignore ?? [],
    });
    if (matches.length > this.budgets.maxFilesPerGlob) {
      this.recordWarningOnce(
        `glob:${patterns[0] ?? 'pattern'}`,
        `Repository glob matched ${matches.length} entries; capped at ${this.budgets.maxFilesPerGlob}.`
      );
      return matches.slice(0, this.budgets.maxFilesPerGlob);
    }
    return matches;
  }

  /**
   * Safely reads a repository file if and only if:
   * - Total scan time, file-count, and aggregate-byte budgets are within limits
   * - Target is a regular file (not a symlink) contained within `realpath(repoPath)`
   * - File byte length <= `maxFileBytes`
   * Returns `null` when skipped due to any budget or containment rule.
   */
  async readBoundedTextFile(absFilePath: string): Promise<string | null> {
    if (this.isDeadlineExceeded()) {
      return null;
    }
    if (this.filesRead >= this.budgets.maxTotalFilesRead) {
      this.recordWarningOnce(
        'maxTotalFilesRead',
        `Repository scan file-read budget (${this.budgets.maxTotalFilesRead} files) reached; remaining files skipped.`
      );
      return null;
    }
    if (this.aggregateBytesRead >= this.budgets.maxAggregateBytes) {
      this.recordWarningOnce(
        'maxAggregateBytes',
        `Repository scan aggregate byte budget (${this.budgets.maxAggregateBytes} bytes) reached; remaining files skipped.`
      );
      return null;
    }

    let st;
    try {
      st = await lstat(absFilePath);
    } catch {
      return null;
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    if (st.size > this.budgets.maxFileBytes) {
      this.recordWarningOnce(
        `oversized:${absFilePath}`,
        `Skipped oversized repository file (${st.size} bytes > ${this.budgets.maxFileBytes} limit).`
      );
      return null;
    }
    if (this.aggregateBytesRead + st.size > this.budgets.maxAggregateBytes) {
      this.recordWarningOnce(
        'maxAggregateBytes',
        `Repository scan aggregate byte budget (${this.budgets.maxAggregateBytes} bytes) reached; remaining files skipped.`
      );
      return null;
    }

    const rootReal = await this.ensureCanonicalRoot();
    let fileReal: string;
    try {
      fileReal = await realpath(absFilePath);
    } catch {
      return null;
    }
    if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) {
      return null;
    }

    let content: string;
    try {
      content = await readFile(fileReal, 'utf8');
    } catch {
      return null;
    }
    this.filesRead += 1;
    this.aggregateBytesRead += Buffer.byteLength(content, 'utf8');
    return content;
  }
}
