import { chmod, lstat, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { readBoundedRegularFile } from './bounded-read.js';
import { safeWriteFileWithinRoot } from './safe-write.js';
import { assertHttpUrl } from './url-safety.js';

export interface StorageStateCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: 'Strict' | 'Lax' | 'None';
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
  allowedRootDir?: string;
  requireOwnerOnly?: boolean;
  targetUrl?: string;
  allowedOrigins?: string[];
  /**
   * When true (default in MCP and strict imports), rejects the storage-state file
   * if ANY cookie domain or localStorage origin is outside the approved target set.
   */
  strictAllEntriesApproved?: boolean;
  /**
   * When true, a cookie is only accepted when its domain is exactly an approved host. A
   * parent-domain cookie (`.example.com`) carries no proof of which sibling it was captured for,
   * so a caller-selected sibling host could otherwise receive it. Defaults to true for handle
   * loads (`allowedRootDir` set), which is how MCP callers name a session.
   */
  requireExactCookieHosts?: boolean;
}

export function defaultMcpStorageStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.QULIB_MCP_STORAGE_STATE_DIR?.trim() || env.QULIB_STORAGE_STATE_ROOT?.trim();
  if (configured) {
    return resolve(configured);
  }
  return join(homedir(), '.qulib', 'sessions');
}

const MULTI_TENANT_PUBLIC_SUFFIXES = new Set([
  'vercel.app',
  'netlify.app',
  'github.io',
  'pages.dev',
  'herokuapp.com',
  'run.app',
  'cloudfront.net',
  'azurewebsites.net',
  'onrender.com',
  'fly.dev',
  'workers.dev',
  'web.app',
  'firebaseapp.com',
  'amplifyapp.com',
  'supabase.co',
]);

function normalizeSameSite(raw: unknown): 'Strict' | 'Lax' | 'None' {
  if (raw === 'Strict' || raw === 'Lax' || raw === 'None') return raw;
  return 'Lax';
}

function normalizeCookieHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/^\.+/, '').replace(/\.+$/, '');
}

function cookieDomainMatchesHost(cookieDomain: string, host: string): boolean {
  const cleanCookie = normalizeCookieHost(cookieDomain);
  const cleanHost = host.trim().toLowerCase().replace(/\.+$/, '');
  if (!cleanCookie || !cleanHost) return false;
  if (cleanHost === cleanCookie) return true;
  // Block TLD superdomain cookies (e.g. ".com", ".app", ".internal") and shared multi-tenant PaaS suffixes
  const labels = cleanCookie.split('.').filter(Boolean);
  if (labels.length < 2) return false;
  if (MULTI_TENANT_PUBLIC_SUFFIXES.has(cleanCookie)) return false;
  return cleanHost.endsWith(`.${cleanCookie}`);
}

function buildApprovedTargetSets(
  targetUrl: string,
  allowedOrigins?: string[]
): { approvedHosts: Set<string>; approvedOrigins: Set<string> } {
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
  return { approvedHosts, approvedOrigins };
}

export function inspectAndFilterStorageState(
  parsed: { cookies?: unknown[]; origins?: Array<{ origin?: string; localStorage?: unknown[] }> },
  targetUrl: string,
  allowedOrigins?: string[],
  options: { requireExactCookieHosts?: boolean } = {}
): {
  hasTargetEntry: boolean;
  allEntriesApproved: boolean;
  unapprovedCookieDomains: string[];
  /** Parent-domain cookies refused because `requireExactCookieHosts` is set (domains only, never values). */
  unboundParentDomainCookies: string[];
  unapprovedOrigins: string[];
  filtered: RawPlaywrightStorageState;
} {
  const { approvedHosts, approvedOrigins } = buildApprovedTargetSets(targetUrl, allowedOrigins);
  const requireExact = options.requireExactCookieHosts === true;
  const unboundParentDomainCookies: string[] = [];

  const rawCookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
  const filteredCookies: StorageStateCookie[] = [];
  const unapprovedCookieDomains: string[] = [];

  for (const c of rawCookies) {
    const obj = c as {
      name?: unknown;
      value?: unknown;
      domain?: unknown;
      url?: unknown;
      path?: unknown;
      expires?: unknown;
      httpOnly?: unknown;
      secure?: unknown;
      sameSite?: unknown;
    };
    let resolvedDomain = typeof obj?.domain === 'string' ? obj.domain.trim() : '';
    let resolvedPath = typeof obj?.path === 'string' && obj.path ? obj.path : '/';
    let defaultSecure = false;
    let urlOriginApproved = true;

    if (!resolvedDomain && typeof obj?.url === 'string' && obj.url.trim()) {
      try {
        const cookieUrl = assertHttpUrl(obj.url.trim(), 'cookie.url');
        resolvedDomain = cookieUrl.hostname.toLowerCase();
        if (!(typeof obj?.path === 'string' && obj.path)) {
          resolvedPath = cookieUrl.pathname || '/';
        }
        defaultSecure = cookieUrl.protocol === 'https:';
        urlOriginApproved =
          approvedOrigins.has(cookieUrl.origin.toLowerCase()) ||
          [...approvedHosts].some((h) => cookieDomainMatchesHost(resolvedDomain, h));
      } catch {
        urlOriginApproved = false;
      }
    }

    const matchedHosts: string[] = [];
    if (resolvedDomain && urlOriginApproved) {
      for (const h of approvedHosts) {
        if (cookieDomainMatchesHost(resolvedDomain, h)) {
          matchedHosts.push(normalizeCookieHost(h));
        }
      }
    }
    const cookieHost = normalizeCookieHost(resolvedDomain);
    const exactHosts = matchedHosts.filter((h) => h === cookieHost);
    // Scope every kept cookie to the exact approved host(s) it matched, host-only (no leading dot),
    // so the browser never sends a parent-domain session cookie to a sibling host.
    const emitHosts = requireExact ? exactHosts : [...new Set(matchedHosts)];
    if (requireExact && matchedHosts.length > 0 && exactHosts.length === 0) {
      unboundParentDomainCookies.push(resolvedDomain);
    }

    if (emitHosts.length > 0 && typeof obj?.name === 'string' && typeof obj?.value === 'string') {
      for (const host of emitHosts) {
        // Pick ONLY explicit StorageStateCookie fields so unvalidated properties (url, partitionKey, etc.)
        // never pass through or conflict with domain+path in Playwright's addCookies.
        filteredCookies.push({
          name: obj.name,
          value: obj.value,
          domain: host,
          path: resolvedPath,
          expires: typeof obj.expires === 'number' && Number.isFinite(obj.expires) ? obj.expires : -1,
          httpOnly: typeof obj.httpOnly === 'boolean' ? obj.httpOnly : false,
          secure: typeof obj.secure === 'boolean' ? obj.secure : defaultSecure,
          sameSite: normalizeSameSite(obj.sameSite),
        });
      }
    } else {
      unapprovedCookieDomains.push(
        resolvedDomain || (typeof obj?.url === 'string' ? obj.url : '<missing-domain>')
      );
    }
  }

  const rawOrigins = Array.isArray(parsed.origins) ? parsed.origins : [];
  const filteredOrigins: StorageStateOriginEntry[] = [];
  const unapprovedOrigins: string[] = [];

  for (const entry of rawOrigins) {
    const orig = typeof entry?.origin === 'string' ? entry.origin.toLowerCase() : '';
    const ls = Array.isArray(entry?.localStorage)
      ? entry.localStorage.filter(
          (item): item is { name: string; value: string } =>
            typeof (item as { name?: unknown })?.name === 'string' &&
            typeof (item as { value?: unknown })?.value === 'string'
        )
      : [];
    if (approvedOrigins.has(orig)) {
      filteredOrigins.push({ origin: entry!.origin!, localStorage: ls });
    } else if (ls.length > 0 || !orig) {
      // Ignore harmless empty third-party origin placeholders (`localStorage: []`) emitted by Chromium
      unapprovedOrigins.push(entry?.origin || '<missing-origin>');
    }
  }

  const allEntriesApproved =
    unapprovedCookieDomains.length === 0 && unapprovedOrigins.length === 0;

  return {
    hasTargetEntry:
      filteredCookies.length > 0 ||
      filteredOrigins.reduce((n, o) => n + o.localStorage.length, 0) > 0,
    allEntriesApproved,
    unapprovedCookieDomains,
    unboundParentDomainCookies,
    unapprovedOrigins,
    filtered: {
      cookies: filteredCookies,
      origins: filteredOrigins,
    },
  };
}

export function storageStateMatchesApprovedTargets(
  parsed: { cookies?: unknown[]; origins?: Array<{ origin?: string; localStorage?: unknown[] }> },
  targetUrl: string,
  allowedOrigins?: string[],
  strictAllEntriesApproved = true
): boolean {
  const res = inspectAndFilterStorageState(parsed, targetUrl, allowedOrigins);
  if (!res.hasTargetEntry) return false;
  if (strictAllEntriesApproved && !res.allEntriesApproved) return false;
  return true;
}

export async function resolveAuthorizedStorageStatePath(
  rawPathOrHandle: string,
  options: ValidateStorageStateFileOptions = {}
): Promise<string> {
  const { resolvedPath } = await loadAuthorizedStorageState(rawPathOrHandle, {
    ...options,
    allowParseDeferredWhenTargetUnset: true,
  });
  return resolvedPath;
}

/**
 * Resolves, confines, verifies ownership/0600 permissions, rejects mixed-origin bundles
 * (when `strictAllEntriesApproved !== false`), and returns an in-memory origin-filtered
 * Playwright `storageState` object so Playwright NEVER loads unapproved entries from disk.
 */
export async function loadAuthorizedStorageState(
  rawPathOrHandle: string,
  options: ValidateStorageStateFileOptions & { allowParseDeferredWhenTargetUnset?: boolean } = {}
): Promise<{ resolvedPath: string; state: RawPlaywrightStorageState | undefined }> {
  const trimmed = rawPathOrHandle.trim();
  if (!trimmed) {
    throw new Error('Storage-state path or handle must be non-empty.');
  }

  let candidateAbs: string;
  if (options.allowedRootDir) {
    const rootAbs = resolve(options.allowedRootDir);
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

  if (!options.targetUrl && options.allowParseDeferredWhenTargetUnset) {
    return { resolvedPath: candidateAbs, state: undefined };
  }

  const raw = await readBoundedRegularFile(candidateAbs, {
    maxBytes: 2 * 1024 * 1024,
    label: 'storage-state file',
  });
  let parsed: { cookies?: unknown[]; origins?: Array<{ origin?: string; localStorage?: unknown[] }> };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    throw new Error('Storage-state file is not valid JSON.');
  }

  if (!options.targetUrl) {
    return {
      resolvedPath: candidateAbs,
      state: {
        cookies: (Array.isArray(parsed.cookies) ? parsed.cookies : []) as RawPlaywrightStorageState['cookies'],
        origins: (Array.isArray(parsed.origins) ? parsed.origins : []) as StorageStateOriginEntry[],
      },
    };
  }

  const requireExactCookieHosts = options.requireExactCookieHosts ?? Boolean(options.allowedRootDir);
  const inspected = inspectAndFilterStorageState(parsed, options.targetUrl, options.allowedOrigins, {
    requireExactCookieHosts,
  });
  const strictAll = options.strictAllEntriesApproved !== false;
  const unboundHint =
    inspected.unboundParentDomainCookies.length > 0
      ? ` A parent-domain cookie (${inspected.unboundParentDomainCookies.slice(0, 3).join(', ')}) is not bound to this exact origin; re-capture the session with \`qulib auth init\` against the exact target origin.`
      : '';
  if (strictAll && inspected.unboundParentDomainCookies.length > 0) {
    throw new Error(`Security violation: storage-state rejected for this target.${unboundHint}`);
  }
  if (!inspected.hasTargetEntry) {
    throw new Error(
      `Security violation: storage-state file contains no cookies or localStorage matching the target origin.${unboundHint}`
    );
  }
  if (strictAll && !inspected.allEntriesApproved) {
    const details = [
      ...(inspected.unapprovedCookieDomains.length > 0
        ? [`cookie domains: ${inspected.unapprovedCookieDomains.slice(0, 3).join(', ')}`]
        : []),
      ...(inspected.unapprovedOrigins.length > 0
        ? [`origins: ${inspected.unapprovedOrigins.slice(0, 3).join(', ')}`]
        : []),
    ].join('; ');
    throw new Error(
      `Security violation: mixed-origin storage-state rejected — file contains unapproved entries (${details}).`
    );
  }

  return { resolvedPath: candidateAbs, state: inspected.filtered };
}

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
  const inspected = inspectAndFilterStorageState(rawState, options.targetUrl, options.allowedOrigins);
  const rawCookies = Array.isArray(rawState.cookies) ? rawState.cookies : [];
  const rawOrigins = Array.isArray(rawState.origins) ? rawState.origins : [];

  const outAbs = resolve(options.outPath);
  const parentDir = dirname(outAbs);
  const fileName = basename(outAbs);

  const savedPath = await safeWriteFileWithinRoot(
    parentDir,
    fileName,
    JSON.stringify(inspected.filtered, null, 2),
    {
      mode: 0o600,
      dirMode: 0o700,
    }
  );

  await chmod(savedPath, 0o600);
  if (process.platform !== 'win32') {
    const st = await stat(savedPath);
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Security violation: failed to enforce owner-only 0600 permissions on ${savedPath}`);
    }
  }

  return {
    savedPath,
    keptOrigins: inspected.filtered.origins.map((o) => o.origin),
    keptCookies: inspected.filtered.cookies.length,
    droppedOrigins: rawOrigins.length - inspected.filtered.origins.length,
    droppedCookies: rawCookies.length - inspected.filtered.cookies.length,
  };
}
