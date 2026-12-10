import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path';

export interface SafeWriteOptions {
  /** File permission mode (default 0o600). */
  mode?: number;
  /** Directory permission mode when creating missing directories (default 0o700). */
  dirMode?: number;
}

async function assertNotSymlink(targetPath: string, label: string): Promise<boolean> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Security violation: refusing to traverse or overwrite symlink at ${label} (${targetPath})`);
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Ensures `dirPath` exists without traversing any symlinked ancestor between
 * `canonicalRoot` and `dirPath`, and verifies canonical containment inside `canonicalRoot`.
 */
async function ensureContainedDirectory(
  canonicalRoot: string,
  relativeDir: string,
  dirMode: number
): Promise<string> {
  if (!relativeDir || relativeDir === '.') {
    return canonicalRoot;
  }
  const parts = relativeDir.split(/[\\/]+/).filter((p) => p.length > 0 && p !== '.');
  let current = canonicalRoot;
  for (const part of parts) {
    if (part === '..') {
      throw new Error(`Security violation: path traversal segment ".." in output directory "${relativeDir}"`);
    }
    current = join(current, part);
    const exists = await assertNotSymlink(current, 'intermediate output directory');
    if (!exists) {
      await mkdir(current, { mode: dirMode });
      await assertNotSymlink(current, 'newly created output directory');
    }
  }
  const canonicalCurrent = await realpath(current);
  if (canonicalCurrent !== canonicalRoot && !canonicalCurrent.startsWith(canonicalRoot + sep)) {
    throw new Error(
      `Security violation: resolved directory "${canonicalCurrent}" escapes output root "${canonicalRoot}"`
    );
  }
  return canonicalCurrent;
}

/**
 * Symlink-safe, canonical-root-contained atomic writer for all CLI reports,
 * scan-state JSON files, decision logs, baselines, storage states, and scaffolded specs.
 *
 * 1. Rejects symlinked output roots, symlinked intermediate directories, and symlinked target files.
 * 2. Verifies canonical parent containment under `realpath(rootDir)`.
 * 3. Writes to an exclusive (`wx`) owner-only sibling temp file and atomically renames into place.
 */
export async function safeWriteFileWithinRoot(
  rootDir: string,
  relativePath: string,
  content: string,
  options: SafeWriteOptions = {}
): Promise<string> {
  const mode = options.mode ?? 0o600;
  const dirMode = options.dirMode ?? 0o755;

  if (!relativePath || isAbsolute(relativePath)) {
    throw new Error(`Security violation: relativePath must be non-empty and relative (got "${relativePath}")`);
  }
  const normRel = normalize(relativePath);
  const relSegments = normRel.split(/[\\/]+/);
  if (relSegments.includes('..')) {
    throw new Error(`Security violation: path traversal detected in output relativePath "${relativePath}"`);
  }

  const absRoot = resolve(rootDir);
  const rootExists = await assertNotSymlink(absRoot, 'output root directory');
  if (!rootExists) {
    // Walk from the highest existing ancestor down to absRoot so no ancestor creation follows a leaf symlink
    await mkdir(absRoot, { recursive: true, mode: dirMode });
    await assertNotSymlink(absRoot, 'output root directory');
  }

  const canonicalRoot = await realpath(absRoot);
  const relDir = dirname(normRel);
  const canonicalParent = await ensureContainedDirectory(canonicalRoot, relDir, dirMode);

  const fileName = relSegments[relSegments.length - 1]!;
  const destPath = join(canonicalParent, fileName);
  const relCheck = relative(canonicalRoot, destPath);
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw new Error(`Security violation: destination "${destPath}" escapes canonical root "${canonicalRoot}"`);
  }

  await assertNotSymlink(destPath, 'destination artifact file');

  const tmpName = `.qulib-tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  const tmpPath = join(canonicalParent, tmpName);
  const handle = await open(tmpPath, 'wx', mode);
  try {
    await handle.writeFile(content, { encoding: 'utf8' });
    await handle.sync();
  } finally {
    await handle.close();
  }

  try {
    await chmod(tmpPath, mode);
    // Re-check right before atomic rename to narrow any TOCTOU window on destPath
    await assertNotSymlink(destPath, 'destination artifact file');
    await rename(tmpPath, destPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  return destPath;
}
