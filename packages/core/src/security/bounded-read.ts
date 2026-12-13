import { constants, realpathSync } from 'node:fs';
import { lstat, open, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';

export const DEFAULT_MAX_ARTIFACT_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB

export interface BoundedReadOptions {
  maxBytes?: number;
  allowedRoots?: string[];
  /**
   * The `allowedRoots` entries are already canonical directories the caller pinned earlier.
   * They are then compared as given instead of being re-resolved, so a root swapped for a
   * symlink after the caller pinned it cannot move the containment boundary.
   */
  allowedRootsAreCanonical?: boolean;
  label?: string;
  requireOwnerOnly?: boolean;
}

function splitRootsList(raw: string | undefined): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const sepChar = process.platform === 'win32' ? ';' : ':';
  const parts = raw.includes(sepChar) ? raw.split(sepChar) : raw.split(',');
  const roots = parts.map((p) => p.trim()).filter(Boolean).map((p) => resolve(p));
  return roots.length > 0 ? [...new Set(roots)] : undefined;
}

function canonicalOrResolved(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isWithinAnyRoot(candidate: string, roots: string[]): boolean {
  const c = canonicalOrResolved(candidate);
  return roots.some((r) => {
    const cr = canonicalOrResolved(r);
    return c === cr || c.startsWith(cr + sep);
  });
}

export function parseAllowedFilesystemRootsEnv(
  raw?: string
): string[] | undefined {
  if (raw !== undefined) {
    return splitRootsList(raw);
  }
  return splitRootsList(process.env.QULIB_MCP_ALLOWED_ROOTS);
}

/**
 * Resolves allowed filesystem roots for report-reading operations (`qulib_diff`,
 * `analyze diff`). When BOTH `QULIB_MCP_ALLOWED_ROOTS` and
 * `QULIB_REPORTS_ALLOWED_ROOT` are configured, enforces their narrow intersection
 * so broader general MCP roots never silently override a stricter dedicated report root.
 */
export function parseAllowedReportRootsEnv(
  env: NodeJS.ProcessEnv = process.env
): string[] | undefined {
  const generalRoots = splitRootsList(env.QULIB_MCP_ALLOWED_ROOTS);
  const reportRoots = splitRootsList(env.QULIB_REPORTS_ALLOWED_ROOT);
  if (generalRoots && reportRoots) {
    // Keep any reportRoot contained inside a generalRoot, and any generalRoot contained inside a reportRoot
    const intersected = [
      ...reportRoots.filter((rr) => isWithinAnyRoot(rr, generalRoots)),
      ...generalRoots.filter((gr) => isWithinAnyRoot(gr, reportRoots)),
    ];
    if (intersected.length === 0) {
      throw new Error(
        'Security violation: QULIB_REPORTS_ALLOWED_ROOT and QULIB_MCP_ALLOWED_ROOTS have an empty intersection; refusing report access.'
      );
    }
    return [...new Set(intersected)];
  }
  return reportRoots ?? generalRoots;
}

/**
 * Test-only seams (not re-exported from the package entry point). `beforeOpen` runs after the
 * containment check and before the descriptor is opened, so a test can swap a path component
 * at exactly the check/use boundary.
 */
export const __testHooks: { beforeOpen?: (abs: string) => Promise<void> | void } = {};

function isWithinCanonicalRoot(candidate: string, rootReal: string): boolean {
  return candidate === rootReal || candidate.startsWith(rootReal + sep);
}

async function canonicalAllowedRoots(roots: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const root of roots) {
    try {
      out.push(await realpath(resolve(root)));
    } catch {
      // Ignore non-existent configured root candidate
    }
  }
  return out;
}

/**
 * Canonical form of `abs` for a containment decision, without revealing whether the leaf
 * exists: realpath of the deepest existing ancestor, joined with the remaining components.
 */
async function canonicalizeForContainment(abs: string): Promise<string> {
  const tail: string[] = [];
  let current = abs;
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length > 0 ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return abs;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Validates that an absolute or relative path resolves inside `allowedRoots` (when configured),
 * is a regular non-symlink file (never a FIFO, socket, device, or directory), is within
 * `maxBytes`, and re-verifies the opened file descriptor before reading into a bounded buffer.
 *
 * When `allowedRoots` is set, containment is decided BEFORE any caller-visible metadata check
 * (existence, type, size), so an out-of-root path always yields the same generic error. After
 * the descriptor is opened, the path is re-resolved and must still sit inside a root AND name
 * the very inode that was opened, so a component swapped between check and open is refused.
 */
export async function readBoundedRegularFile(
  filePath: string,
  options: BoundedReadOptions = {}
): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ARTIFACT_FILE_BYTES;
  const label = options.label ?? 'artifact file';
  const norm = normalize(filePath.trim());
  if (!norm) {
    throw new Error(`Invalid ${label}: path must be non-empty.`);
  }
  const abs = isAbsolute(norm) ? resolve(norm) : resolve(process.cwd(), norm);

  // Unconditionally block special OS pseudo-filesystems
  if (abs.startsWith('/dev/') || abs.startsWith('/proc/') || abs.startsWith('/sys/')) {
    throw new Error(`Security violation: refusing to read special device/proc path for ${label}.`);
  }

  const outsideRootsError = () =>
    new Error(`Security violation: ${label} is outside configured allowed filesystem roots.`);
  const rootReals =
    options.allowedRoots && options.allowedRoots.length > 0
      ? options.allowedRootsAreCanonical
        ? options.allowedRoots.map((r) => resolve(r))
        : await canonicalAllowedRoots(options.allowedRoots)
      : undefined;
  if (rootReals) {
    const candidate = await canonicalizeForContainment(abs);
    if (!rootReals.some((r) => isWithinCanonicalRoot(candidate, r))) {
      throw outsideRootsError();
    }
  }

  let preStat;
  try {
    preStat = await lstat(abs);
  } catch {
    throw new Error(`${label} does not exist or is not accessible: ${abs}`);
  }
  if (preStat.isSymbolicLink()) {
    throw new Error(`Security violation: refusing to read symlink for ${label} (${abs}).`);
  }
  if (!preStat.isFile()) {
    throw new Error(`Security violation: ${label} must be a regular file (FIFOs, devices, and directories are rejected).`);
  }
  if (preStat.size > maxBytes) {
    throw new Error(`${label} exceeds maximum size limit (${preStat.size} bytes > ${maxBytes} bytes).`);
  }

  const canonicalFile = await realpath(abs);
  if (rootReals && !rootReals.some((r) => isWithinCanonicalRoot(canonicalFile, r))) {
    throw outsideRootsError();
  }

  await __testHooks.beforeOpen?.(abs);

  const openFlags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0);
  const fh = await open(abs, openFlags);
  try {
    const fdStat = await fh.stat();
    if (!fdStat.isFile()) {
      throw new Error(`Security violation: ${label} descriptor is not a regular file.`);
    }
    if (preStat.ino !== 0 && fdStat.ino !== 0 && fdStat.ino !== preStat.ino) {
      throw new Error(`Security violation: ${label} changed inode during open (possible TOCTOU replacement).`);
    }
    if (rootReals) {
      // Bind containment to the opened descriptor: the path must still resolve inside a root
      // and to the same file, or an ancestor was swapped between the check and the open.
      let postReal: string;
      let postStat;
      try {
        postReal = await realpath(abs);
        postStat = await stat(postReal);
      } catch {
        throw new Error(`Security violation: ${label} changed during open (possible TOCTOU replacement).`);
      }
      if (
        !rootReals.some((r) => isWithinCanonicalRoot(postReal, r)) ||
        postStat.dev !== fdStat.dev ||
        postStat.ino !== fdStat.ino
      ) {
        throw new Error(`Security violation: ${label} changed during open (possible TOCTOU replacement).`);
      }
    }
    if (options.requireOwnerOnly && process.platform !== 'win32') {
      if (typeof process.getuid === 'function' && fdStat.uid !== process.getuid()) {
        throw new Error(`Security violation: ${label} is not owned by the current user.`);
      }
      if ((fdStat.mode & 0o077) !== 0) {
        throw new Error(
          `Security violation: ${label} has group or world permissions (mode 0o${(fdStat.mode & 0o777).toString(8)}); set chmod 600.`
        );
      }
    }
    if (fdStat.size > maxBytes) {
      throw new Error(`${label} exceeds maximum size limit (${fdStat.size} bytes > ${maxBytes} bytes).`);
    }
    const allocSize = Math.max(0, Math.min(fdStat.size, maxBytes));
    if (allocSize === 0) return '';
    const buf = Buffer.alloc(allocSize);
    let totalRead = 0;
    while (totalRead < allocSize) {
      const chunk = await fh.read(buf, totalRead, allocSize - totalRead, totalRead);
      if (chunk.bytesRead === 0) break;
      totalRead += chunk.bytesRead;
    }
    // Check if file grew past maxBytes while reading
    const extraProbe = Buffer.alloc(1);
    const extra = await fh.read(extraProbe, 0, 1, totalRead);
    if (extra.bytesRead > 0 && totalRead >= maxBytes) {
      throw new Error(`${label} grew beyond maximum size limit (${maxBytes} bytes) during read.`);
    }
    return buf.subarray(0, totalRead).toString('utf8');
  } finally {
    await fh.close();
  }
}
