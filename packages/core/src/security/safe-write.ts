import { randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize, parse, relative, resolve, sep } from 'node:path';

export interface SafeWriteOptions {
  /** File permission mode (default 0o600). */
  mode?: number;
  /** Directory permission mode when creating missing directories (default 0o755). */
  dirMode?: number;
  /** Optional trusted base root that the canonical output root must remain beneath. */
  trustedBaseDir?: string;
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
 * Validates every existing ancestor component (beyond top-level OS mount symlinks
 * like macOS `/var` -> `/private/var` or `/tmp` -> `/private/tmp`) and creates any
 * missing components of `absRoot` one directory at a time WITHOUT `mkdir({ recursive: true })`,
 * preventing an existing symlinked ancestor from redirecting root creation.
 */
async function ensureTrustedCanonicalRoot(
  absRoot: string,
  dirMode: number,
  trustedBaseDir?: string
): Promise<string> {
  // If absRoot is at or beneath an existing trusted base (or process.cwd()), anchor at its
  // canonical realpath so OS-level symlinks (/home -> /var/home) or symlinked parent workspaces
  // above cwd work seamlessly while EVERY component inside the workspace is still strictly lstat-checked.
  const candidateAnchor = trustedBaseDir ? resolve(trustedBaseDir) : resolve(process.cwd());
  let current: string;
  let segments: string[];
  let anchoredToWorkspace = false;

  if (absRoot === candidateAnchor || absRoot.startsWith(candidateAnchor + sep)) {
    try {
      current = await realpath(candidateAnchor);
      const rel = relative(candidateAnchor, absRoot);
      segments = rel ? rel.split(/[\\/]+/).filter(Boolean) : [];
      anchoredToWorkspace = true;
    } catch {
      const parsed = parse(absRoot);
      current = parsed.root;
      segments = absRoot.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
    }
  } else {
    const parsed = parse(absRoot);
    current = parsed.root;
    segments = absRoot.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    current = join(current, seg);
    const isTopLevelOsAlias =
      !anchoredToWorkspace &&
      process.platform !== 'win32' &&
      i === 0 &&
      (seg === 'var' || seg === 'tmp' || seg === 'etc' || seg === 'home');

    let st;
    try {
      st = await lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        await mkdir(current, { mode: dirMode });
        await assertNotSymlink(current, 'newly created output root directory');
        continue;
      }
      throw err;
    }

    if (st.isSymbolicLink() && !isTopLevelOsAlias) {
      throw new Error(
        `Security violation: refusing to traverse symlinked ancestor directory "${current}" while establishing output root "${absRoot}"`
      );
    }
    if (!st.isDirectory() && !isTopLevelOsAlias) {
      throw new Error(`Security violation: ancestor "${current}" is not a directory.`);
    }
  }

  const canonicalRoot = await realpath(absRoot);
  if (trustedBaseDir) {
    const canonicalBase = await realpath(resolve(trustedBaseDir));
    if (canonicalRoot !== canonicalBase && !canonicalRoot.startsWith(canonicalBase + sep)) {
      throw new Error(
        `Security violation: output root "${canonicalRoot}" escapes trusted base "${canonicalBase}"`
      );
    }
  }
  return canonicalRoot;
}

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
  const canonicalRoot = await ensureTrustedCanonicalRoot(absRoot, dirMode, options.trustedBaseDir);
  const relDir = dirname(normRel);
  const canonicalParent = await ensureContainedDirectory(canonicalRoot, relDir, dirMode);

  const fileName = relSegments[relSegments.length - 1]!;
  const destPath = join(canonicalParent, fileName);
  const relCheck = relative(canonicalRoot, destPath);
  if (!relCheck || relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw new Error(`Security violation: destination "${destPath}" escapes canonical root "${canonicalRoot}"`);
  }

  await assertNotSymlink(destPath, 'destination artifact file');

  // Capture parent directory identity (dev/ino) before temp creation and re-verify
  // before commit so an ancestor-directory swap is detected before rename.
  const preParentStat = await lstat(canonicalParent);
  if (preParentStat.isSymbolicLink() || !preParentStat.isDirectory()) {
    throw new Error(`Security violation: output parent "${canonicalParent}" is not a regular directory.`);
  }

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
    const postParentStat = await lstat(canonicalParent);
    const postParentReal = await realpath(canonicalParent);
    if (
      postParentStat.isSymbolicLink() ||
      !postParentStat.isDirectory() ||
      postParentStat.dev !== preParentStat.dev ||
      postParentStat.ino !== preParentStat.ino ||
      (postParentReal !== canonicalRoot && !postParentReal.startsWith(canonicalRoot + sep))
    ) {
      throw new Error(
        `Security violation: output parent directory identity changed during write ("${canonicalParent}"); aborting rename.`
      );
    }
    await assertNotSymlink(destPath, 'destination artifact file');
    await rename(tmpPath, destPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }

  return destPath;
}
