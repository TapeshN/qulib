import { chmod, lstat, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { safeWriteFileWithinRoot } from './safe-write.js';
import { assertHttpUrl } from './url-safety.js';

export interface StorageStateCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  [key: string]: unknown;
}

export interface StorageStateOriginEntry {
  origin: string;
  localStorage: Array<{ name: string; value: string }>;
}

export interface RawPlaywrightStorageState {
  cookies: StorageStateCookie[];
  origins: StorageStateOriginEntry[];
}

export interface ValidateStorageStateFileOptions {
  /**
   * When set (always enforced in MCP), the storage-state file's canonical realpath
   * MUST reside inside this directory. Bare session handles (e.g. `staging-admin`)
   * resolve to `<allowedRootDir>/<handle>.json`.
   */
  allowedRootDir?: string;
  /** Reject group/world-accessible permissions on POSIX (`(mode & 0o077) !== 0`). */
  requireOwnerOnly?: boolean;
  /** Target URL whose host/origin must match at least one cookie or origin in the state file. */
  targetUrl?: string;
  /** Additional approved origins (e.g. separate auth subdomains). */
  allowedOrigins?: string[];
}

export function defaultMcpStorageStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.QULIB_MCP_STORAGE_STATE_DIR?.trim() || env.QULIB_STORAGE_STATE_ROOT?.trim();
  if (configured) {
    return resolve(configured);
  }
  return join(homedir(), '.qulib', 'sessions');
}

function cookieDomainMatchesHost(cookieDomain: string, host: string): boolean {
  const cleanCookie = cookieDomain.trim().toLowerCase().replace(/^\.+/, '');
  const cleanHost = host.trim().toLowerCase();
  if (!cleanCookie || !cleanHost) return false;
  return cleanHost === cleanCookie || cleanHost.endsWith(`.${cleanCookie}`);
}

export function storageStateMatchesApprovedTargets(
  parsed: { cookies?: unknown[]; origins?: Array<{ origin?: string; localStorage?: unknown[] }> },
  targetUrl: string,
  allowedOrigins?: string[]
): boolean {
  const approvedHosts = new Set<string>();
  const approvedOrigins = new Set<string>();

  const targetParsed = assertHttpUrl(targetUrl, 'targetUrl');
  approvedOrigins.add(targetParsed.origin.toLowerCase());
  approvedHosts.add(targetParsed.hostname.toLowerCase());

  if (allowedOrigins) {
    for (const raw of allowedOrigins) {
      const u = assertHttpUrl(raw, 'allowedOrigin');
      approvedOrigins.add(u.origin.toLowerCase());
      approvedHosts.add(u.hostname.toLowerCase());
    }
  }

  const cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
  for (const c of cookies) {
    const dom = typeof (c as { domain?: unknown })?.domain === 'string' ? (c as { domain: string }).domain : '';
    for (const h of approvedHosts) {
      if (cookieDomainMatchesHost(dom, h)) return true;
    }
  }

  const origins = Array.isArray(parsed.origins) ? parsed.origins : [];
  for (const entry of origins) {
    const orig = typeof entry?.origin === 'string' ? entry.origin.toLowerCase() : '';
    if (approvedOrigins.has(orig)) return true;
  }

  return false;
}

/**
 * Resolves, confines, permission-checks, and target-binds a Playwright storage-state
 * file BEFORE Playwright ever loads its cookies or localStorage.
 */
export async function resolveAuthorizedStorageStatePath(
  rawPathOrHandle: string,
  options: ValidateStorageStateFileOptions = {}
): Promise<string> {
  const trimmed = rawPathOrHandle.trim();
  if (!trimmed) {
    throw new Error('Storage-state path or handle must be non-empty.');
  }

  let candidateAbs: string;
  if (options.allowedRootDir) {
    const rootAbs = resolve(options.allowedRootDir);
    // Support opaque session handles (`staging-user`) without raw filesystem paths
    if (!trimmed.includes('/') && !trimmed.includes('\\') && /^[A-Za-z0-9._-]+$/.test(trimmed) && !trimmed.startsWith('.')) {
      const fileName = trimmed.endsWith('.json') ? trimmed : `${trimmed}.json`;
      candidateAbs = join(rootAbs, fileName);
    } else {
      candidateAbs = resolve(rootAbs, trimmed);
    }

    let rootLstat;
    try {
      rootLstat = await lstat(rootAbs);
    } catch {
      throw new Error(
        `Authorized storage-state directory does not exist (${rootAbs}). Save sessions there or configure QULIB_MCP_STORAGE_STATE_DIR.`
      );
    }
    if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
      throw new Error('Authorized storage-state root must be a real directory (not a symlink).');
    }
    const canonicalRoot = await realpath(rootAbs);

    let fileLstat;
    try {
      fileLstat = await lstat(candidateAbs);
    } catch {
      throw new Error('Storage-state file does not exist inside authorized session root.');
    }
    if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
      throw new Error('Storage-state target must be a regular file (symlinks are rejected).');
    }

    const canonicalFile = await realpath(candidateAbs);
    if (!canonicalFile.startsWith(canonicalRoot + sep)) {
      throw new Error('Security violation: storage-state path escapes authorized session directory.');
    }
    candidateAbs = canonicalFile;
  } else {
    candidateAbs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(process.cwd(), trimmed);
    let fileLstat;
    try {
      fileLstat = await lstat(candidateAbs);
    } catch {
      throw new Error('Storage-state file does not exist.');
    }
    if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) {
      throw new Error('Storage-state target must be a regular file (symlinks are rejected).');
    }
    candidateAbs = await realpath(candidateAbs);
  }

  const st = await stat(candidateAbs);
  if (process.platform !== 'win32') {
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error('Security violation: storage-state file is not owned by the current user.');
    }
    if (options.requireOwnerOnly && (st.mode & 0o077) !== 0) {
      throw new Error(
        'Security violation: storage-state file has group/world permissions; chmod 0600 is required.'
      );
    }
  }

  if (options.targetUrl) {
    const raw = await readFile(candidateAbs, 'utf8');
    let parsed: { cookies?: unknown[]; origins?: Array<{ origin?: string; localStorage?: unknown[] }> };
    try {
      parsed = JSON.parse(raw) as typeof parsed;
    } catch {
      throw new Error('Storage-state file is not valid JSON.');
    }
    if (!storageStateMatchesApprovedTargets(parsed, options.targetUrl, options.allowedOrigins)) {
      throw new Error(
        'Security violation: storage-state file contains no cookies or localStorage matching the target origin.'
      );
    }
  }

  return candidateAbs;
}

/**
 * Filters an in-memory Playwright `context.storageState()` snapshot down to ONLY
 * approved target origins/domains (stripping upstream IdP and unrelated third-party
 * cookies/localStorage) and writes it atomically with `0o600` owner-only permissions.
 */
export async function filterAndSaveStorageState(
  rawState: RawPlaywrightStorageState,
  options: {
    outPath: string;
    targetUrl: string;
    allowedOrigins?: string[];
  }
): Promise<{
  savedPath: string;
  keptOrigins: string[];
  keptCookies: number;
  droppedOrigins: number;
  droppedCookies: number;
}> {
  const approvedOrigins = new Set<string>();
  const approvedHosts = new Set<string>();

  const targetParsed = assertHttpUrl(options.targetUrl, 'baseUrl');
  approvedOrigins.add(targetParsed.origin.toLowerCase());
  approvedHosts.add(targetParsed.hostname.toLowerCase());

  if (options.allowedOrigins) {
    for (const raw of options.allowedOrigins) {
      const u = assertHttpUrl(raw, 'allowedOrigin');
      approvedOrigins.add(u.origin.toLowerCase());
      approvedHosts.add(u.hostname.toLowerCase());
    }
  }

  const rawCookies = Array.isArray(rawState.cookies) ? rawState.cookies : [];
  const filteredCookies = rawCookies.filter((cookie) => {
    const dom = typeof cookie?.domain === 'string' ? cookie.domain : '';
    for (const host of approvedHosts) {
      if (cookieDomainMatchesHost(dom, host)) return true;
    }
    return false;
  });

  const rawOrigins = Array.isArray(rawState.origins) ? rawState.origins : [];
  const filteredOrigins = rawOrigins.filter((entry) => {
    const orig = typeof entry?.origin === 'string' ? entry.origin.toLowerCase() : '';
    return approvedOrigins.has(orig);
  });

  const outAbs = resolve(options.outPath);
  const parentDir = dirname(outAbs);
  const fileName = basename(outAbs);

  const payload: RawPlaywrightStorageState = {
    cookies: filteredCookies,
    origins: filteredOrigins,
  };

  const savedPath = await safeWriteFileWithinRoot(parentDir, fileName, JSON.stringify(payload, null, 2), {
    mode: 0o600,
    dirMode: 0o700,
  });

  await chmod(savedPath, 0o600);
  if (process.platform !== 'win32') {
    const st = await stat(savedPath);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Security violation: failed to enforce owner-only 0600 permissions on ${savedPath}`);
    }
  }

  return {
    savedPath,
    keptOrigins: filteredOrigins.map((o) => o.origin),
    keptCookies: filteredCookies.length,
    droppedOrigins: rawOrigins.length - filteredOrigins.length,
    droppedCookies: rawCookies.length - filteredCookies.length,
  };
}
