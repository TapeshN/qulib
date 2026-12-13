import { z } from 'zod';
import {
  containsKnownSecretValue,
  getActiveTaintedSecrets,
  registerTaintedSecret,
  scrubKnownSecretValues,
} from './secret-taint.js';
import { isPromptLeakageHeaderName } from '../tools/scoring/prompt-leakage.js';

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
 * Strict HTTP(S) URL schema that additionally rejects embedded userinfo (`user:pass@`),
 * credential/session query or fragment parameters, and credential-bearing URL path tokens
 * (e.g. `/reset/<token>`, `/magic/<token>`). Use at every LLM-facing MCP and CLI entry point.
 */
export const CredentialFreeHttpUrlSchema = HttpUrlSchema.superRefine((val, ctx) => {
  try {
    assertCredentialFreeCliUrl(val, 'url');
  } catch (err) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: err instanceof Error ? err.message : 'Credential-bearing URL is not permitted',
    });
  }
});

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

const CREDENTIAL_PATH_PARENT_RE =
  /^(?:reset|reset-password|password-reset|forgot-password|magic|magic-link|verify|verify-email|confirm|confirm-email|invite|invitation|token|auth-token|session|recover|recovery|activate|activation|unlock|secret|signed|unsubscribe|oauth-callback|sso-callback|redeem|onetime|one-time|otp|passkey|impersonate|autologin|auto-login)$/i;

const CREDENTIAL_PATH_COMPOUND_CHILD_RE = /^(?:password|email|account|link|token|login|signin|sign-in)$/i;

const STATIC_AUTH_SUBROUTE_WORDS = new Set([
  'new',
  'sent',
  'success',
  'complete',
  'completed',
  'done',
  'error',
  'expired',
  'invalid',
  'request',
  'start',
  'form',
  'callback',
  'help',
  'status',
  'pending',
  'resend',
  'password',
  'email',
  'account',
  'settings',
  'setup',
  'register',
  'enroll',
  'accept',
  'decline',
  'revoke',
  'list',
  'manage',
  'details',
  'summary',
  'overview',
  'history',
  'active',
  'edit',
  'delete',
  'cancel',
  'profile',
  'preferences',
  'security',
  'devices',
]);

const STANDALONE_SECRET_SEGMENT_RE =
  /^(?:eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|whsec_[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|dop_v1_[a-f0-9]{32,}|sq0(?:atp|csp)-[A-Za-z0-9_-]{20,}|[0-9a-f]{24,})$/i;

function looksLikeHighEntropyPathToken(segment: string): boolean {
  if (STANDALONE_SECRET_SEGMENT_RE.test(segment)) return true;
  if (segment.length < 20) return false;
  // Tokens in URL pathnames are URL-safe opaque strings, never whitespace/code/markup
  if (/[\s(){}\[\]<>'"`;]/.test(segment)) return false;
  // Standard UUIDs are structural resource IDs unless following a credential parent segment.
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) {
    return false;
  }
  // Normal multi-word human route slugs (kebab-case, Title-Case, snake_case — e.g.
  // "Software_quality_assurance", "Getting-Started-With-Qulib", "this-route-definitely-does-not-exist-qulib-404-probe")
  // are readable documentation/route slugs, not opaque tokens.
  if (
    /^[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+){2,}$/.test(segment) &&
    segment.split(/[_-]/).filter((p) => /^[A-Z]?[a-z]{3,}$/.test(p)).length >= 2
  ) {
    return false;
  }

  let classes = 0;
  if (/[a-z]/.test(segment)) classes += 1;
  if (/[A-Z]/.test(segment)) classes += 1;
  if (/[0-9]/.test(segment)) classes += 1;
  if (/[_-]/.test(segment)) classes += 1;

  // Base64url / opaque token strings with mixed character classes and no file extension
  if (classes >= 3 && !/\.[a-z]{2,5}$/i.test(segment)) {
    return true;
  }
  // Long mixed alnum without hyphens (e.g. 24+ char random base62 token)
  if (segment.length >= 24 && /^[A-Za-z0-9]+$/.test(segment) && /[a-zA-Z]/.test(segment) && /[0-9]/.test(segment)) {
    return true;
  }
  return false;
}

/**
 * Percent-decodes a path segment for classification only (repeated, so `%2572eset` reads as
 * `reset`, the way a server that decodes twice would). Returns null for malformed encoding.
 */
function decodeSegmentForClassification(segment: string): string | null {
  let current = segment;
  for (let round = 0; round < 3 && current.includes('%'); round += 1) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return null;
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Templates credential-bearing URL path segments (e.g. `/reset/<secret>`,
 * `/magic/<token>`, `/verify/<opaque>`, `;jsessionid=<val>`, or high-entropy
 * token segments) into `:redacted-token` before logging, gaps, scenarios,
 * generated code, or LLM prompts. Ordinary route paths remain readable.
 */
export function sanitizeUrlPathname(pathname: string, taintedOut?: Set<string>): string {
  if (!pathname) return '/';
  const leadingSlash = pathname.startsWith('/');
  const rawSegments = pathname.split('/');
  const outSegments: string[] = [];

  for (let i = 0; i < rawSegments.length; i += 1) {
    let seg = rawSegments[i]!;
    if (!seg) {
      outSegments.push(seg);
      continue;
    }

    // Scrub matrix parameters such as `;jsessionid=...` or `;sid=...`
    if (seg.includes(';')) {
      const [base, ...matrixParts] = seg.split(';');
      const scrubbedMatrix = matrixParts.map((part) => {
        const eq = part.indexOf('=');
        if (eq > 0) {
          const k = part.slice(0, eq).trim();
          const v = part.slice(eq + 1).trim();
          if (v && /^(?:jsessionid|sid|session|session_id|token|auth|secret|key)$/i.test(k)) {
            registerTaintedSecret(v, { priority: 'low' });
            taintedOut?.add(v);
            return `${k}=:redacted-token`;
          }
        }
        return part;
      });
      seg = [base, ...scrubbedMatrix].join(';');
    }

    // Classify on the decoded form: a server decodes `/%72eset/<token>` to `/reset/<token>`.
    const classifyAs = (raw: string): string => (decodeSegmentForClassification(raw) ?? raw).toLowerCase();
    const prev = i > 0 ? classifyAs(rawSegments[i - 1]!) : '';
    const prevPrev = i > 1 ? classifyAs(rawSegments[i - 2]!) : '';
    const isAfterCredentialParent =
      CREDENTIAL_PATH_PARENT_RE.test(prev) ||
      (CREDENTIAL_PATH_PARENT_RE.test(prevPrev) && CREDENTIAL_PATH_COMPOUND_CHILD_RE.test(prev));

    const decodedSeg = decodeSegmentForClassification(seg);
    const lowerSeg = (decodedSeg ?? seg).toLowerCase();
    const isHighEntropy =
      looksLikeHighEntropyPathToken(seg) || (decodedSeg !== null && looksLikeHighEntropyPathToken(decodedSeg));
    const isCredentialSegment =
      isHighEntropy || (isAfterCredentialParent && !STATIC_AUTH_SUBROUTE_WORDS.has(lowerSeg));

    if (isCredentialSegment) {
      // Register into low-priority bucket (never saturates primary credentials/cookies)
      // and avoid tainting short plain English subroute words.
      if (isHighEntropy || !/^[a-z]{2,12}$/i.test(seg)) {
        registerTaintedSecret(seg, { priority: 'low' });
      }
      if (taintedOut) taintedOut.add(seg);
      outSegments.push(':redacted-token');
    } else if (containsKnownSecretValue(seg)) {
      // The segment carries a secret this scan already holds (the login password, a session
      // value). An application can echo one into a link or request path, where nothing about
      // it looks like a token, so shape heuristics alone would let it through to the output.
      if (taintedOut) taintedOut.add(seg);
      outSegments.push(':redacted-token');
    } else {
      outSegments.push(seg);
    }
  }

  const joined = outSegments.join('/');
  return leadingSlash || joined.startsWith('/') ? joined : `/${joined}`;
}

/**
 * Credential-safe URL projection for all logs, progress sinks, scan-state files,
 * and MCP/CLI responses. Strips userinfo (`user:pass@`), query strings (`?token=...`),
 * fragments (`#access_token=...`), and templates credential-bearing path tokens.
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
  const safePath = sanitizeUrlPathname(parsed.pathname);
  if (
    safePath === parsed.pathname &&
    !parsed.username &&
    !parsed.password &&
    !parsed.search &&
    !parsed.hash
  ) {
    return rawUrl;
  }
  return `${parsed.protocol}//${parsed.host}${safePath}`;
}

const CLI_SECRET_URL_PARAM_RE =
  /^(?:token|access[_-]?token|id[_-]?token|refresh[_-]?token|api[_-]?key|apikey|key|secret|password|passwd|pwd|sig|signature|auth|auth[_-]?token|code|magic[_-]?token|reset[_-]?token|invite[_-]?token|jwt|session|session[_-]?id|session[_-]?token|sid|bearer|cookie|xsrf[_-]?token|csrf[_-]?token|client[_-]?secret)$/i;

const CLI_SECRET_VALUE_RE =
  /^(?:Bearer\s+\S+|Basic\s+[A-Za-z0-9+/=]{8,}|sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|whsec_[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|dop_v1_[a-f0-9]{32,}|sq0(?:atp|csp)-[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})$/i;

/**
 * Enforces that a CLI URL option supplied through `process.argv` does NOT embed
 * primary credentials, session tokens, or secret query/fragment/path material
 * (which would leak to shell history and host process listings).
 */
export function assertCredentialFreeCliUrl(rawUrl: string, flagName = '--url'): URL {
  const parsed = assertHttpUrl(rawUrl, flagName);

  if (parsed.username || parsed.password) {
    throw new Error(
      `Security policy: ${flagName} must not include embedded URL credentials (user:pass@) in process arguments. ` +
        'Use --auth-storage-state or --auth-credentials-file <owner-only-0600-json> instead.'
    );
  }

  for (const [k, v] of parsed.searchParams.entries()) {
    if (CLI_SECRET_URL_PARAM_RE.test(k) || CLI_SECRET_VALUE_RE.test(v.trim())) {
      throw new Error(
        `Security policy: ${flagName} must not carry secret or session query parameter "${k}" in process arguments. ` +
          'Supply credentials via --auth-storage-state or --auth-credentials-file instead.'
      );
    }
  }

  if (parsed.hash && parsed.hash.length > 1) {
    const hashBody = parsed.hash.slice(1);
    const hashParams = new URLSearchParams(hashBody);
    for (const [k, v] of hashParams.entries()) {
      if (CLI_SECRET_URL_PARAM_RE.test(k) || CLI_SECRET_VALUE_RE.test(v.trim())) {
        throw new Error(
          `Security policy: ${flagName} must not carry secret or session fragment parameter "${k}" in process arguments. ` +
            'Supply credentials via --auth-storage-state or --auth-credentials-file instead.'
        );
      }
    }
    if (CLI_SECRET_VALUE_RE.test(hashBody.trim())) {
      throw new Error(
        `Security policy: ${flagName} must not carry credential material in the URL fragment in process arguments.`
      );
    }
  }

  if (sanitizeUrlPathname(parsed.pathname) !== parsed.pathname) {
    throw new Error(
      `Security policy: ${flagName} appears to contain a credential or token path segment in process arguments. ` +
        'Pass the base application URL without embedded reset/magic/session tokens.'
    );
  }

  return parsed;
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

/** Placeholder stored for a prompt-leakage header: the name is evidence, the value is never kept. */
export const REDACTED_LEAKY_HEADER_VALUE = '[redacted: agent-instruction header value not retained]';

/**
 * Filters HTTP response headers down to an explicit non-credential security/QA
 * metadata allowlist before storing on `RouteInventory`. Never retains
 * `set-cookie`, `cookie`, `authorization`, `www-authenticate`, or custom auth headers.
 *
 * Known prompt-leakage header names (e.g. `x-system-prompt`) are kept as a NAME-ONLY
 * signal with a fixed redacted value, so the prompt-leakage detector still sees a
 * header-only leak without the raw instructions ever being retained.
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
    } else if (isPromptLeakageHeaderName(lower)) {
      out[lower] = REDACTED_LEAKY_HEADER_VALUE;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const COOKIE_ATTR_NAMES_RE = /^(?:path|domain|expires|max-age|samesite|priority|partitioned)$/i;

const SENSITIVE_KV_NAMES =
  '(?:__Host-[A-Za-z0-9._-]+|__Secure-[A-Za-z0-9._-]+|connect\\.sid|phpsessid|jsessionid|aspsessionid[a-z0-9]*|sb-[A-Za-z0-9_-]+-auth-token|next-auth\\.[A-Za-z0-9._-]+|session(?:[_-]?id|[_-]?token|[_-]?key|[_-]?secret|[_-]?cookie)?|sess(?:id)?|sid|auth[_-]?token|auth[_-]?secret|xsrf[_-]?token|csrf[_-]?token|_csrf|magic[_-]?token|reset[_-]?token|invite[_-]?token|private[_-]?key|api[_-]?secret|webhook[_-]?secret|client[_-]?secret|master[_-]?key|passphrase|recovery[_-]?phrase|seed[_-]?phrase|mnemonic|password|passwd|pwd|secret|access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|apikey)';

const SENSITIVE_KV_QUOTED_RE = new RegExp(
  `(["']?)(${SENSITIVE_KV_NAMES})\\1(\\s*[=:]\\s*)(["'])([^"'\\r\\n]+)\\4`,
  'gi'
);

const SENSITIVE_KV_UNQUOTED_RE = new RegExp(
  `\\b(${SENSITIVE_KV_NAMES})\\s*([=:])\\s*([^\\s&"',;\\r\\n\\)\\]}]+)`,
  'gi'
);

const STORAGE_SETITEM_RE = new RegExp(
  `((?:localStorage|sessionStorage)\\.setItem\\s*\\(\\s*["']${SENSITIVE_KV_NAMES}["']\\s*,\\s*["'])([^"'\\r\\n]+)(["']\\s*\\))`,
  'gi'
);

const PEM_PRIVATE_KEY_BLOCK_RE =
  /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----[\s\S]*?-----END\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----|-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----/gi;

const PROVIDER_SECRET_TOKEN_RE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|whsec_[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|dop_v1_[a-f0-9]{32,}|sq0(?:atp|csp)-[A-Za-z0-9_-]{20,})\b/g;

/**
 * Scrubs credential-bearing URLs (including credential path tokens), PEM private-key blocks,
 * Cookie/Set-Cookie headers, all Authorization schemes, session/CSRF/localStorage keys,
 * modern provider API keys/tokens, JWTs, and any runtime-tainted session secrets from text.
 */
export function redactSecretsInText(input: string, extraTainted?: Iterable<string>): string {
  if (!input) return input;
  const taintScrubbed = scrubKnownSecretValues(input, extraTainted);
  return taintScrubbed
    // PEM / OpenSSH / PKCS private-key blocks
    .replace(PEM_PRIVATE_KEY_BLOCK_RE, '[REDACTED_PRIVATE_KEY]')
    // URLs with userinfo, query strings, fragments, or credential path segments
    .replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
      try {
        const u = new URL(match);
        const safePath = sanitizeUrlPathname(u.pathname);
        if (u.username || u.password || u.search || u.hash || safePath !== u.pathname) {
          return `${u.protocol}//${u.host}${safePath}`;
        }
        return match;
      } catch {
        return match;
      }
    })
    // Cookie / Set-Cookie header lines (redact all cookie name=value pairs; keep safe attributes)
    .replace(/\b(Set-Cookie|Cookie)\s*:\s*([^\r\n"']+)/gi, (_m, headerName: string, rawVal: string) => {
      const scrubbed = rawVal.replace(
        /([^;,\s=]+)\s*=\s*([^;,\r\n"']*)/g,
        (pair, k: string, v: string) => {
          if (COOKIE_ATTR_NAMES_RE.test(k.trim())) {
            return pair;
          }
          return v.trim() ? `${k}=[REDACTED]` : pair;
        }
      );
      return `${headerName}: ${scrubbed}`;
    })
    // Authorization / Proxy-Authorization headers across ALL schemes (Bearer, Basic, Token, ApiKey, Digest, AWS4, ...)
    .replace(
      /\b((?:Proxy-)?Authorization)\s*:\s*([A-Za-z0-9._-]+)\s+([^\r\n"',;]+)/gi,
      '$1: $2 [REDACTED]'
    )
    // Common custom auth/session/CSRF headers
    .replace(
      /\b(X-(?:API|Auth|Session|CSRF|XSRF|Access)[-_]?(?:Key|Token|Secret))\s*:\s*([^\s"',;\r\n]+)/gi,
      '$1: [REDACTED]'
    )
    // Standalone Bearer / Basic tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, '$1 [REDACTED]')
    // JWTs
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    // Common provider/API secret prefixes (OpenAI/Anthropic, Stripe, GitHub PAT, AWS, Slack, npm, GCP, SendGrid, HuggingFace, DigitalOcean, Square)
    .replace(PROVIDER_SECRET_TOKEN_RE, '[REDACTED_KEY]')
    // localStorage / sessionStorage.setItem('authToken', '...')
    .replace(STORAGE_SETITEM_RE, '$1[REDACTED]$3')
    // Quoted key-value secret/session assignments (JSON/JS/cookie)
    .replace(SENSITIVE_KV_QUOTED_RE, '$1$2$1$3$4[REDACTED]$4')
    // Unquoted key-value secret/session assignments
    .replace(SENSITIVE_KV_UNQUOTED_RE, '$1$2[REDACTED]');
}

/**
 * Independent provider-boundary deny scan executed right before transmitting a
 * prompt to an LLM provider (Anthropic or Ollama). Fails closed if any active
 * tainted session/credential secret or residual unredacted auth/cookie/token syntax
 * survived upstream sanitization.
 */
export function assertOutboundPromptSecretFree(
  text: string,
  extraTainted?: Iterable<string>,
  label = 'LLM prompt'
): void {
  if (!text) return;

  const tainted = new Set<string>(getActiveTaintedSecrets());
  if (extraTainted) {
    for (const s of extraTainted) {
      if (s && s.length >= 6) tainted.add(s);
    }
  }
  // Strip Qulib's own redaction placeholders before taint substring matching so short
  // tainted tokens (e.g. "SEC" or "RED") never self-collide with "[REDACTED_SECRET]".
  const textWithoutPlaceholders = text.replace(
    /\[REDACTED(?:_SECRET|_PRIVATE_KEY|_JWT|_KEY)?\]|\{\{REDACTED_CREDENTIAL\}\}/g,
    ' '
  );
  for (const secret of tainted) {
    if (secret.length >= 3 && textWithoutPlaceholders.includes(secret)) {
      throw new Error(
        `Security violation: outbound ${label} contained a tainted credential or session value; transmission aborted.`
      );
    }
  }

  const independentDenyPatterns: Array<{ name: string; re: RegExp }> = [
    {
      name: 'unredacted PEM private-key block',
      re: /-----BEGIN\s+(?:[A-Z0-9]+\s+)*PRIVATE\s+KEY-----/i,
    },
    {
      name: 'unredacted Cookie/Set-Cookie header',
      re: /\b(?:Set-Cookie|Cookie)\s*:\s*[^=\r\n;]+=(?!\[REDACTED\])[^\s;,\r\n"']{3,}/i,
    },
    {
      name: 'unredacted Authorization header',
      re: /\b(?:Proxy-)?Authorization\s*:\s*[A-Za-z0-9._-]+\s+(?!\[REDACTED\])[^\s"',;\r\n]{4,}/i,
    },
    {
      name: 'unredacted JWT',
      re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    },
    {
      name: 'unredacted provider API key or PAT',
      re: /\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|rk_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|whsec_[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|dop_v1_[a-f0-9]{32,}|sq0(?:atp|csp)-[A-Za-z0-9_-]{20,})\b/,
    },
    {
      name: 'unredacted prefixed session cookie',
      re: /\b(?:__Host-|__Secure-)[A-Za-z0-9._-]+\s*[=:]\s*["']?(?!\[REDACTED\])[^\s&"',;\r\n]{3,}/i,
    },
    {
      name: 'unredacted URL userinfo',
      re: /https?:\/\/[^\s/@"'<>]+:[^\s/@"'<>]+@/i,
    },
  ];

  for (const { name, re } of independentDenyPatterns) {
    if (re.test(text)) {
      throw new Error(
        `Security violation: outbound ${label} failed independent provider-boundary secret scan (${name}); transmission aborted.`
      );
    }
  }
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
