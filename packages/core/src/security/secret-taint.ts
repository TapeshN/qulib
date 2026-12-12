import { AsyncLocalStorage } from 'node:async_hooks';

interface TaintStore {
  high: Set<string>;
  low: Set<string>;
}

const secretTaintStorage = new AsyncLocalStorage<TaintStore>();

const MIN_TAINT_LENGTH = 6;
const MIN_SENSITIVE_TAINT_LENGTH = 3;
const MAX_HIGH_TAINT_ENTRIES = 2048;
const MAX_LOW_TAINT_ENTRIES = 512;

export type TaintPriority = 'high' | 'low';

/**
 * Common language / UI / test-framework identifiers that must never be registered
 * as global substring taints (prevents benign UI preference strings like
 * `localStorage.theme = "system"` or `localStorage.runner = "playwright"` from
 * corrupting system prompts, route paths, or generated test imports).
 */
const RESERVED_NON_SECRET_WORDS = new Set([
  'the',
  'and',
  'for',
  'not',
  'are',
  'you',
  'all',
  'any',
  'can',
  'use',
  'yes',
  'no',
  'off',
  'top',
  'bottom',
  'left',
  'right',
  'dark',
  'light',
  'auto',
  'open',
  'closed',
  'high',
  'low',
  'normal',
  'standard',
  'manual',
  'active',
  'inactive',
  'granted',
  'denied',
  'pending',
  'expired',
  'guest',
  'sso',
  'mfa',
  'otp',
  'pro',
  'dev',
  'web',
  'app',
  'url',
  'api',
  'dom',
  'gap',
  'json',
  'html',
  'http',
  'https',
  'text',
  'code',
  'mode',
  'user',
  'none',
  'null',
  'true',
  'false',
  'undefined',
  'test',
  'page',
  'step',
  'form',
  'body',
  'async',
  'await',
  'const',
  'return',
  'should',
  'visit',
  'first',
  'title',
  'status',
  'equal',
  'secret',
  'redacted',
  'credential',
  'sec',
  'red',
  'ret',
  'system',
  'default',
  'dashboard',
  'playwright',
  'cypress',
  'vitest',
  'chrome',
  'chromium',
  'firefox',
  'webkit',
  'english',
  'enabled',
  'disabled',
  'accepted',
  'rejected',
  'collapsed',
  'expanded',
  'compact',
  'comfortable',
  'sidebar',
  'settings',
  'profile',
  'account',
  'desktop',
  'mobile',
  'tablet',
  'browser',
  'import',
  'export',
  'expect',
  'describe',
  'locator',
  'request',
  'response',
  'password',
  'passwd',
  'username',
  'submit',
  'button',
  'hidden',
  'visible',
  'header',
  'footer',
  'cookie',
  'cookies',
  'session',
  'storage',
  'string',
  'number',
  'boolean',
  'object',
]);

const SENSITIVE_STORAGE_PREFIX_RE =
  /^(?:__Host-|__Secure-|connect\.sid$|phpsessid$|jsessionid$|aspsessionid|sb-[a-z0-9_-]+-auth|next-auth\.)/i;

const SENSITIVE_STORAGE_TOKEN_RE =
  /(?:^|[_.-])(?:sess(?:ion)?|sid|token|auth|jwt|csrf|xsrf|secret|api[_-]?key|apikey|cred(?:ential)?s?|pass(?:word|wd|code|phrase)?|bearer|oauth|sso|(?:refresh|access|id)[_-]?(?:token|key)|pin(?:[_-]?(?:code|token))?|otp|mfa)(?:$|[_.-])/i;

function isSensitiveStorageKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (SENSITIVE_STORAGE_PREFIX_RE.test(trimmed)) return true;
  // Normalize camelCase (e.g. authToken -> auth_Token, shippingMethod -> shipping_Method)
  // so token boundaries match real auth keys without matching `sidebar` (`sid`) or `shippingMethod` (`pin`).
  const normKey = trimmed.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return SENSITIVE_STORAGE_TOKEN_RE.test(normKey);
}

/**
 * Determines whether a browser cookie or `localStorage` `(key, value)` pair
 * should be registered into high-priority secret taint:
 * - Always true when the key matches token-bounded auth/session/token/csrf/secret/pin/otp
 *   naming (including short >= 3-char tokens like 4-digit PINs or short session IDs,
 *   skipping reserved non-secret UI/code/placeholder words).
 * - Also true for arbitrary keys when the value looks token-like (length >= 16, or
 *   contains mixed letters+digits / symbols / JWT / API-key syntax), while skipping
 *   plain lowercase UI preference words (`"system"`, `"dashboard"`, `"accepted"`).
 */
export function shouldTaintStorageEntry(key: string, value: string): boolean {
  if (!value || typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed.length < MIN_SENSITIVE_TAINT_LENGTH) return false;
  const lower = trimmed.toLowerCase();
  if (RESERVED_NON_SECRET_WORDS.has(lower)) return false;

  if (isSensitiveStorageKey(key)) {
    return true;
  }

  if (trimmed.length < MIN_TAINT_LENGTH) return false;

  // Plain lowercase single English words (6–15 chars) under non-sensitive keys are UI state, not secrets
  if (/^[a-z]{6,15}$/.test(trimmed)) {
    return false;
  }
  if (/^(?:true|false|null|undefined|\d{1,12})$/i.test(trimmed)) {
    return false;
  }

  // Token-shaped values: >= 16 chars without spaces, OR mixed letters + digits, OR JWT/key syntax
  if (!/\s/.test(trimmed) && trimmed.length >= 16) return true;
  if (/[a-zA-Z]/.test(trimmed) && /[0-9]/.test(trimmed) && trimmed.length >= 8) return true;
  if (/^(?:eyJ|sk-|sk_(?:live|test)_|rk_(?:live|test)_|gh[pousr]_|github_pat_|AKIA|ASIA|xox|glpat-|npm_|AIza|whsec_|s%3A|Bearer\s|Basic\s)/i.test(trimmed)) {
    return true;
  }
  return false;
}

/**
 * Runs `fn` inside an isolated async taint context so authentication credentials,
 * session cookie/localStorage values, and stripped URL path tokens observed during
 * a single scan can be scrubbed or rejected at every downstream output and LLM sink
 * without leaking across concurrent runs.
 */
export function runWithSecretTaint<T>(
  fn: () => T | Promise<T>,
  initialSecrets?: Iterable<string>
): Promise<T> {
  const existing = secretTaintStorage.getStore();
  const store: TaintStore = existing
    ? { high: new Set<string>(existing.high), low: new Set<string>(existing.low) }
    : { high: new Set<string>(), low: new Set<string>() };
  if (initialSecrets) {
    for (const s of initialSecrets) {
      addSecretToBucket(store.high, s, MAX_HIGH_TAINT_ENTRIES, false);
    }
  }
  return Promise.resolve(secretTaintStorage.run(store, fn));
}

function addOneToBucket(
  target: Set<string>,
  candidate: string,
  maxEntries: number,
  fifoEvict: boolean,
  bypassHeuristics = false
): void {
  const minLen = bypassHeuristics ? MIN_SENSITIVE_TAINT_LENGTH : MIN_TAINT_LENGTH;
  if (candidate.length < minLen) return;
  if (RESERVED_NON_SECRET_WORDS.has(candidate.toLowerCase())) return;
  if (target.has(candidate)) return;
  if (target.size >= maxEntries) {
    if (!fifoEvict) return;
    const oldest = target.values().next().value;
    if (oldest !== undefined) target.delete(oldest);
  }
  target.add(candidate);
}

function addSecretToBucket(
  target: Set<string>,
  raw: string | undefined | null,
  maxEntries: number,
  fifoEvict: boolean,
  bypassHeuristics = false
): void {
  if (!raw || typeof raw !== 'string') return;
  const trimmed = raw.trim();
  const minLen = bypassHeuristics ? MIN_SENSITIVE_TAINT_LENGTH : MIN_TAINT_LENGTH;
  if (trimmed.length < minLen) return;
  addOneToBucket(target, trimmed, maxEntries, fifoEvict, bypassHeuristics);
  try {
    const decoded = decodeURIComponent(trimmed);
    if (decoded !== trimmed) {
      addOneToBucket(target, decoded, maxEntries, fifoEvict, bypassHeuristics);
    }
  } catch {
    /* ignore malformed percent encoding */
  }
  try {
    const encoded = encodeURIComponent(trimmed);
    if (encoded !== trimmed) {
      addOneToBucket(target, encoded, maxEntries, fifoEvict, bypassHeuristics);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Records a sensitive value into the current async scan taint context.
 * High-priority primary secrets (passwords, cookies, sensitive localStorage tokens)
 * live in a dedicated 2048-entry bucket that untrusted DOM URL tokens (`priority: 'low'`)
 * can never saturate or evict.
 */
export function registerTaintedSecret(
  value: string | undefined | null,
  options?: { priority?: TaintPriority; bypassHeuristics?: boolean }
): void {
  const store = secretTaintStorage.getStore();
  if (!store) return;
  const priority = options?.priority ?? 'high';
  const bypass = options?.bypassHeuristics === true;
  if (priority === 'low') {
    addSecretToBucket(store.low, value, MAX_LOW_TAINT_ENTRIES, true, false);
  } else {
    addSecretToBucket(store.high, value, MAX_HIGH_TAINT_ENTRIES, false, bypass);
  }
}

/**
 * Returns a snapshot of all tainted secrets (high-priority + low-priority)
 * registered in the current async scan context.
 */
export function getActiveTaintedSecrets(): ReadonlySet<string> {
  const store = secretTaintStorage.getStore();
  if (!store) return new Set<string>();
  const merged = new Set<string>(store.high);
  for (const s of store.low) merged.add(s);
  return merged;
}

/**
 * True when `input` contains a secret registered in the current scan's taint context
 * (a login password, a session cookie or storage value, a redacted URL token).
 */
export function containsKnownSecretValue(input: string): boolean {
  if (!input) return false;
  const store = secretTaintStorage.getStore();
  if (!store) return false;
  for (const bucket of [store.high, store.low]) {
    for (const secret of bucket) {
      if (secret.length >= MIN_SENSITIVE_TAINT_LENGTH && input.includes(secret)) return true;
    }
  }
  return false;
}

/**
 * Replaces every literal occurrence of any known tainted secret (longest-first)
 * in `input` with `[REDACTED_SECRET]`.
 */
export function scrubKnownSecretValues(
  input: string,
  extraTainted?: Iterable<string>
): string {
  if (!input) return input;
  const combined = new Set<string>(getActiveTaintedSecrets());
  if (extraTainted) {
    for (const s of extraTainted) {
      addSecretToBucket(combined, s, MAX_HIGH_TAINT_ENTRIES + MAX_LOW_TAINT_ENTRIES, false);
    }
  }
  if (combined.size === 0) return input;

  const sorted = [...combined].sort((a, b) => b.length - a.length);
  let out = input;
  for (const secret of sorted) {
    if (secret.length < MIN_SENSITIVE_TAINT_LENGTH) continue;
    if (out.includes(secret)) {
      out = out.split(secret).join('[REDACTED_SECRET]');
    }
  }
  return out;
}
