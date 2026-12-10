import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import type { BrowserContext } from '@playwright/test';
import { assertHttpUrl } from './url-safety.js';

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
   * (allowlisted origins may include local/staging origins explicitly approved by the operator).
   */
  allowedTargetOrigins?: string[];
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

export function buildMcpBrowserNetworkPolicy(env: NodeJS.ProcessEnv = process.env): BrowserNetworkPolicy {
  return {
    allowPrivateTargets: env.QULIB_MCP_ALLOW_PRIVATE_TARGETS === '1',
    allowedTargetOrigins: parseAllowedOriginsEnv(env.QULIB_ALLOWED_TARGET_ORIGINS),
  };
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => (/^\d+$/.test(p) ? Number(p) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums as [number, number, number, number];
}

export function isCloudMetadataIpOrHost(hostOrIp: string): boolean {
  const clean = hostOrIp.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (CLOUD_METADATA_HOSTS.has(clean)) return true;
  const v4 = parseIpv4Octets(clean);
  if (v4) {
    const [a, b, c, d] = v4;
    if (a === 169 && b === 254 && c === 169 && d === 254) return true;
    if (a === 169 && b === 254 && c === 170 && d === 2) return true;
    if (a === 168 && b === 63 && c === 129 && d === 16) return true;
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  }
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
    // IPv4-mapped ::ffff:169.254.169.254, ::ffff:169.254.170.2, ::ffff:168.63.129.16, ::ffff:100.100.100.200
    if (v6[0] === 0 && v6[1] === 0 && v6[2] === 0 && v6[3] === 0 && v6[4] === 0 && v6[5] === 0xffff) {
      if (v6[6] === 0xa9fe && v6[7] === 0xa9fe) return true;
      if (v6[6] === 0xa9fe && v6[7] === 0xaa02) return true;
      if (v6[6] === 0xa83f && v6[7] === 0x8110) return true;
      if (v6[6] === 0x6464 && v6[7] === 0x64c8) return true;
    }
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
 * Enforces HTTP(S) scheme, unconditional cloud-metadata blocking, optional operator
 * origin allowlist, and DNS/IP private-network SSRF rejection.
 */
export async function assertAllowedBrowserTargetUrl(
  rawUrl: string,
  policy?: BrowserNetworkPolicy,
  label = 'target URL'
): Promise<URL> {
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

  // If the operator explicitly allowlisted this exact origin, allow it (except cloud metadata above).
  if (allowedOrigins && allowedOrigins.has(parsed.origin)) {
    return parsed;
  }

  const allowPrivate =
    policy?.allowPrivateTargets !== undefined
      ? policy.allowPrivateTargets
      : process.env.QULIB_BLOCK_PRIVATE_TARGETS !== '1';

  if (!allowPrivate) {
    if (isLocalHostname(host)) {
      throw new Error(
        `Network policy violation: private/loopback hostname "${host}" is blocked by browser network policy. ` +
          `Configure QULIB_ALLOWED_TARGET_ORIGINS or QULIB_MCP_ALLOW_PRIVATE_TARGETS=1 if local scanning is intended.`
      );
    }
    if (isIP(host) !== 0) {
      if (isPrivateOrReservedIp(host)) {
        throw new Error(
          `Network policy violation: private or reserved IP "${host}" is blocked by browser network policy.`
        );
      }
      return parsed;
    }

    let records: Array<{ address: string; family: number }>;
    try {
      records = await lookup(host, { all: true, verbatim: true });
    } catch (err) {
      throw new Error(
        `Network policy violation: DNS lookup failed for "${host}" (${err instanceof Error ? err.message : String(err)}).`
      );
    }
    if (!records || records.length === 0) {
      throw new Error(`Network policy violation: DNS returned zero addresses for "${host}".`);
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        throw new Error(
          `Network policy violation: "${host}" resolved to private or reserved address "${rec.address}".`
        );
      }
    }
  }

  return parsed;
}

/**
 * Installs a BrowserContext-wide security & mutation firewall BEFORE any page loads:
 * 1. Blocks non-HTTP(S) navigation/requests (allowing only inline data:/blob: non-document assets).
 * 2. Re-evaluates every navigation, redirect, and subresource hop against `networkPolicy`
 *    (preventing open-redirect / DNS-rebinding pivots to cloud metadata or internal services).
 * 3. When `readOnlyMode` is true, aborts every non-GET/HEAD/OPTIONS request from initial page load onward.
 */
export async function installContextSecurityFirewall(
  context: BrowserContext,
  options: {
    readOnlyMode?: boolean;
    networkPolicy?: BrowserNetworkPolicy;
    onReadOnlyAbort?: (url: string, method: string) => void;
  }
): Promise<void> {
  const blockedOrigins = new Set<string>();

  await context.route('**/*', async (route) => {
    const req = route.request();
    const reqUrl = req.url();
    const method = req.method().toUpperCase();
    const resourceType = req.resourceType();

    if (options.readOnlyMode && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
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

    // Re-evaluate destination policy on every request (do not cache positive DNS approvals)
    // so TTL=0 DNS rebinding on subsequent fetch/XHR/navigation calls cannot bypass checks.
    try {
      await assertAllowedBrowserTargetUrl(reqUrl, options.networkPolicy, 'browser request');
    } catch {
      blockedOrigins.add(originKey);
      await route.abort('accessdenied');
      return;
    }

    await route.continue();
  });
}
