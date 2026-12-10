import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, normalize, resolve, sep } from 'node:path';

export const DEFAULT_MAX_ARTIFACT_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB

export interface BoundedReadOptions {
  maxBytes?: number;
  allowedRoots?: string[];
  label?: string;
  requireOwnerOnly?: boolean;
}

export function parseAllowedFilesystemRootsEnv(
  raw = process.env.QULIB_MCP_ALLOWED_ROOTS || process.env.QULIB_REPORTS_ALLOWED_ROOT
): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const sepChar = process.platform === 'win32' ? ';' : ':';
  const parts = raw.includes(sepChar) ? raw.split(sepChar) : raw.split(',');
  const roots = parts.map((p) => p.trim()).filter(Boolean).map((p) => resolve(p));
  return roots.length > 0 ? [...new Set(roots)] : undefined;
}

/**
 * Validates that an absolute or relative path resolves inside `allowedRoots` (when configured),
 * is a regular non-symlink file (never a FIFO, socket, device, or directory), is within
 * `maxBytes`, and re-verifies the opened file descriptor before reading into a bounded buffer.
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
  if (options.allowedRoots && options.allowedRoots.length > 0) {
    let matchedRoot = false;
    for (const root of options.allowedRoots) {
      try {
        const rootReal = await realpath(resolve(root));
        if (canonicalFile === rootReal || canonicalFile.startsWith(rootReal + sep)) {
          matchedRoot = true;
          break;
        }
      } catch {
        // Ignore non-existent configured root candidate
      }
    }
    if (!matchedRoot) {
      throw new Error(`Security violation: ${label} is outside configured allowed filesystem roots.`);
    }
  }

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
