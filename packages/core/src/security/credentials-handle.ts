import { lstat, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { readBoundedRegularFile } from './bounded-read.js';
import { registerTaintedSecret } from './secret-taint.js';
import { assertHttpUrl } from './url-safety.js';

const MAX_CREDENTIALS_HANDLE_BYTES = 64 * 1024;
const VALID_HANDLE_RE = /^[A-Za-z0-9._-]+$/;

export const MCP_CREDENTIALS_DIR_ENV = 'QULIB_MCP_CREDENTIALS_DIR';

/**
 * Default local host directory for opaque MCP credential handles (`~/.qulib/credentials`,
 * or `QULIB_MCP_CREDENTIALS_DIR` when explicitly configured by the host operator).
 */
export function defaultMcpCredentialsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env[MCP_CREDENTIALS_DIR_ENV]?.trim();
  if (configured) {
    return resolve(configured);
  }
  return join(homedir(), '.qulib', 'credentials');
}

export interface ResolvedCredentialHandle {
  username: string;
  password: string;
  /** Immutable host-bound relying-party origins authorized to receive this credential handle. */
  allowedOrigins: string[];
}

/**
 * Resolves an opaque `credentialsHandle` strictly inside the local host credential
 * directory (`~/.qulib/credentials/<handle>.json` or `QULIB_MCP_CREDENTIALS_DIR`)
 * so primary passwords NEVER enter LLM-facing MCP tool schemas, model context,
 * or tool call traces.
 *
 * Security invariants:
 * - Rejects traversal segments, path separators, NUL bytes, and non-handle characters.
 * - Rejects symlinked directories/files (`O_NOFOLLOW` + canonical `realpath` containment).
 * - Enforces owner-only file permissions (`chmod 600` on POSIX) and bounded regular-file read.
 * - Requires immutable origin binding (`allowedOrigins` or `origin`) inside the handle file
 *   and verifies every caller-requested target/login/auth origin against that bound set BEFORE
 *   returning credentials (prevents request-selected origin confusion).
 * - Registers the loaded password into the active async secret-taint store immediately.
 */
export async function resolveMcpCredentialsHandle(
  handle: string,
  options?: {
    credentialsDir?: string;
    usernameOverride?: string;
    /** Target, login, and auth origins that will receive or mediate this handle; every one must be bound in the handle file. */
    expectedOrigins?: string[];
  }
): Promise<ResolvedCredentialHandle> {
  const trimmed = handle.trim();
  if (
    !trimmed ||
    trimmed.length > 128 ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('\0') ||
    !VALID_HANDLE_RE.test(trimmed)
  ) {
    throw new Error(
      'Invalid credentialsHandle: expected an opaque handle name containing only [A-Za-z0-9._-] with no path separators.'
    );
  }

  const rootDir = resolve(options?.credentialsDir ?? defaultMcpCredentialsRoot());
  let rootLstat;
  try {
    rootLstat = await lstat(rootDir);
  } catch {
    throw new Error(
      'Credential handle directory does not exist on the MCP host. Create an owner-only credentials directory and chmod 600 handle file first.'
    );
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error('Credential handle directory must be a non-symlink directory.');
  }

  const canonicalRoot = await realpath(rootDir);
  const filename = trimmed.endsWith('.json') ? trimmed : `${trimmed}.json`;
  const candidate = resolve(canonicalRoot, filename);
  if (!candidate.startsWith(canonicalRoot + sep)) {
    throw new Error('Credential handle resolved outside the authorized credentials directory.');
  }

  const raw = await readBoundedRegularFile(candidate, {
    maxBytes: MAX_CREDENTIALS_HANDLE_BYTES,
    allowedRoots: [canonicalRoot],
    requireOwnerOnly: true,
    label: 'credentials handle file',
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Credential handle file is not valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Credential handle file must contain a JSON object with username and password fields.');
  }

  const record = parsed as Record<string, unknown>;
  const username =
    (typeof options?.usernameOverride === 'string' && options.usernameOverride.trim()
      ? options.usernameOverride.trim()
      : undefined) ??
    (typeof record.username === 'string' && record.username.trim()
      ? record.username.trim()
      : typeof record.email === 'string' && record.email.trim()
        ? record.email.trim()
        : undefined);
  const password = typeof record.password === 'string' && record.password.length > 0 ? record.password : undefined;

  if (!username) {
    throw new Error('Credential handle file is missing a non-empty "username" (or "email") field.');
  }
  if (!password) {
    throw new Error('Credential handle file is missing a non-empty "password" field.');
  }

  // Immutable relying-party origin binding stored inside the 0600 host handle file
  const rawBoundOrigins: string[] = [];
  if (Array.isArray(record.allowedOrigins)) {
    for (const entry of record.allowedOrigins) {
      if (typeof entry === 'string' && entry.trim()) {
        rawBoundOrigins.push(entry.trim());
      }
    }
  } else if (typeof record.origin === 'string' && record.origin.trim()) {
    rawBoundOrigins.push(record.origin.trim());
  }

  if (rawBoundOrigins.length === 0) {
    throw new Error(
      'Credential handle file is missing an immutable "allowedOrigins" (or "origin") binding. ' +
        'Bind every credential handle to its exact approved relying-party origin(s) so untrusted callers cannot direct credentials to arbitrary sites.'
    );
  }

  const boundOriginSet = new Set<string>();
  for (const rawOrigin of rawBoundOrigins) {
    const parsedOrigin = assertHttpUrl(rawOrigin, 'credential handle allowedOrigins entry');
    if (parsedOrigin.username || parsedOrigin.password) {
      throw new Error('Credential handle allowedOrigins must not contain embedded URL credentials.');
    }
    boundOriginSet.add(parsedOrigin.origin);
  }

  if (options?.expectedOrigins && options.expectedOrigins.length > 0) {
    for (const rawExpected of options.expectedOrigins) {
      const expectedOrigin = assertHttpUrl(rawExpected, 'expected credential origin').origin;
      if (!boundOriginSet.has(expectedOrigin)) {
        throw new Error(
          `Credential handle origin mismatch: origin "${expectedOrigin}" is not in the handle's immutable allowedOrigins binding.`
        );
      }
    }
  }

  registerTaintedSecret(password, { priority: 'high' });
  return { username, password, allowedOrigins: [...boundOriginSet] };
}
