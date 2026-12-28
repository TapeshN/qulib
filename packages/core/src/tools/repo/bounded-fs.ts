import glob from 'fast-glob';
import { lstat, realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { readBoundedRegularFile } from '../../security/bounded-read.js';

export interface RepoScanBudgetOptions {
  maxDepth?: number;
  maxFilesPerGlob?: number;
  maxEntriesVisited?: number;
  maxTotalFilesRead?: number;
  maxFileBytes?: number;
  maxAggregateBytes?: number;
  maxScanDurationMs?: number;
  signal?: AbortSignal;
  /**
   * The caller asserts `repoPath` is the canonical directory it already authorised (for example
   * against `QULIB_MCP_ALLOWED_ROOTS`). The scan is pinned to that exact path: it refuses to run
   * if the path no longer resolves to itself (a component was swapped for a symlink), and file
   * reads must resolve inside it.
   */
  requireCanonicalRoot?: boolean;
}

type RepoScanNumericBudgets = Required<Omit<RepoScanBudgetOptions, 'signal' | 'requireCanonicalRoot'>>;

export const DEFAULT_REPO_SCAN_BUDGETS: RepoScanNumericBudgets = {
  maxDepth: 12,
  maxFilesPerGlob: 2000,
  maxEntriesVisited: 15_000,
  maxTotalFilesRead: 3500,
  maxFileBytes: 1024 * 1024, // 1 MiB per source/test/OpenAPI file
  maxAggregateBytes: 32 * 1024 * 1024, // 32 MiB total across one repo scan
  maxScanDurationMs: 30_000, // 30s hard scan wall-clock ceiling
};

/**
 * Stateful first-party work budget enforced across all streaming directory globs
 * and bounded descriptor file reads during a repository scan (`scanRepo`,
 * `discoverApiSurface`, `computeBlastRadius`).
 */
export class RepoScanBudgetTracker {
  readonly budgets: RepoScanNumericBudgets;
  readonly signal?: AbortSignal;
  readonly repoRootAbs: string;
  readonly requireCanonicalRoot: boolean;
  private canonicalRepoRoot: string | null = null;
  private readonly startedAt: number;
  filesRead = 0;
  entriesVisited = 0;
  private readonly visitedPaths = new Set<string>();
  aggregateBytesRead = 0;
  truncated = false;
  omittedCount = 0;
  readonly warnings: string[] = [];
  private readonly recordedWarningKeys = new Set<string>();

  constructor(repoPath: string, overrides?: RepoScanBudgetOptions) {
    this.repoRootAbs = resolve(repoPath);
    const { signal, requireCanonicalRoot, ...numericOverrides } = overrides ?? {};
    this.signal = signal;
    this.requireCanonicalRoot = requireCanonicalRoot === true;
    this.budgets = { ...DEFAULT_REPO_SCAN_BUDGETS, ...numericOverrides };
    this.startedAt = Date.now();
  }

  markTruncated(omittedDelta = 1, key?: string, warning?: string): void {
    this.truncated = true;
    if (omittedDelta > 0) {
      this.omittedCount += omittedDelta;
    }
    if (key && warning) {
      this.recordWarningOnce(key, warning);
    }
  }

  /** Records a non-truncating scan warning once per key (e.g. a malformed input that was skipped). */
  recordWarning(key: string, message: string): void {
    this.recordWarningOnce(key, message);
  }

  private recordWarningOnce(key: string, message: string): void {
    if (!this.recordedWarningKeys.has(key)) {
      this.recordedWarningKeys.add(key);
      this.warnings.push(message);
    }
  }

  isDeadlineExceeded(): boolean {
    if (this.signal?.aborted) {
      this.truncated = true;
      this.recordWarningOnce(
        'aborted',
        'Repository scan cancelled via AbortSignal; returning partial bounded inventory.'
      );
      return true;
    }
    if (Date.now() - this.startedAt > this.budgets.maxScanDurationMs) {
      this.truncated = true;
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
      if (this.requireCanonicalRoot) {
        await this.assertRootUnchanged();
        this.canonicalRepoRoot = this.repoRootAbs;
      } else {
        this.canonicalRepoRoot = await realpath(this.repoRootAbs);
      }
    }
    return this.canonicalRepoRoot;
  }

  /** Canonical repository root every read is contained in (pinned on first use). */
  async getCanonicalRoot(): Promise<string> {
    return this.ensureCanonicalRoot();
  }

  /**
   * With `requireCanonicalRoot`, throws unless the pinned root still resolves to itself, so a
   * root or ancestor swapped for a symlink after the caller's authorisation stops the scan.
   * A no-op otherwise.
   */
  async assertRootUnchanged(): Promise<void> {
    if (!this.requireCanonicalRoot) return;
    let real: string;
    try {
      real = await realpath(this.repoRootAbs);
    } catch {
      throw new Error('Security violation: repository root is no longer accessible after validation.');
    }
    if (real !== this.repoRootAbs) {
      throw new Error('Security violation: repository root changed after validation; refusing to scan.');
    }
  }

  /**
   * Incremental streaming glob that enforces wall-clock deadlines, AbortSignal,
   * aggregate `maxEntriesVisited`, and per-glob `maxFilesPerGlob` DURING traversal
   * rather than materializing an unbounded match array first.
   */
  async boundedGlob(
    patterns: string[],
    options: { ignore?: string[]; onlyDirectories?: boolean; absolute?: boolean; deep?: number } = {}
  ): Promise<string[]> {
    if (this.isDeadlineExceeded()) {
      this.omittedCount += 1;
      return [];
    }
    await this.assertRootUnchanged();

    const stream = glob.stream(patterns, {
      cwd: this.repoRootAbs,
      onlyFiles: !options.onlyDirectories,
      onlyDirectories: Boolean(options.onlyDirectories),
      absolute: options.absolute ?? true,
      followSymbolicLinks: false,
      suppressErrors: true,
      deep: Math.min(options.deep ?? this.budgets.maxDepth, this.budgets.maxDepth),
      ignore: options.ignore ?? [],
    });

    const destroyStream = () => {
      const destroyable = stream as unknown as { destroy?: () => void };
      if (typeof destroyable.destroy === 'function') {
        destroyable.destroy();
      }
    };

    const onAbort = () => destroyStream();
    this.signal?.addEventListener('abort', onAbort, { once: true });
    const remainingMs = Math.max(1, this.budgets.maxScanDurationMs - (Date.now() - this.startedAt));
    const deadlineTimer = setTimeout(() => {
      this.isDeadlineExceeded();
      this.omittedCount += 1;
      destroyStream();
    }, remainingMs);
    deadlineTimer.unref?.();

    const matches: string[] = [];
    try {
      for await (const rawEntry of stream) {
        if (this.isDeadlineExceeded()) {
          this.omittedCount += 1;
          destroyStream();
          break;
        }
        const entryStr = typeof rawEntry === 'string' ? rawEntry : rawEntry.toString('utf8');
        if (!this.visitedPaths.has(entryStr)) {
          this.visitedPaths.add(entryStr);
          this.entriesVisited = this.visitedPaths.size;
        }
        if (this.entriesVisited > this.budgets.maxEntriesVisited) {
          this.markTruncated(
            1,
            'maxEntriesVisited',
            `Repository traversal visited more than ${this.budgets.maxEntriesVisited} entries; stopping enumeration early.`
          );
          destroyStream();
          break;
        }
        if (matches.length >= this.budgets.maxFilesPerGlob) {
          this.markTruncated(
            1,
            `glob:${patterns[0] ?? 'pattern'}`,
            `Repository glob reached cap of ${this.budgets.maxFilesPerGlob} entries; stopping enumeration early.`
          );
          destroyStream();
          break;
        }
        matches.push(entryStr);
      }
    } catch {
      if (this.signal?.aborted) {
        this.isDeadlineExceeded();
      }
    } finally {
      clearTimeout(deadlineTimer);
      this.signal?.removeEventListener('abort', onAbort);
    }
    // Entries listed while the root pointed elsewhere must not reach the caller.
    await this.assertRootUnchanged();

    matches.sort();
    return matches;
  }

  /**
   * Safely reads a repository file if and only if:
   * - Total scan time, file-count, and aggregate-byte budgets are within limits
   * - Target is a regular file (not a symlink/FIFO/device) contained within `realpath(repoPath)`
   * - File byte length <= `maxFileBytes` (verified on opened descriptor via `O_NOFOLLOW`)
   * Returns `null` when skipped due to any budget or containment rule.
   */
  async readBoundedTextFile(absFilePath: string): Promise<string | null> {
    if (this.isDeadlineExceeded()) {
      this.omittedCount += 1;
      return null;
    }
    if (this.filesRead >= this.budgets.maxTotalFilesRead) {
      this.markTruncated(
        1,
        'maxTotalFilesRead',
        `Repository scan file-read budget (${this.budgets.maxTotalFilesRead} files) reached; remaining files skipped.`
      );
      return null;
    }
    if (this.aggregateBytesRead >= this.budgets.maxAggregateBytes) {
      this.markTruncated(
        1,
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
      this.markTruncated(
        1,
        `oversized:${absFilePath}`,
        `Skipped oversized repository file (${st.size} bytes > ${this.budgets.maxFileBytes} limit).`
      );
      return null;
    }
    if (this.aggregateBytesRead + st.size > this.budgets.maxAggregateBytes) {
      this.markTruncated(
        1,
        'maxAggregateBytes',
        `Repository scan aggregate byte budget (${this.budgets.maxAggregateBytes} bytes) reached; remaining files skipped.`
      );
      return null;
    }

    let rootReal: string;
    let fileReal: string;
    try {
      rootReal = await this.ensureCanonicalRoot();
      fileReal = await realpath(absFilePath);
    } catch {
      return null;
    }
    if (fileReal !== rootReal && !fileReal.startsWith(rootReal + sep)) {
      return null;
    }

    let content: string;
    try {
      content = await readBoundedRegularFile(absFilePath, {
        maxBytes: this.budgets.maxFileBytes,
        allowedRoots: [rootReal],
        allowedRootsAreCanonical: true,
        label: 'repository file',
      });
    } catch {
      return null;
    }
    this.filesRead += 1;
    this.aggregateBytesRead += Buffer.byteLength(content, 'utf8');
    return content;
  }
}
