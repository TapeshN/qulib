import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import type { BrowserContext, Route } from '@playwright/test';
import { assertHttpUrl } from './url-safety.js';
import { abortUnlessSettled } from './route-settle.js';

export type DnsLookupRecord = { address: string; family: number };
export type DnsLookupFn = (
  hostname: string,
  options: { all: true; verbatim: true }
) => Promise<DnsLookupRecord[]>;

export interface BrowserNetworkPolicy {
  /**
   * When false (default for MCP requests unless QULIB_MCP_ALLOW_PRIVATE_TARGETS=1),
   * blocks loopback, RFC1918 private, link-local, CGNAT, multicast, and non-global-unicast
   * IPv4/IPv6 literals and DNS-resolved addresses. Cloud metadata endpoints are ALWAYS blocked.
   */
  allowPrivateTargets?: boolean;
  /**
   * Optional explicit allowlist of approved HTTP(S) origins (e.g. from QULIB_ALLOWED_TARGET_ORIGINS).
   * When non-empty, initial targets and navigated origins must belong to this allowlist
   * (allowlisted origins may include local/staging origins explicitly approved by the operator,
   * while cloud metadata endpoints remain unconditionally blocked even via DNS).
   */
  allowedTargetOrigins?: string[];
  /**
   * Optional explicit allowlist of approved WebSocket (`ws:`/`wss:`) origins permitted
   * ONLY when `readOnlyMode === false` and WebSockets are explicitly enabled.
   */
  allowedWebSocketOrigins?: string[];
  /**
   * When true, requires an explicit `allowedWebSocketOrigins` match before allowing
   * WebSocket connections even in non-read-only mode (enforced in MCP).
   */
  requireExplicitWebSocketOptIn?: boolean;
  /**
   * When true (default whenever `!allowPrivate`), fulfills intercepted browser HTTP(S)
   * requests through a Node HTTP(S) transport pinned directly to the validated DNS IP
   * addresses (preserving Host header, TLS SNI, and X.509 verification), preventing
   * TOCTOU DNS rebinding between policy lookup and Chromium connection.
   */
  pinResolvedDns?: boolean;
  /**
   * Injectable DNS lookup function for deterministic DNS-rebinding & policy testing.
   * Defaults to `node:dns/promises` `lookup`.
   */
  lookupFn?: DnsLookupFn;
  /**
   * Injectable private/reserved-address classifier for deterministic policy testing (for
   * example to treat a loopback literal as a public address). Defaults to
   * `isPrivateOrReservedIp`. Applied to IP literals, DNS answers and the connected socket peer.
   * Cloud metadata addresses stay unconditionally blocked whatever it returns.
   */
  isPrivateIp?: (ip: string) => boolean;
  /**
   * Never relax certificate verification in the pinned transport, even when the browser context
   * was created with `ignoreHTTPSErrors`. `buildMcpBrowserNetworkPolicy` always sets it, so MCP
   * mode never honours `ignoreHTTPSErrors`; CLI / local callers leave it unset.
   */
  strictTls?: boolean;
}

export interface ValidatedBrowserTarget {
  parsed: URL;
  pinnedAddresses: DnsLookupRecord[];
  allowPrivate: boolean;
  isExplicitlyAllowlistedOrigin: boolean;
  /** Classifier the pinned transport applies to the connected peer; defaults to `isPrivateOrReservedIp`. */
  isPrivateIp?: (ip: string) => boolean;
}

const MAX_PINNED_RESPONSE_BYTES = 8 * 1024 * 1024;
/**
 * Largest request body the pinned proxy forwards (OPTIONS in read-only mode, any non-GET/HEAD
 * otherwise). Bodies are also reserved against the per-context byte budget before queueing.
 */
export const MAX_PINNED_REQUEST_BODY_BYTES = 1024 * 1024;
const MAX_CONTEXT_INFLIGHT_PINNED_BYTES = 32 * 1024 * 1024;
const MAX_CONTEXT_CONCURRENT_PINNED_REQUESTS = 16;
const MAX_CONTEXT_QUEUED_PINNED_REQUESTS = 256;
const PINNED_REQUEST_TIMEOUT_MS = 15_000;
/**
 * Absolute wall-clock ceiling for one pinned request (connect + headers + body). The socket
 * inactivity timeout above cannot stop a response that trickles a byte at a time.
 */
const PINNED_REQUEST_DEADLINE_MS = 30_000;
const MAX_PINNED_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface PinnedProxyBudget {
  inFlightRequests: number;
  inFlightBytes: number;
  maxConcurrentRequests: number;
  maxInFlightBytes: number;
  maxQueuedRequests?: number;
  waitQueue?: Array<() => void>;
}

export function createPinnedProxyBudget(
  maxConcurrentRequests = MAX_CONTEXT_CONCURRENT_PINNED_REQUESTS,
  maxInFlightBytes = MAX_CONTEXT_INFLIGHT_PINNED_BYTES,
  maxQueuedRequests = MAX_CONTEXT_QUEUED_PINNED_REQUESTS
): PinnedProxyBudget {
  return {
    inFlightRequests: 0,
    inFlightBytes: 0,
    maxConcurrentRequests,
    maxInFlightBytes,
    maxQueuedRequests,
    waitQueue: [],
  };
}

async function acquirePinnedProxySlot(proxyBudget: PinnedProxyBudget): Promise<void> {
  if (proxyBudget.inFlightRequests < proxyBudget.maxConcurrentRequests) {
    proxyBudget.inFlightRequests += 1;
    return;
  }
  const maxQueued = proxyBudget.maxQueuedRequests ?? MAX_CONTEXT_QUEUED_PINNED_REQUESTS;
  const waitQueue = (proxyBudget.waitQueue ??= []);
  if (waitQueue.length >= maxQueued) {
    throw new Error(
      `Pinned proxy queue budget exceeded (${proxyBudget.maxConcurrentRequests} concurrent, ${maxQueued} queued requests).`
    );
  }
  await new Promise<void>((resolveWait, rejectWait) => {
    let done = false;
    const onGranted = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveWait();
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const idx = waitQueue.indexOf(onGranted);
      if (idx >= 0) waitQueue.splice(idx, 1);
      rejectWait(
        new Error(
          `Pinned proxy concurrency slot timed out after ${PINNED_REQUEST_TIMEOUT_MS}ms (${proxyBudget.maxConcurrentRequests} concurrent requests).`
        )
      );
    }, PINNED_REQUEST_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    waitQueue.push(onGranted);
  });
}

function releasePinnedProxySlot(proxyBudget: PinnedProxyBudget, reservedBytes: number): void {
  proxyBudget.inFlightBytes = Math.max(0, proxyBudget.inFlightBytes - reservedBytes);
  const waitQueue = proxyBudget.waitQueue;
  if (waitQueue && waitQueue.length > 0 && proxyBudget.inFlightRequests <= proxyBudget.maxConcurrentRequests) {
    const nextWaiter = waitQueue.shift()!;
    // Transfer the active concurrency slot directly to the queued waiter so inFlightRequests stays bounded.
    queueMicrotask(nextWaiter);
    return;
  }
  proxyBudget.inFlightRequests = Math.max(0, proxyBudget.inFlightRequests - 1);
}

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const CLOUD_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '168.63.129.16',
  '100.100.100.200',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

export function parseAllowedOriginsEnv(raw = process.env.QULIB_ALLOWED_TARGET_ORIGINS): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const origins: string[] = [];
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    origins.push(assertHttpUrl(trimmed, 'QULIB_ALLOWED_TARGET_ORIGINS entry').origin);
  }
  return origins.length > 0 ? [...new Set(origins)] : undefined;
}

export function parseAllowedWebSocketOriginsEnv(
  raw = process.env.QULIB_MCP_ALLOWED_WS_ORIGINS
): string[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const origins: string[] = [];
  for (const token of raw.split(',')) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new Error(`Invalid QULIB_MCP_ALLOWED_WS_ORIGINS entry: "${trimmed}"`);
    }
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new Error(
        `Invalid QULIB_MCP_ALLOWED_WS_ORIGINS scheme "${parsed.protocol}": expected ws:// or wss://`
      );
    }
    origins.push(parsed.origin);
  }
  return origins.length > 0 ? [...new Set(origins)] : undefined;
}

export function buildMcpBrowserNetworkPolicy(env: NodeJS.ProcessEnv = process.env): BrowserNetworkPolicy {
  return {
    allowPrivateTargets: env.QULIB_MCP_ALLOW_PRIVATE_TARGETS === '1',
    allowedTargetOrigins: parseAllowedOriginsEnv(env.QULIB_ALLOWED_TARGET_ORIGINS),
    allowedWebSocketOrigins: parseAllowedWebSocketOriginsEnv(env.QULIB_MCP_ALLOWED_WS_ORIGINS),
    requireExplicitWebSocketOptIn: true,
    pinResolvedDns: true,
    strictTls: true,
  };
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

function isCloudMetadataIpv4(a: number, b: number, c: number, d: number): boolean {
  if (a === 169 && b === 254 && c === 169 && d === 254) return true;
  if (a === 169 && b === 254 && c === 170 && d === 2) return true;
  if (a === 168 && b === 63 && c === 129 && d === 16) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  return false;
}

/**
 * The IPv4 address an IPv6 address carries inside it, for the forms that route to that IPv4
 * host: IPv4-mapped (::ffff:0:0/96), IPv4-compatible (::/96, deprecated), NAT64 well-known
 * prefix (64:ff9b::/96, RFC 6052) and 6to4 (2002::/16, RFC 3056). Null for any other address.
 */
function embeddedIpv4FromIpv6(v6: number[]): [number, number, number, number] | null {
  const split = (hi: number, lo: number): [number, number, number, number] => [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
  const zeroTo = (n: number) => v6.slice(0, n).every((g) => g === 0);
  if (zeroTo(5) && (v6[5] === 0xffff || v6[5] === 0)) return split(v6[6]!, v6[7]!);
  if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0) {
    return split(v6[6]!, v6[7]!);
  }
  if (v6[0] === 0x2002) return split(v6[1]!, v6[2]!);
  return null;
}

export function isCloudMetadataIpOrHost(hostOrIp: string): boolean {
  const clean = hostOrIp.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (CLOUD_METADATA_HOSTS.has(clean)) return true;
  const v4 = parseIpv4Octets(clean);
  if (v4) return isCloudMetadataIpv4(...v4);
  const v6 = expandIpv6Groups(clean);
  if (v6) {
    // fd00:ec2::254
    if (
      v6[0] === 0xfd00 &&
      v6[1] === 0x0ec2 &&
      v6[2] === 0 &&
      v6[3] === 0 &&
      v6[4] === 0 &&
      v6[5] === 0 &&
      v6[6] === 0 &&
      v6[7] === 0x0254
    ) {
      return true;
    }
    // A metadata IPv4 wrapped in IPv4-mapped, IPv4-compatible, NAT64 or 6to4 form.
    const embedded = embeddedIpv4FromIpv6(v6);
    if (embedded && isCloudMetadataIpv4(...embedded)) return true;
  }
  return false;
}

function expandIpv6Groups(rawIp: string): number[] | null {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  if (!ip.includes(':')) return null;

  let working = ip;
  const lastColon = working.lastIndexOf(':');
  const possibleV4 = working.slice(lastColon + 1);
  if (possibleV4.includes('.')) {
    const v4 = parseIpv4Octets(possibleV4);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;

  const full = [...left, ...Array.from({ length: missing }, () => '0'), ...right];
  if (full.length !== 8) return null;
  const nums = full.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  if (nums.some((n) => Number.isNaN(n))) return null;
  return nums;
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const clean = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0]!;
  if (isCloudMetadataIpOrHost(clean)) return true;

  const family = isIP(clean);
  if (family === 4) {
    const v4 = parseIpv4Octets(clean);
    if (!v4) return true;
    const [a, b, c] = v4;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8 RFC1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
    if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 IETF
    if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // multicast & reserved 224.0.0.0/4 + 240.0.0.0/4
    return false;
  }

  const v6 = expandIpv6Groups(clean);
  if (!v6) return true;
  // Require strict global unicast 2000::/3, excluding NAT64, 6to4, Teredo, documentation
  if ((v6[0]! & 0xe000) !== 0x2000) return true; // blocks ::, ::1, ::ffff:, 64:ff9b::, fc00::/7, fe80::/10, ff00::/8
  if (v6[0] === 0x2001 && v6[1] === 0x0000) return true; // Teredo
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return true; // Documentation
  if (v6[0] === 0x2002) return true; // 6to4
  return false;
}

function isLocalHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/\.$/, '');
  return (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    h.endsWith('.local') ||
    h.endsWith('.internal')
  );
}

/**
 * Resolves and validates a browser target URL, enforcing:
 * 1. HTTP(S)-only scheme.
 * 2. Unconditional cloud-metadata denial on BOTH literal hostnames/IPs AND DNS-resolved
 *    addresses (never skipped even when `allowedTargetOrigins` or `allowPrivateTargets` is set).
 * 3. Operator `allowedTargetOrigins` allowlist enforcement when configured.
 * 4. Private/reserved IP & local-hostname blocking when `!allowPrivate`.
 * Returns the validated `pinnedAddresses` so the transport binds directly to the checked IPs.
 */
export async function resolveAndValidateBrowserTarget(
  rawUrl: string,
  policy?: BrowserNetworkPolicy,
  label = 'target URL'
): Promise<ValidatedBrowserTarget> {
  const parsed = assertHttpUrl(rawUrl, label);
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();

  if (isCloudMetadataIpOrHost(host)) {
    throw new Error(`Network policy violation: cloud metadata destination "${host}" is unconditionally blocked.`);
  }

  const allowedOrigins =
    policy?.allowedTargetOrigins && policy.allowedTargetOrigins.length > 0
      ? new Set(policy.allowedTargetOrigins.map((o) => new URL(o).origin))
      : null;

  if (allowedOrigins && !allowedOrigins.has(parsed.origin)) {
    throw new Error(
      `Network policy violation: ${label} origin "${parsed.origin}" is not in allowedTargetOrigins (${[...allowedOrigins].join(', ')}).`
    );
  }

  const isExplicitlyAllowlistedOrigin = Boolean(allowedOrigins && allowedOrigins.has(parsed.origin));
  // Keep origin allowlisting strictly orthogonal to IP-address-class authorization:
  // listing an origin in allowedTargetOrigins restricts WHICH origins may be contacted,
  // never whether private/loopback/RFC1918 addresses are permitted.
  const allowPrivate =
    policy?.allowPrivateTargets !== undefined
      ? policy.allowPrivateTargets
      : process.env.QULIB_BLOCK_PRIVATE_TARGETS !== '1';

  const isPrivateIp = policy?.isPrivateIp ?? isPrivateOrReservedIp;
  const ipFamily = isIP(host);
  if (ipFamily !== 0) {
    if (!allowPrivate && isPrivateIp(host)) {
      throw new Error(
        `Network policy violation: private or reserved IP "${host}" is blocked by browser network policy.`
      );
    }
    return {
      parsed,
      pinnedAddresses: [{ address: host, family: ipFamily }],
      allowPrivate,
      isExplicitlyAllowlistedOrigin,
      isPrivateIp,
    };
  }

  if (!allowPrivate && isLocalHostname(host)) {
    throw new Error(
      `Network policy violation: private/loopback hostname "${host}" is blocked by browser network policy. ` +
        `Configure QULIB_MCP_ALLOW_PRIVATE_TARGETS=1 if local/private scanning is explicitly intended.`
    );
  }

  const resolver: DnsLookupFn = policy?.lookupFn ?? lookup;
  let records: DnsLookupRecord[];
  try {
    records = await resolver(host, { all: true, verbatim: true });
  } catch (err) {
    if (allowPrivate && !policy?.lookupFn && !policy?.pinResolvedDns) {
      // In permissive local CLI mode without DNS pinning, let Chromium surface standard navigation error.
      return { parsed, pinnedAddresses: [], allowPrivate, isExplicitlyAllowlistedOrigin };
    }
    throw new Error(
      `Network policy violation: DNS lookup failed for "${host}" (${err instanceof Error ? err.message : String(err)}).`
    );
  }

  if (!records || records.length === 0) {
    throw new Error(`Network policy violation: DNS returned zero addresses for "${host}".`);
  }

  // Unconditional metadata DNS check — even for allowlisted or allowPrivate targets
  for (const rec of records) {
    if (isCloudMetadataIpOrHost(rec.address)) {
      throw new Error(
        `Network policy violation: "${host}" resolved to unconditionally blocked cloud metadata address "${rec.address}".`
      );
    }
    if (!allowPrivate && isPrivateIp(rec.address)) {
      throw new Error(
        `Network policy violation: "${host}" resolved to private or reserved address "${rec.address}".`
      );
    }
  }

  return {
    parsed,
    pinnedAddresses: records,
    allowPrivate,
    isExplicitlyAllowlistedOrigin,
    isPrivateIp,
  };
}

export interface CliNetworkPolicyOptions {
  /** Explicit operator opt-in (e.g. `--allow-private-targets`). */
  allowPrivateTargets?: boolean;
  env?: NodeJS.ProcessEnv;
}

/**
 * Default browser network policy for CLI scans. Private / loopback / reserved destinations (every
 * DNS answer and redirect hop) are blocked unless the operator opted in
 * (`allowPrivateTargets` or QULIB_ALLOW_PRIVATE_TARGETS=1), or the operator's own base URL is a
 * private IP literal or a local hostname (localhost, *.localhost, *.local, *.internal): scanning a
 * local service is then the intent. QULIB_BLOCK_PRIVATE_TARGETS=1 always blocks. Cloud metadata
 * stays blocked in every case.
 */
export function buildCliBrowserNetworkPolicy(
  baseUrl: string,
  options: CliNetworkPolicyOptions = {}
): BrowserNetworkPolicy {
  const env = options.env ?? process.env;
  let allowPrivateTargets: boolean;
  if (env.QULIB_BLOCK_PRIVATE_TARGETS === '1') {
    allowPrivateTargets = false;
  } else if (options.allowPrivateTargets === true || env.QULIB_ALLOW_PRIVATE_TARGETS === '1') {
    allowPrivateTargets = true;
  } else {
    allowPrivateTargets = isOperatorLocalBaseUrl(baseUrl);
  }
  return { allowPrivateTargets };
}

function isOperatorLocalBaseUrl(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  if (isCloudMetadataIpOrHost(host)) return false;
  if (isIP(host) !== 0) return isPrivateOrReservedIp(host);
  return isLocalHostname(host);
}

/**
 * Enforces HTTP(S) scheme, unconditional cloud-metadata blocking (literal + DNS),
 * optional operator origin allowlist, and DNS/IP private-network SSRF rejection.
 */
export async function assertAllowedBrowserTargetUrl(
  rawUrl: string,
  policy?: BrowserNetworkPolicy,
  label = 'target URL'
): Promise<URL> {
  const resolved = await resolveAndValidateBrowserTarget(rawUrl, policy, label);
  return resolved.parsed;
}

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

/**
 * The only request headers carried across a cross-origin redirect hop followed in Node. Everything
 * else the first origin received (cookies, Authorization, API keys set through extraHTTPHeaders,
 * Origin/Referer, custom headers) stays with that origin. Content-Length is recomputed from the
 * body, which only 307/308 hops keep; content-type is dropped whenever the hop becomes a GET.
 */
const CROSS_ORIGIN_REDIRECT_HEADER_ALLOWLIST = new Set(['accept', 'accept-language', 'user-agent', 'content-type']);

function collectResponseHeaders(res: http.IncomingMessage): Record<string, string> {
  const respHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    const lower = k.toLowerCase();
    if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'keep-alive') {
      continue;
    }
    respHeaders[lower] = Array.isArray(v) ? (lower === 'set-cookie' ? v.join('\n') : v.join(', ')) : v;
  }
  return respHeaders;
}

async function executePinnedHttpRequest(params: {
  parsedUrl: URL;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  pinnedRecord: DnsLookupRecord;
  allowPrivate: boolean;
  isPrivateIp?: (ip: string) => boolean;
  proxyBudget?: PinnedProxyBudget;
  /** Skip certificate verification (CLI / local contexts with ignoreHTTPSErrors only). */
  ignoreHttpsErrors?: boolean;
  /** Absolute epoch-ms deadline; defaults to now + PINNED_REQUEST_DEADLINE_MS. */
  deadlineAt?: number;
  /** Resolve from the status line and headers; the body is never read (link probes). */
  headersOnly?: boolean;
}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const { parsedUrl, method, headers, body, pinnedRecord, allowPrivate, proxyBudget } = params;
  const isPrivateIp = params.isPrivateIp ?? isPrivateOrReservedIp;
  const isHttps = parsedUrl.protocol === 'https:';
  const transport = isHttps ? https : http;
  const port = parsedUrl.port ? Number(parsedUrl.port) : isHttps ? 443 : 80;
  const deadlineAt = params.deadlineAt ?? Date.now() + PINNED_REQUEST_DEADLINE_MS;
  const deadlineError = () => new Error('Pinned request exceeded its absolute deadline.');

  if (Date.now() >= deadlineAt) {
    throw deadlineError();
  }
  if (proxyBudget) {
    await acquirePinnedProxySlot(proxyBudget);
  }

  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    let reservedBytes = 0;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (err: Error | null, value?: { status: number; headers: Record<string, string>; body: Buffer }) => {
      if (settled) return;
      settled = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (proxyBudget) {
        releasePinnedProxySlot(proxyBudget, reservedBytes);
      }
      if (err) rejectPromise(err);
      else resolvePromise(value!);
    };

    const pinnedLookup = (
      _hostname: string,
      opts: unknown,
      cb: (...args: unknown[]) => void
    ) => {
      const wantsAll = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all === true;
      if (wantsAll) {
        cb(null, [{ address: pinnedRecord.address, family: pinnedRecord.family }]);
      } else {
        cb(null, pinnedRecord.address, pinnedRecord.family);
      }
    };

    const needsContentLength =
      (body && body.length > 0) || method === 'POST' || method === 'PUT' || method === 'PATCH';
    // URL.hostname keeps the brackets of an IPv6 literal ("[::1]"). Use the bare address for the
    // connection and the certificate check, and send no SNI for an IP literal (RFC 6066 allows
    // only DNS names there); an empty servername tells Node not to derive one.
    const bareHost = parsedUrl.hostname.replace(/^\[|\]$/g, '');
    const serverName = isIP(bareHost) === 0 ? bareHost : '';
    const reqOptions: https.RequestOptions = {
      hostname: bareHost,
      port,
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: {
        ...headers,
        host: parsedUrl.host,
        'accept-encoding': 'identity',
        ...(needsContentLength ? { 'content-length': String(body?.length ?? 0) } : {}),
      },
      timeout: PINNED_REQUEST_TIMEOUT_MS,
      lookup: pinnedLookup as unknown as http.RequestOptions['lookup'],
      ...(isHttps ? { servername: serverName, rejectUnauthorized: params.ignoreHttpsErrors !== true } : {}),
    };

    try {
      const req = transport.request(reqOptions, (res) => {
        if (params.headersOnly) {
          finish(null, { status: res.statusCode ?? 502, headers: collectResponseHeaders(res), body: Buffer.alloc(0) });
          res.destroy();
          req.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        res.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_PINNED_RESPONSE_BYTES) {
            req.destroy(new Error(`Pinned response exceeded ${MAX_PINNED_RESPONSE_BYTES} byte limit`));
            return;
          }
          if (proxyBudget) {
            if (proxyBudget.inFlightBytes + buf.length > proxyBudget.maxInFlightBytes) {
              req.destroy(
                new Error(`Pinned proxy aggregate memory budget exceeded (${proxyBudget.maxInFlightBytes} bytes)`)
              );
              return;
            }
            proxyBudget.inFlightBytes += buf.length;
            reservedBytes += buf.length;
          }
          chunks.push(buf);
        });

        res.on('end', () => {
          if (settled) return;
          const respHeaders = collectResponseHeaders(res);
          const finalBody =
            chunks.length === 0
              ? Buffer.alloc(0)
              : chunks.length === 1
                ? chunks[0]!
                : Buffer.concat(chunks, totalBytes);
          chunks.length = 0;
          finish(null, {
            status: res.statusCode ?? 502,
            headers: respHeaders,
            body: finalBody,
          });
        });

        res.on('error', (err) => finish(err));
      });

      req.on('socket', (socket) => {
        const verifyPeer = () => {
          const remote = socket.remoteAddress;
          if (!remote) return;
          if (isCloudMetadataIpOrHost(remote) || (!allowPrivate && isPrivateIp(remote))) {
            socket.destroy(
              new Error(`Network policy violation: connected peer "${remote}" violates browser network policy.`)
            );
          }
        };
        if (socket.remoteAddress) {
          verifyPeer();
        } else {
          socket.once('connect', verifyPeer);
        }
      });

      req.on('timeout', () => {
        req.destroy(new Error(`Pinned browser request timed out after ${PINNED_REQUEST_TIMEOUT_MS}ms`));
      });
      deadlineTimer = setTimeout(() => {
        const err = deadlineError();
        req.destroy(err);
        finish(err);
      }, Math.max(0, deadlineAt - Date.now()));
      req.on('error', (err) => finish(err));

      if (body && body.length > 0 && method !== 'GET' && method !== 'HEAD') {
        req.write(body);
      }
      req.end();
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export interface FulfillPinnedOptions {
  networkPolicy?: BrowserNetworkPolicy;
  readOnlyMode?: boolean;
  /** Optional policy hook invoked on every 3xx redirect hop BEFORE following or refreshing. */
  assertRedirectAllowed?: (nextUrl: URL, nextMethod: string) => void;
  /** Optional per-context aggregate byte & concurrency budget for pinned responses. */
  proxyBudget?: PinnedProxyBudget;
}

async function buildSameSiteSafeCookieHeader(
  route: Route,
  context: BrowserContext,
  targetUrl: URL,
  method: string,
  rawHeaders: Record<string, string>
): Promise<string | undefined> {
  const req = route.request();
  const secFetchSite = (rawHeaders['sec-fetch-site'] ?? '').toLowerCase();
  const isNav = req.isNavigationRequest();
  let isTopLevelNav = false;
  let frameOrigin: string | null = null;
  try {
    const frame = req.frame();
    isTopLevelNav = isNav && frame?.parentFrame() === null;
    const frameUrl = frame?.url();
    if (frameUrl && /^https?:\/\//i.test(frameUrl)) {
      frameOrigin = new URL(frameUrl).origin;
    }
  } catch {
    /* detached frame */
  }

  // Never synthesize cookies on cross-origin subresources (respects credentials:'omit' & CORS)
  if (!isNav && (secFetchSite === 'cross-site' || (frameOrigin !== null && frameOrigin !== targetUrl.origin))) {
    return undefined;
  }

  try {
    const cookies = await context.cookies(targetUrl.href);
    const filtered = cookies.filter((c) => {
      if (c.secure && targetUrl.protocol !== 'https:') return false;
      if (secFetchSite === 'cross-site') {
        if (c.sameSite === 'Strict') return false;
        if (c.sameSite === 'Lax' && !(isTopLevelNav && (method === 'GET' || method === 'HEAD'))) {
          return false;
        }
      }
      return true;
    });
    if (filtered.length > 0) {
      return filtered.map((c) => `${c.name}=${c.value}`).join('; ');
    }
  } catch {
    /* best-effort cookie lookup */
  }
  return undefined;
}

async function executePinnedAcrossRecords(params: {
  validated: ValidatedBrowserTarget;
  method: string;
  headers: Record<string, string>;
  body: Buffer | null;
  proxyBudget?: PinnedProxyBudget;
  ignoreHttpsErrors?: boolean;
  deadlineAt?: number;
  headersOnly?: boolean;
}): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  let lastErr: Error | null = null;
  // One deadline for the whole request across every validated address.
  const deadlineAt = params.deadlineAt ?? Date.now() + PINNED_REQUEST_DEADLINE_MS;
  for (const rec of params.validated.pinnedAddresses) {
    if (lastErr && Date.now() >= deadlineAt) break;
    try {
      return await executePinnedHttpRequest({
        parsedUrl: params.validated.parsed,
        method: params.method,
        headers: params.headers,
        body: params.body,
        pinnedRecord: rec,
        allowPrivate: params.validated.allowPrivate,
        isPrivateIp: params.validated.isPrivateIp,
        proxyBudget: params.proxyBudget,
        ignoreHttpsErrors: params.ignoreHttpsErrors,
        deadlineAt,
        headersOnly: params.headersOnly,
      });
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
    }
  }
  throw lastErr ?? new Error('Pinned request failed across all validated addresses.');
}

/**
 * One DNS-pinned HTTP(S) request outside the browser (e.g. a remote LLM endpoint): the URL is
 * validated against `policy` and the connection is bound to the validated addresses with
 * socket-peer verification, so the host cannot re-resolve between check and connect. Redirects
 * are never followed; certificates are always verified.
 */
export async function pinnedHttpRequest(
  rawUrl: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: Buffer | null;
    policy?: BrowserNetworkPolicy;
    deadlineAt?: number;
    label?: string;
  }
): Promise<{ status: number; headers: Record<string, string>; body: Buffer }> {
  const validated = await resolveAndValidateBrowserTarget(rawUrl, init.policy, init.label ?? 'pinned request');
  if (validated.pinnedAddresses.length === 0) {
    throw new Error(`Network policy violation: ${init.label ?? 'pinned request'} destination did not resolve.`);
  }
  return executePinnedAcrossRecords({
    validated,
    method: init.method,
    headers: init.headers,
    body: init.body ?? null,
    deadlineAt: init.deadlineAt,
  });
}

/** Default absolute deadline for one link probe request. */
export const LINK_PROBE_DEADLINE_MS = 10_000;

export interface PinnedProbeOptions {
  /** Absolute epoch-ms deadline (e.g. the remaining crawl budget); capped at LINK_PROBE_DEADLINE_MS. */
  deadlineAt?: number;
  /** Skip certificate verification (CLI / local contexts with ignoreHTTPSErrors, never strictTls). */
  ignoreHttpsErrors?: boolean;
}

/**
 * Performs a single DNS-pinned HTTP(S) probe (`HEAD` or `GET`, zero auto-redirects)
 * with socket-peer validation for `probeInternalLink`, eliminating TOCTOU DNS rebinding
 * on Playwright `page.request` calls that bypass `context.route`. Resolves from the status line
 * and headers (the body is never read) within an absolute deadline.
 */
export async function probePinnedHttpUrl(
  rawUrl: string,
  method: 'HEAD' | 'GET',
  policy?: BrowserNetworkPolicy,
  cookieHeader?: string,
  options?: PinnedProbeOptions
): Promise<{ status: number; location?: string }> {
  const probeDeadline = Date.now() + LINK_PROBE_DEADLINE_MS;
  const deadlineAt = Math.min(probeDeadline, options?.deadlineAt ?? probeDeadline);
  const validated = await resolveAndValidateBrowserTarget(rawUrl, policy, 'link probe');
  const response = await executePinnedAcrossRecords({
    validated,
    method,
    headers: {
      'user-agent': 'qulib-link-probe/1.0',
      ...(cookieHeader ? { cookie: cookieHeader } : {}),
    },
    body: null,
    deadlineAt,
    headersOnly: true,
    ignoreHttpsErrors: options?.ignoreHttpsErrors === true && policy?.strictTls !== true,
  });
  return {
    status: response.status,
    location: response.headers.location,
  };
}

/**
 * Fulfills an intercepted Playwright route by connecting directly to one of the
 * DNS-validated IP addresses while preserving Host header, TLS SNI, X.509 cert
 * validation, SameSite/CORS-safe cookies, and **pinned redirect enforcement**.
 *
 * Never hands raw `3xx` redirects back to Chromium `Fetch.fulfillRequest` (which
 * would follow `Location` unintercepted via OS DNS, bypassing `context.route`!).
 */
/**
 * Whether the context was created with `ignoreHTTPSErrors: true`. Playwright keeps the creation
 * options on the client-side context object; anything unexpected reads as false (verify).
 */
export function contextIgnoresHttpsErrors(context: BrowserContext): boolean {
  const opts = (context as unknown as { _options?: { ignoreHTTPSErrors?: unknown } })._options;
  return opts?.ignoreHTTPSErrors === true;
}

export async function fulfillViaPinnedAddress(
  route: Route,
  context: BrowserContext,
  validated: ValidatedBrowserTarget,
  options?: FulfillPinnedOptions
): Promise<void> {
  const req = route.request();
  const resourceType = req.resourceType();
  const currentMethod = req.method().toUpperCase();
  const rawHeaders = await req.allHeaders().catch(() => req.headers());
  const currentHeaders: Record<string, string> = {};

  for (const [k, v] of Object.entries(rawHeaders)) {
    const lower = k.toLowerCase();
    if (lower.startsWith(':') || HOP_BY_HOP_HEADERS.has(lower)) continue;
    currentHeaders[lower] = v;
  }

  if (!currentHeaders.cookie) {
    const safeCookieHeader = await buildSameSiteSafeCookieHeader(
      route,
      context,
      validated.parsed,
      currentMethod,
      rawHeaders
    );
    if (safeCookieHeader) {
      currentHeaders.cookie = safeCookieHeader;
    }
  }

  const requestBody = currentMethod !== 'GET' && currentMethod !== 'HEAD' ? req.postDataBuffer() : null;
  const requestBodyBytes = requestBody?.length ?? 0;
  if (requestBodyBytes > MAX_PINNED_REQUEST_BODY_BYTES) {
    throw new Error(
      `Network policy violation: request body of ${requestBodyBytes} bytes exceeds the ${MAX_PINNED_REQUEST_BODY_BYTES} byte pinned proxy limit.`
    );
  }
  // Reserve the body against the per-context aggregate budget BEFORE queueing for a proxy slot,
  // so queued requests cannot hold bodies outside the budget.
  const proxyBudget = options?.proxyBudget;
  if (proxyBudget && requestBodyBytes > 0) {
    if (proxyBudget.inFlightBytes + requestBodyBytes > proxyBudget.maxInFlightBytes) {
      throw new Error(
        `Network policy violation: pinned proxy aggregate memory budget exceeded by a request body (${proxyBudget.maxInFlightBytes} bytes).`
      );
    }
    proxyBudget.inFlightBytes += requestBodyBytes;
  }
  try {
    await followPinnedHops(route, context, validated, currentMethod, currentHeaders, requestBody, resourceType, options);
  } finally {
    if (proxyBudget && requestBodyBytes > 0) {
      proxyBudget.inFlightBytes = Math.max(0, proxyBudget.inFlightBytes - requestBodyBytes);
    }
  }
}

async function followPinnedHops(
  route: Route,
  context: BrowserContext,
  validated: ValidatedBrowserTarget,
  initialMethod: string,
  initialHeaders: Record<string, string>,
  initialBody: Buffer | null,
  resourceType: string,
  options?: FulfillPinnedOptions
): Promise<void> {
  let currentMethod = initialMethod;
  let currentHeaders = initialHeaders;
  let currentBody = initialBody;
  let currentValidated = validated;
  // Chromium used to apply the context's ignoreHTTPSErrors itself; the pinned transport now does,
  // for CLI / local callers only. A strictTls policy (MCP mode) always verifies certificates.
  const ignoreHttpsErrors = options?.networkPolicy?.strictTls !== true && contextIgnoresHttpsErrors(context);

  for (let hop = 0; hop <= MAX_PINNED_REDIRECTS; hop += 1) {
    const response = await executePinnedAcrossRecords({
      validated: currentValidated,
      method: currentMethod,
      headers: currentHeaders,
      body: currentBody,
      proxyBudget: options?.proxyBudget,
      ignoreHttpsErrors,
    });

    if (REDIRECT_STATUSES.has(response.status) && response.headers.location) {
      if (hop >= MAX_PINNED_REDIRECTS) {
        throw new Error(`Pinned browser request exceeded ${MAX_PINNED_REDIRECTS} redirect hops.`);
      }

      const nextUrl = new URL(response.headers.location, currentValidated.parsed.href);
      let nextMethod = currentMethod;
      let nextBody = currentBody;
      if (
        response.status === 303 ||
        ((response.status === 301 || response.status === 302) && currentMethod === 'POST')
      ) {
        nextMethod = 'GET';
        nextBody = null;
      }

      if (
        options?.readOnlyMode &&
        nextMethod !== 'GET' &&
        nextMethod !== 'HEAD' &&
        nextMethod !== 'OPTIONS'
      ) {
        throw new Error(`Read-only redirect violation: refused ${nextMethod} redirect hop.`);
      }

      // Enforce caller policy (e.g. loginFirewall approvedOrigins) + DNS/SSRF policy on the redirect hop
      options?.assertRedirectAllowed?.(nextUrl, nextMethod);
      const nextValidated = await resolveAndValidateBrowserTarget(
        nextUrl.toString(),
        options?.networkPolicy,
        'pinned redirect hop'
      );

      // For top-level document GET redirects, emit a 200 meta-refresh bounce so Chromium:
      // (a) commits any Set-Cookie from the 3xx on the origin,
      // (b) updates page.url() to the destination, and
      // (c) re-enters context.route with full DNS pinning on the follow-up navigation!
      if (resourceType === 'document' && nextMethod === 'GET') {
        const bounceHeaders: Record<string, string> = {
          'content-type': 'text/html; charset=utf-8',
          'x-qulib-pinned-redirect': '1',
          'cache-control': 'no-store',
        };
        if (response.headers['set-cookie']) {
          bounceHeaders['set-cookie'] = response.headers['set-cookie'];
        }
        const safeHref = escapeHtmlAttr(nextValidated.parsed.href);
        await route.fulfill({
          status: 200,
          headers: bounceHeaders,
          body: `<!doctype html><html><head><meta http-equiv="refresh" content="0;url=${safeHref}"></head><body></body></html>`,
        });
        return;
      }

      // Non-document subresources (and 307/308 non-GET hops): follow pinned directly in Node
      const sameOriginHop = nextValidated.parsed.origin === currentValidated.parsed.origin;
      const nextHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(currentHeaders)) {
        if (!sameOriginHop && !CROSS_ORIGIN_REDIRECT_HEADER_ALLOWLIST.has(k)) continue;
        if (nextBody === null && (k === 'content-type' || k === 'content-length')) continue;
        nextHeaders[k] = v;
      }
      currentValidated = nextValidated;
      currentMethod = nextMethod;
      currentBody = nextBody;
      currentHeaders = nextHeaders;
      continue;
    }

    // The response is fulfilled on the ORIGINAL request URL, so the page treats it as coming from
    // that origin. When redirects moved the request to another origin, hand the body over only
    // when that origin's CORS policy would have let the requester read it.
    if (currentValidated.parsed.origin !== validated.parsed.origin) {
      const allowOrigin = (response.headers['access-control-allow-origin'] ?? '').trim();
      const requesterOrigin = requesterOriginOf(route, initialHeaders, validated);
      if (allowOrigin !== '*' && allowOrigin !== requesterOrigin) {
        throw new Error(
          `Network policy violation: cross-origin redirect response from ${currentValidated.parsed.origin} is not CORS-approved for ${requesterOrigin}.`
        );
      }
    }

    await route.fulfill({
      status: response.status,
      headers: response.headers,
      body: response.body,
    });
    return;
  }
}

/** Origin of the document that issued the intercepted request (frame, then Origin header, then the URL). */
function requesterOriginOf(
  route: Route,
  initialHeaders: Record<string, string>,
  validated: ValidatedBrowserTarget
): string {
  try {
    const frameUrl = route.request().frame()?.url();
    if (frameUrl && /^https?:\/\//i.test(frameUrl)) return new URL(frameUrl).origin;
  } catch {
    /* detached frame or service-worker request */
  }
  const originHeader = initialHeaders['origin'];
  if (originHeader && originHeader !== 'null') {
    try {
      return new URL(originHeader).origin;
    } catch {
      /* malformed Origin header */
    }
  }
  return validated.parsed.origin;
}

/**
 * Installs a BrowserContext-wide security & mutation firewall BEFORE any page loads:
 * 1. Blocks non-HTTP(S) navigation/requests (allowing only inline data:/blob: non-document assets).
 * 2. Re-evaluates every navigation, redirect, and subresource hop against `networkPolicy`
 *    and binds non-private hostname requests directly to the validated IP address (eliminating
 *    TOCTOU DNS rebinding between policy lookup and Chromium connect).
 * 3. When `readOnlyMode` is true (default), aborts every non-GET/HEAD/OPTIONS request AND
 *    blocks all WebSockets (`context.routeWebSocket`) from initial page load onward.
 * 4. When `readOnlyMode` is false, validates WebSocket `ws:`/`wss:` destinations against
 *    `networkPolicy` (and requires explicit `allowedWebSocketOrigins` opt-in in MCP mode).
 */
export async function installContextSecurityFirewall(
  context: BrowserContext,
  options: {
    readOnlyMode?: boolean;
    networkPolicy?: BrowserNetworkPolicy;
    onReadOnlyAbort?: (url: string, method: string) => void;
    allowWebSocketOutboundFrames?: boolean;
    proxyBudget?: PinnedProxyBudget;
  }
): Promise<void> {
  const blockedOrigins = new Set<string>();
  const readOnly = options.readOnlyMode !== false;
  const proxyBudget = options.proxyBudget ?? createPinnedProxyBudget();

  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket(/.*/, async (ws) => {
      const wsUrl = ws.url();
      if (readOnly) {
        options.onReadOnlyAbort?.(wsUrl, 'WEBSOCKET');
        await ws.close({ code: 1008, reason: 'WebSockets blocked in readOnlyMode' }).catch(() => {});
        return;
      }

      let parsedWs: URL;
      try {
        parsedWs = new URL(wsUrl);
      } catch {
        await ws.close({ code: 1008, reason: 'Invalid WebSocket URL' }).catch(() => {});
        return;
      }

      if (parsedWs.protocol !== 'ws:' && parsedWs.protocol !== 'wss:') {
        await ws.close({ code: 1008, reason: 'Disallowed WebSocket scheme' }).catch(() => {});
        return;
      }

      const policy = options.networkPolicy;
      if (policy?.requireExplicitWebSocketOptIn) {
        const allowedWs = new Set(policy.allowedWebSocketOrigins ?? []);
        if (!allowedWs.has(parsedWs.origin)) {
          await ws
            .close({ code: 1008, reason: 'WebSocket origin not in QULIB_MCP_ALLOWED_WS_ORIGINS' })
            .catch(() => {});
          return;
        }
      }

      const mappedHttp = `${parsedWs.protocol === 'wss:' ? 'https:' : 'http:'}//${parsedWs.host}${parsedWs.pathname}${parsedWs.search}`;
      let validatedWs: ValidatedBrowserTarget;
      try {
        validatedWs = await resolveAndValidateBrowserTarget(mappedHttp, policy, 'WebSocket destination');
      } catch {
        await ws.close({ code: 1008, reason: 'WebSocket destination blocked by network policy' }).catch(() => {});
        return;
      }

      // Playwright's ws.connectToServer() delegates DNS resolution back to Chromium and cannot
      // be bound to validatedWs.pinnedAddresses. Fail closed whenever DNS-rebinding pinning is
      // required (non-IP hostname with !allowPrivate or pinResolvedDns=true).
      const wsHostNoBrackets = validatedWs.parsed.hostname.replace(/^\[|\]$/g, '');
      const wsNeedsPinning =
        validatedWs.pinnedAddresses.length > 0 &&
        isIP(wsHostNoBrackets) === 0 &&
        (!validatedWs.allowPrivate || policy?.pinResolvedDns === true);
      if (wsNeedsPinning) {
        await ws
          .close({
            code: 1008,
            reason: 'WebSocket blocked: DNS-rebinding IP pinning is required for non-private hostnames',
          })
          .catch(() => {});
        return;
      }

      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (options.allowWebSocketOutboundFrames !== false) {
          server.send(message);
        }
      });
    });
  }

  await context.route('**/*', async (route) => {
    const req = route.request();
    const reqUrl = req.url();
    const method = req.method().toUpperCase();
    const resourceType = req.resourceType();

    if (readOnly && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      options.onReadOnlyAbort?.(reqUrl, method);
      await route.abort('blockedbyclient');
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(reqUrl);
    } catch {
      await route.abort('accessdenied');
      return;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      if (
        (parsed.protocol === 'data:' || parsed.protocol === 'blob:' || parsed.protocol === 'about:') &&
        resourceType !== 'document'
      ) {
        await route.continue();
        return;
      }
      await route.abort('accessdenied');
      return;
    }

    const originKey = parsed.origin;
    if (blockedOrigins.has(originKey)) {
      await route.abort('accessdenied');
      return;
    }

    let validated: ValidatedBrowserTarget;
    try {
      validated = await resolveAndValidateBrowserTarget(reqUrl, options.networkPolicy, 'browser request');
    } catch {
      blockedOrigins.add(originKey);
      await route.abort('accessdenied');
      return;
    }

    // Every http(s) request is fulfilled through the pinned transport, whatever the host kind or
    // private-target policy: IP literals are pinned to the literal itself, hostnames to the
    // addresses validated above. The pinned transport follows redirects itself and re-validates
    // every hop (private targets, cloud metadata, allowedTargetOrigins, read-only methods). On
    // route.continue() Chromium followed a 3xx natively and the hop never met this policy, so an
    // IP-literal page could redirect the browser to loopback, RFC1918 or metadata addresses.
    if (validated.pinnedAddresses.length === 0) {
      await route.abort('namenotresolved');
      return;
    }

    try {
      await fulfillViaPinnedAddress(route, context, validated, {
        networkPolicy: options.networkPolicy,
        readOnlyMode: readOnly,
        proxyBudget,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/Network policy violation|Read-only redirect violation/i.test(msg)) {
        await abortUnlessSettled(route, 'accessdenied');
      } else {
        await abortUnlessSettled(route, 'failed');
      }
    }
  });
}
