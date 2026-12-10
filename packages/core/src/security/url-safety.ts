import { z } from 'zod';

/**
 * Zod schema restricting browser-facing deployed-app URLs strictly to HTTP(S).
 * Blocks `file:`, `data:`, `javascript:`, `ftp:`, `blob:`, and custom schemes
 * before any Playwright navigation can occur.
 */
export const HttpUrlSchema = z
  .string()
  .max(2048, 'URL exceeds maximum length (2048 chars)')
  .url('Expected a valid HTTP(S) URL')
  .refine((val) => {
    try {
      const parsed = new URL(val);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }, 'Only http:// and https:// URLs are permitted for deployed-app operations');

/**
 * Runtime assertion enforcing HTTP(S)-only URLs at every browser entry point.
 */
export function assertHttpUrl(rawUrl: string, label = 'url'): URL {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.length > 2048) {
    throw new Error(`Invalid ${label}: expected an http:// or https:// URL under 2048 chars.`);
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid ${label}: could not parse URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Disallowed URL scheme "${parsed.protocol}" for ${label}: only http:// and https:// URLs are permitted.`
    );
  }
  return parsed;
}

/**
 * Credential-safe URL projection for all logs, progress sinks, scan-state files,
 * and MCP/CLI responses. Strips userinfo (`user:pass@`), query strings (`?token=...`),
 * and fragments (`#access_token=...`).
 */
export function sanitizeUrlForOutput(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return '[redacted-non-url]';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return '[redacted-non-url]';
  }
  if (!parsed.username && !parsed.password && !parsed.search && !parsed.hash) {
    return rawUrl;
  }
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

const ALLOWED_RETENTION_HEADERS = new Set([
  'content-type',
  'content-security-policy',
  'content-security-policy-report-only',
  'strict-transport-security',
  'x-frame-options',
  'x-content-type-options',
  'referrer-policy',
  'permissions-policy',
  'cache-control',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
]);

/**
 * Filters HTTP response headers down to an explicit non-credential security/QA
 * metadata allowlist before storing on `RouteInventory`. Never retains
 * `set-cookie`, `cookie`, `authorization`, `www-authenticate`, or custom auth headers.
 */
export function sanitizeHeadersForRetention(
  headers: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (ALLOWED_RETENTION_HEADERS.has(lower) && typeof v === 'string') {
      out[lower] = redactSecretsInText(v).slice(0, 1024);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Scrubs credential-bearing URLs, bearer/basic auth headers, API keys, and JWTs
 * from captured console messages, error text, or retained snippets.
 */
export function redactSecretsInText(input: string): string {
  if (!input) return input;
  return input
    // URLs with userinfo, query strings, or fragments
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
      try {
        const u = new URL(match);
        if (u.username || u.password || u.search || u.hash) {
          return `${u.protocol}//${u.host}${u.pathname}`;
        }
        return match;
      } catch {
        return match;
      }
    })
    // Bearer / Basic tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [REDACTED]')
    // JWTs
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    // Common provider/API secret prefixes
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_KEY]')
    // Key-value secret assignments
    .replace(
      /\b(password|passwd|secret|access_token|refresh_token|id_token|api[_-]?key|client_secret)\s*([=:])\s*([^\s&"',;]+)/gi,
      '$1$2[REDACTED]'
    );
}

/**
 * Builds the set of operator-approved origins for form-login credential entry.
 * By default, only the target application's origin is trusted; separate identity
 * provider origins must be explicitly listed in `allowedAuthOrigins`.
 */
export function resolveApprovedAuthOrigins(
  targetUrl: string | undefined,
  explicitLoginUrl: string,
  allowedAuthOrigins?: string[]
): Set<string> {
  const approved = new Set<string>();
  if (targetUrl) {
    approved.add(assertHttpUrl(targetUrl, 'targetUrl').origin);
  } else {
    approved.add(assertHttpUrl(explicitLoginUrl, 'loginUrl').origin);
  }
  if (allowedAuthOrigins) {
    for (const raw of allowedAuthOrigins) {
      approved.add(assertHttpUrl(raw, 'allowedAuthOrigin').origin);
    }
  }
  return approved;
}

/**
 * Verifies that `actualUrl` is HTTP(S) and belongs to an operator-approved auth origin
 * BEFORE any username/password field interaction or credential submission.
 */
export function assertApprovedAuthOrigin(
  actualUrl: string,
  approvedOrigins: ReadonlySet<string>,
  stage: string
): void {
  const parsed = assertHttpUrl(actualUrl, `auth page URL (${stage})`);
  if (!approvedOrigins.has(parsed.origin)) {
    throw new Error(
      `Refusing credential interaction (${stage}): browser is on unapproved origin "${parsed.origin}" ` +
        `(approved: ${[...approvedOrigins].join(', ')}). Pass allowedAuthOrigins explicitly if your login uses a separate identity domain.`
    );
  }
}
