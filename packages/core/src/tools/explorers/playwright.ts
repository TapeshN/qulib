import type { BrowserContext, Page, Response as PlaywrightResponse } from '@playwright/test';
import { launchBrowser } from './browser.js';
import { AxeBuilder } from '@axe-core/playwright';
import type { AppExplorer } from './types.js';
import { createAuthenticatedContext } from '../auth/apply.js';
import {
  RouteInventorySchema,
  type RouteInventory,
  type Route,
  type RouteUiSignals,
} from '../../schemas/route-inventory.schema.js';
import type { HarnessConfig } from '../../schemas/config.schema.js';
import type { RunArtifactsOptions } from '../../harness/run-options.js';
import { auditPageLayoutGeometry } from './layout-geometry.js';
import { explorePageStatefulUi } from './stateful-interactions.js';
import { capturePageSemanticElements } from '../scoring/semantic-drift.js';
import {
  assertHttpUrl,
  redactSecretsInText,
  sanitizeHeadersForRetention,
  sanitizeUrlForOutput,
  sanitizeUrlPathname,
} from '../../security/url-safety.js';
import { registerTaintedSecret, shouldTaintStorageEntry } from '../../security/secret-taint.js';
import {
  assertAllowedBrowserTargetUrl,
  contextIgnoresHttpsErrors,
  installContextSecurityFirewall,
  probePinnedHttpUrl,
  resolveAndValidateBrowserTarget,
  type BrowserNetworkPolicy,
} from '../../security/network-policy.js';

function isInternalHref(href: string, baseUrlStr: string): boolean {
  try {
    const u = new URL(href);
    const base = new URL(baseUrlStr);
    // Strict full-origin equality (scheme + exact hostname + exact port)
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin === base.origin;
  } catch {
    return false;
  }
}

function debugMode(): boolean {
  return process.env.QULIB_DEBUG === '1';
}

const HEAD_FALLBACK_STATUSES = new Set([403, 405, 501]);
const MAX_BODY_SNIPPET_CHARS = 8000;
const MAX_SERVER_ERRORS_PER_PAGE = 10;
const MAX_CONSOLE_ERRORS_PER_PAGE = 50;
const MAX_CONSOLE_ERROR_CHARS = 500;
const MAX_LINKS_PER_PAGE = 200;
const MAX_BUTTONS_PER_PAGE = 100;
const MAX_BUTTON_LABEL_CHARS = 200;
const MAX_CRAWL_QUEUE_SIZE = 250;
const MAX_OBSERVED_API_ENDPOINTS_PER_PAGE = 50;
const MAX_ROLE_HINTS_PER_PAGE = 16;
const MAX_FILE_ACCEPTS_PER_PAGE = 20;

const STATIC_ASSET_PATH_RE =
  /^\/(?:_next|__nextjs|static|assets|favicon)\b|\.(?:js|mjs|cjs|css|map|woff2?|ttf|otf|png|jpe?g|gif|webp|svg|ico)$/i;

interface RawDomUiSignals {
  fileAccepts: string[];
  canvasCount: number;
  imgCount: number;
  hasThumbnails: boolean;
  hasZoomControls: boolean;
  hasAnnotationTools: boolean;
  hasStampModal: boolean;
  hasSearchInput: boolean;
  hasSortControl: boolean;
  hasFilterDrawer: boolean;
  mediaStreamsDetected: boolean;
  hasDownloadAll: boolean;
  roleHints: string[];
}

async function captureDomUiSignals(page: Page): Promise<RawDomUiSignals> {
  try {
    const raw = (await page.evaluate(`(() => {
      const fileAccepts = [];
      const fileInputs = document.querySelectorAll('input[type="file"]');
      for (let i = 0; i < fileInputs.length && fileAccepts.length < ${MAX_FILE_ACCEPTS_PER_PAGE}; i++) {
        const acc = (fileInputs[i].getAttribute('accept') || '*/*').trim();
        if (acc && !fileAccepts.includes(acc)) {
          fileAccepts.push(acc.slice(0, 160));
        }
      }

      const canvasCount = document.querySelectorAll('canvas').length;
      const imgCount = document.querySelectorAll('img').length;

      const textOf = (el) => ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('data-testid') || '') + ' ' + (el.getAttribute('title') || '')).replace(/\\s+/g, ' ').trim();
      const controls = Array.from(document.querySelectorAll('button, [role="button"], a, select, [role="combobox"], [role="tab"], input'));
      const controlSummary = controls.slice(0, 250).map(textOf).join(' | ');
      const bodySample = (document.body ? (document.body.innerText || '') : '').replace(/\\s+/g, ' ').slice(0, 4000);

      const hasThumbnails = Boolean(
        document.querySelector('[data-testid*="thumb" i], [aria-label*="thumbnail" i], [class*="thumb" i], [aria-label*="page preview" i]') ||
        /\\bthumbnails?\\b|\\bpage\\s+previews?\\b/i.test(controlSummary)
      );
      const hasZoomControls = Boolean(
        document.querySelector('[data-testid*="zoom" i], [aria-label*="zoom" i]') ||
        /\\bzoom\\s*(?:in|out)\\b|\\bfit\\s+(?:to\\s+)?(?:width|page)\\b/i.test(controlSummary) ||
        /\\b1\\s*\\/\\s*\\d+\\b/.test(bodySample)
      );
      const hasAnnotationTools = Boolean(
        document.querySelector('[data-testid*="annotat" i], [data-testid*="freehand" i], [data-testid*="pen" i], [data-testid*="highlight" i], [aria-label*="annotat" i], [aria-label*="freehand" i], [aria-label*="highlighter" i]') ||
        /\\b(?:annotate|annotation|freehand|pen\\s+tool|highlighter|draw\\s+overlay)\\b/i.test(controlSummary)
      );
      const hasStampModal = Boolean(
        document.querySelector('[data-testid*="stamp" i], [data-testid*="sticker" i], [aria-label*="stamp" i]') ||
        /\\b(?:stamp|apply\\s+stamp|sticker|exhibit\\s+stamp)\\b/i.test(controlSummary + ' ' + bodySample)
      );
      const hasSearchInput = Boolean(
        document.querySelector('input[type="search"], [role="searchbox"], input[placeholder*="search" i], input[aria-label*="search" i], [data-testid*="search" i]')
      );
      const hasSortControl = Boolean(
        document.querySelector('select[aria-label*="sort" i], [data-testid*="sort" i], [aria-label*="sort by" i]') ||
        /\\bsort(?:\\s+by)?\\b|\\border\\s+by\\b/i.test(controlSummary)
      );
      const hasFilterDrawer = Boolean(
        document.querySelector('[data-testid*="filter" i], [aria-label*="filter" i]') ||
        /\\bfilters?\\b/i.test(controlSummary)
      );
      const mediaStreamsDetected = Boolean(
        document.querySelector('video, audio, [data-testid*="prejoin" i], [data-testid*="lobby" i], [aria-label*="microphone" i], [aria-label*="camera" i]') ||
        /\\b(?:ready\\s+to\\s+join|pre-?join|camera\\s+preview|microphone|join\\s+session|join\\s+room)\\b/i.test(controlSummary + ' ' + bodySample)
      );
      const hasDownloadAll = Boolean(
        document.querySelector('[data-testid*="download-all" i], [data-testid*="download_all" i], [aria-label*="download all" i]') ||
        /\\bdownload\\s+all\\b/i.test(controlSummary + ' ' + bodySample)
      );

      const roleRe = /\\b(?:admin|administrator|owner|manager|member|viewer|editor|reviewer|counsel|host|participant|guest|operator|auditor|billing|developer|lead|staff|moderator|supervisor)\\b/i;
      const roleHints = [];
      const roleNodes = document.querySelectorAll('[data-testid*="role" i], [aria-label*="role" i], header [data-testid*="badge" i], nav a, [role="navigation"] a, h1, h2');
      for (let i = 0; i < roleNodes.length && roleHints.length < ${MAX_ROLE_HINTS_PER_PAGE}; i++) {
        const rawTxt = (roleNodes[i].innerText || roleNodes[i].textContent || roleNodes[i].getAttribute('aria-label') || '').replace(/\\s+/g, ' ').trim();
        if (!rawTxt || rawTxt.length > 64 || rawTxt.includes('@')) continue;
        const explicitRoleAttr = /role/i.test((roleNodes[i].getAttribute('data-testid') || '') + ' ' + (roleNodes[i].getAttribute('aria-label') || ''));
        if (explicitRoleAttr || roleRe.test(rawTxt)) {
          if (!roleHints.includes(rawTxt)) roleHints.push(rawTxt);
        }
      }

      return {
        fileAccepts,
        canvasCount,
        imgCount,
        hasThumbnails,
        hasZoomControls,
        hasAnnotationTools,
        hasStampModal,
        hasSearchInput,
        hasSortControl,
        hasFilterDrawer,
        mediaStreamsDetected,
        hasDownloadAll,
        roleHints,
      };
    })()`)) as RawDomUiSignals;
    return raw;
  } catch {
    return {
      fileAccepts: [],
      canvasCount: 0,
      imgCount: 0,
      hasThumbnails: false,
      hasZoomControls: false,
      hasAnnotationTools: false,
      hasStampModal: false,
      hasSearchInput: false,
      hasSortControl: false,
      hasFilterDrawer: false,
      mediaStreamsDetected: false,
      hasDownloadAll: false,
      roleHints: [],
    };
  }
}

function mergeUiSignals(
  first: RawDomUiSignals,
  second: RawDomUiSignals | null,
  apiEndpoints: readonly string[]
): RouteUiSignals {
  const fileAccepts = [
    ...new Set([...first.fileAccepts, ...(second?.fileAccepts ?? [])]),
  ]
    .map((a) => redactSecretsInText(a).slice(0, 160))
    .slice(0, MAX_FILE_ACCEPTS_PER_PAGE);

  const roleHints = [...new Set([...first.roleHints, ...(second?.roleHints ?? [])])]
    .map((h) => redactSecretsInText(h).trim().slice(0, 64))
    .filter((h) => h.length > 0 && !h.includes('@'))
    .slice(0, MAX_ROLE_HINTS_PER_PAGE);

  return {
    fileAccepts,
    canvasCount: Math.max(first.canvasCount, second?.canvasCount ?? 0),
    imgCount: Math.max(first.imgCount, second?.imgCount ?? 0),
    hasThumbnails: first.hasThumbnails || Boolean(second?.hasThumbnails),
    hasZoomControls: first.hasZoomControls || Boolean(second?.hasZoomControls),
    hasAnnotationTools: first.hasAnnotationTools || Boolean(second?.hasAnnotationTools),
    hasStampModal: first.hasStampModal || Boolean(second?.hasStampModal),
    hasSearchInput: first.hasSearchInput || Boolean(second?.hasSearchInput),
    hasSortControl: first.hasSortControl || Boolean(second?.hasSortControl),
    hasFilterDrawer: first.hasFilterDrawer || Boolean(second?.hasFilterDrawer),
    mediaStreamsDetected: first.mediaStreamsDetected || Boolean(second?.mediaStreamsDetected),
    hasDownloadAll: first.hasDownloadAll || Boolean(second?.hasDownloadAll),
    apiEndpoints: [...apiEndpoints].slice(0, MAX_OBSERVED_API_ENDPOINTS_PER_PAGE),
    roleHints,
  };
}

interface LinkProbeOutcome {
  broken: boolean;
  status: number | null;
  reason?: string;
}

const MAX_LINK_PROBE_REDIRECT_HOPS = 3;

async function probeInternalLink(
  page: Page,
  link: string,
  baseUrl: string,
  networkPolicy: BrowserNetworkPolicy | undefined,
  cache: Map<string, LinkProbeOutcome>,
  crawlDeadlineAt: number
): Promise<LinkProbeOutcome> {
  const cached = cache.get(link);
  if (cached) return cached;

  try {
    let currentUrl = link;
    let status = 0;

    for (let hop = 0; hop <= MAX_LINK_PROBE_REDIRECT_HOPS; hop++) {
      const validated = await resolveAndValidateBrowserTarget(currentUrl, networkPolicy, 'link probe');
      if (validated.pinnedAddresses.length === 0) {
        throw new Error('link probe destination did not resolve');
      }

      // Every probe (hostname or IP literal, any private-target policy) goes through the pinned
      // transport: it is bound to the validated addresses, never reads a body, and carries an
      // absolute deadline capped by the remaining crawl budget.
      let cookieHeader: string | undefined;
      try {
        const cookies = await page.context().cookies(currentUrl);
        const matching = cookies.filter((c) => !c.secure || validated.parsed.protocol === 'https:');
        if (matching.length > 0) {
          cookieHeader = matching.map((c) => `${c.name}=${c.value}`).join('; ');
        }
      } catch {
        /* best-effort */
      }
      const probeOptions = {
        deadlineAt: crawlDeadlineAt,
        ignoreHttpsErrors: contextIgnoresHttpsErrors(page.context()),
      };
      let pinnedRes = await probePinnedHttpUrl(currentUrl, 'HEAD', networkPolicy, cookieHeader, probeOptions);
      if (HEAD_FALLBACK_STATUSES.has(pinnedRes.status)) {
        pinnedRes = await probePinnedHttpUrl(currentUrl, 'GET', networkPolicy, cookieHeader, probeOptions);
      }
      status = pinnedRes.status;
      const location: string | undefined = pinnedRes.location;

      if (status >= 300 && status < 400) {
        if (!location) break;
        const nextUrl = new URL(location, currentUrl).toString();
        // Validate redirect destination BEFORE deciding whether to follow or stop;
        // any redirect targeting cloud metadata, non-HTTP(S), or disallowed private hosts throws here.
        await assertAllowedBrowserTargetUrl(nextUrl, networkPolicy, 'link probe redirect');
        if (!isInternalHref(nextUrl, baseUrl)) {
          // Validated external redirect — do not issue cross-origin probe traffic.
          const externalRedirectOutcome: LinkProbeOutcome = { broken: false, status };
          cache.set(link, externalRedirectOutcome);
          return externalRedirectOutcome;
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }

    const outcome: LinkProbeOutcome = {
      broken: status >= 400,
      status,
    };
    cache.set(link, outcome);
    return outcome;
  } catch (err) {
    const safeReason = redactSecretsInText(err instanceof Error ? err.message : String(err)).slice(0, 200);
    const outcome: LinkProbeOutcome = {
      broken: true,
      status: null,
      reason: safeReason,
    };
    cache.set(link, outcome);
    return outcome;
  }
}

async function settlePageForSpa(page: Page, timeoutMs: number): Promise<void> {
  const settleBudgetMs = Math.min(1500, Math.max(250, Math.floor(timeoutMs / 12)));
  try {
    await page.waitForLoadState('networkidle', { timeout: settleBudgetMs });
  } catch {
    // Expected for apps with long-polling, SSE, or analytics heartbeats — proceed cleanly.
  }
}

export class PlaywrightExplorer implements AppExplorer {
  async explore(baseUrl: string, config: HarnessConfig, artifacts?: RunArtifactsOptions): Promise<RouteInventory> {
    await assertAllowedBrowserTargetUrl(baseUrl, config.networkPolicy, 'baseUrl');
    const safeBaseUrl = sanitizeUrlForOutput(baseUrl);
    const progress = artifacts?.progressLog;
    const browser = await launchBrowser({
      enableFakeMediaStream: config.enableFakeMediaStream === true,
    });

    let context: BrowserContext;
    try {
      context = await createAuthenticatedContext(
        browser,
        config.auth,
        config.timeoutMs,
        baseUrl,
        config.networkPolicy
      );
      // Install context-wide destination & readOnlyMode mutation firewall BEFORE any crawl page loads
      await installContextSecurityFirewall(context, {
        readOnlyMode: config.readOnlyMode,
        networkPolicy: config.networkPolicy,
      });
    } catch (err) {
      await browser.close();
      throw new Error(
        `Authentication failed: ${redactSecretsInText(String(err))}. Check your auth config and credentials.`
      );
    }

    if (config.auth) {
      if (config.auth.type === 'form-login') {
        registerTaintedSecret(config.auth.credentials.password, { priority: 'high', bypassHeuristics: true });
      }
      try {
        const activeCookies = await context.cookies();
        for (const c of activeCookies) {
          if (c.value && shouldTaintStorageEntry(c.name, c.value)) {
            registerTaintedSecret(c.value, { priority: 'high', bypassHeuristics: true });
          }
        }
      } catch {
        /* best-effort taint registration */
      }
      const authMode = config.auth.type;
      progress?.info(`Authenticated context initialized (mode=${authMode})`);
      if (!progress) {
        process.stderr.write(`[qulib] authenticated context initialized (mode=${authMode})\n`);
      }
    }

    const isAuthenticatedScan = Boolean(config.auth);
    const shouldRetainAuthenticatedConsole =
      !isAuthenticatedScan || config.retainRawAuthenticatedConsole === true;

    const visited = new Set<string>();
    const linkProbeCache = new Map<string, LinkProbeOutcome>();
    const queue: Array<{ rawUrl: string; safeUrl: string }> = [
      { rawUrl: baseUrl, safeUrl: safeBaseUrl },
    ];
    if (config.priorityPaths && config.priorityPaths.length > 0) {
      for (const rawPath of config.priorityPaths) {
        if (!rawPath || rawPath.includes('[') || rawPath.includes(':')) continue;
        try {
          const seededUrl = new URL(rawPath.startsWith('/') ? rawPath : `/${rawPath}`, baseUrl);
          // '//host/x' and '/\\host/x' resolve to another origin; a route path never may.
          if (!isInternalHref(seededUrl.href, baseUrl)) continue;
          const seeded = seededUrl.toString().split('?')[0]!.split('#')[0]!;
          const seededSafe = sanitizeUrlForOutput(seeded);
          if (!queue.some((q) => q.safeUrl === seededSafe) && queue.length < MAX_CRAWL_QUEUE_SIZE) {
            queue.push({ rawUrl: seeded, safeUrl: seededSafe });
          }
        } catch {
          // Ignore malformed priorityPath
        }
      }
    }
    const routes: Route[] = [];
    let budgetExceeded = false;
    const scanStartedAt = Date.now();
    const maxTotalScanMs = Math.min(
      Math.max(config.timeoutMs * Math.max(2, config.maxPagesToScan), 30_000),
      180_000
    );
    const crawlDeadlineAt = scanStartedAt + maxTotalScanMs;

    try {
      while (queue.length > 0) {
        if (visited.size >= config.maxPagesToScan || Date.now() - scanStartedAt > maxTotalScanMs) {
          budgetExceeded = queue.length > 0;
          break;
        }

        const nextEntry = queue.shift();
        if (!nextEntry) {
          continue;
        }
        const url = nextEntry.rawUrl;
        assertHttpUrl(url, 'crawl route url');
        // The authenticated context only ever navigates the exact target origin.
        if (!isInternalHref(url, baseUrl)) continue;

        const normalized = sanitizeUrlForOutput(url.split('?')[0]!.split('#')[0]!);
        if (visited.has(normalized)) continue;
        visited.add(normalized);

        const page = await context.newPage();
        const consoleErrors: string[] = [];
        const recordedServerErrors = new Set<string>();
        const observedApiEndpoints = new Set<string>();

        page.on('request', (req) => {
          try {
            if (observedApiEndpoints.size >= MAX_OBSERVED_API_ENDPOINTS_PER_PAGE) return;
            const rt = req.resourceType();
            if (rt !== 'xhr' && rt !== 'fetch') return;
            const reqUrl = req.url();
            if (!isInternalHref(reqUrl, baseUrl)) return;
            const parsedReq = new URL(reqUrl);
            const rawPathname = parsedReq.pathname || '/';
            if (STATIC_ASSET_PATH_RE.test(rawPathname)) return;
            const cleanPath = sanitizeUrlPathname(rawPathname);
            const method = req.method().toUpperCase();
            observedApiEndpoints.add(`${method} ${cleanPath}`);
          } catch {
            // Ignore malformed auxiliary request URLs.
          }
        });
        const pushBoundedConsoleError = (rawMsg: string, isTargetControlled = true): void => {
          if (consoleErrors.length >= MAX_CONSOLE_ERRORS_PER_PAGE) return;
          if (isTargetControlled && !shouldRetainAuthenticatedConsole) {
            consoleErrors.push('[redacted authenticated console error]');
            return;
          }
          consoleErrors.push(redactSecretsInText(rawMsg).slice(0, MAX_CONSOLE_ERROR_CHARS));
        };

        page.on('console', (msg) => {
          if (msg.type() === 'error') {
            const text = msg.text();
            // Do not penalize the target application for Qulib's own readOnlyMode request aborts
            if (config.readOnlyMode && /ERR_BLOCKED_BY_CLIENT/i.test(text)) {
              return;
            }
            pushBoundedConsoleError(text, true);
          }
        });

        page.on('pageerror', (err) => {
          pushBoundedConsoleError(`Uncaught exception: ${err.message || String(err)}`, true);
        });

        let latestDocumentResponse: PlaywrightResponse | null = null;
        page.on('response', (res) => {
          try {
            if (
              res.request().isNavigationRequest() &&
              res.frame() === page.mainFrame() &&
              res.headers()['x-qulib-pinned-redirect'] !== '1'
            ) {
              latestDocumentResponse = res;
            }
            const status = res.status();
            if (status < 500 || recordedServerErrors.size >= MAX_SERVER_ERRORS_PER_PAGE) return;
            const resUrl = res.url();
            if (!isInternalHref(resUrl, baseUrl)) return;
            const resourceType = res.request().resourceType();
            if (resourceType !== 'xhr' && resourceType !== 'fetch' && resourceType !== 'document') {
              return;
            }
            const resPath = sanitizeUrlPathname(new URL(resUrl).pathname || '/');
            const label = `HTTP ${status} (${resourceType}): ${resPath}`;
            if (!recordedServerErrors.has(label)) {
              recordedServerErrors.add(label);
              pushBoundedConsoleError(label, false);
            }
          } catch {
            // Ignore malformed URLs on auxiliary responses.
          }
        });

        try {
          const navResponse = await page.goto(url, {
            timeout: config.timeoutMs,
            waitUntil: 'domcontentloaded',
          });
          let effectiveNavResponse: PlaywrightResponse | null = navResponse;
          if (navResponse?.headers()['x-qulib-pinned-redirect'] === '1') {
            if (latestDocumentResponse) {
              effectiveNavResponse = latestDocumentResponse;
            } else {
              try {
                effectiveNavResponse = await page.waitForResponse(
                  (r) =>
                    r.request().isNavigationRequest() &&
                    r.frame() === page.mainFrame() &&
                    r.headers()['x-qulib-pinned-redirect'] !== '1',
                  { timeout: Math.min(config.timeoutMs, 5000) }
                );
              } catch {
                effectiveNavResponse = latestDocumentResponse ?? navResponse;
              }
            }
            await page.waitForLoadState('domcontentloaded', { timeout: Math.min(config.timeoutMs, 5000) }).catch(() => {});
          }
          await settlePageForSpa(page, config.timeoutMs);

          // Register sensitive session cookies/storage into taint on BOTH authenticated and anonymous crawls
          try {
            const latestCookies = await context.cookies();
            for (const c of latestCookies) {
              if (c.value && shouldTaintStorageEntry(c.name, c.value)) {
                registerTaintedSecret(c.value, { priority: 'high', bypassHeuristics: isAuthenticatedScan });
              }
            }
            const storageEntries = (await page
              .evaluate(`(() => {
                const entries = [];
                try {
                  for (let i = 0; i < Math.min(localStorage.length, 64); i++) {
                    const k = localStorage.key(i);
                    if (k) {
                      const v = localStorage.getItem(k);
                      if (v && v.length >= 3 && v.length <= 2048) entries.push([k, v]);
                    }
                  }
                } catch {}
                return entries;
              })()`)
              .catch(() => [])) as Array<[string, string]>;
            for (const [k, v] of storageEntries) {
              if (shouldTaintStorageEntry(k, v)) {
                registerTaintedSecret(v, { priority: 'high', bypassHeuristics: isAuthenticatedScan });
              }
            }
          } catch {
            /* best-effort taint registration */
          }

          const httpStatus = effectiveNavResponse?.status() ?? 0;
          const headers = sanitizeHeadersForRetention(
            effectiveNavResponse ? effectiveNavResponse.headers() : undefined
          );
          const shouldRetainBodySnippet =
            !config.auth || config.retainRawAuthenticatedBody === true;
          let bodySnippet: string | undefined;
          if (shouldRetainBodySnippet) {
            const rawSnippet = (await page.evaluate(
              `(document.documentElement ? document.documentElement.outerHTML : '').slice(0, ${MAX_BODY_SNIPPET_CHARS})`
            )) as string;
            bodySnippet = rawSnippet ? redactSecretsInText(rawSnippet) : undefined;
          }

          if (debugMode()) {
            const domLen = await page.evaluate(
              'document.documentElement ? document.documentElement.outerHTML.length : 0'
            );
            progress?.debug(`page HTML charLength=${String(domLen)} url=${normalized}`);
          }

          const pageTitle = redactSecretsInText((await page.title()).slice(0, 500));
          const formCount = await page.locator('form').count();
          const buttonLabels = (await page.evaluate(`(() => {
            const out = [];
            const btns = document.querySelectorAll('button');
            for (let i = 0; i < btns.length && out.length < ${MAX_BUTTONS_PER_PAGE}; i++) {
              const txt = (btns[i].innerText || btns[i].textContent || '').replace(/\\s+/g, ' ').trim();
              if (txt) out.push(txt.slice(0, ${MAX_BUTTON_LABEL_CHARS}));
            }
            return out;
          })()`)) as string[];

          const hrefs = (await page.evaluate(`(() => {
            const out = [];
            const anchors = document.querySelectorAll('a[href]');
            for (let i = 0; i < anchors.length && out.length < ${MAX_LINKS_PER_PAGE}; i++) {
              const h = anchors[i].href;
              if (h && h.length <= 2048) out.push(h);
            }
            return out;
          })()`)) as string[];

          const rawToSafeInternal = new Map<string, string>();
          for (const href of hrefs) {
            if (!isInternalHref(href, baseUrl)) continue;
            const stripped = href.split('?')[0]!.split('#')[0]!;
            const safeHref = sanitizeUrlForOutput(stripped);
            if (safeHref === '[redacted-non-url]') continue;
            if (!rawToSafeInternal.has(safeHref) && rawToSafeInternal.size < MAX_LINKS_PER_PAGE) {
              rawToSafeInternal.set(safeHref, stripped);
            }
          }

          const uniqueInternal = [...rawToSafeInternal.keys()];

          for (const [safeLink, rawLink] of rawToSafeInternal.entries()) {
            if (!visited.has(safeLink) && !queue.some((q) => q.safeUrl === safeLink)) {
              if (queue.length >= MAX_CRAWL_QUEUE_SIZE) {
                budgetExceeded = true;
                break;
              }
              queue.push({ rawUrl: rawLink, safeUrl: safeLink });
            }
          }

          // Mark already-visited 2xx/3xx pages in cache to avoid redundant network probes.
          if (httpStatus >= 200 && httpStatus < 400) {
            linkProbeCache.set(normalized, { broken: false, status: httpStatus });
          }

          const brokenLinks: Route['brokenLinks'] = [];
          for (const safeLink of uniqueInternal.slice(0, 20)) {
            // The crawl deadline bounds link probing too, not just the top of the page loop.
            if (Date.now() >= crawlDeadlineAt) {
              budgetExceeded = true;
              break;
            }
            const rawLink = rawToSafeInternal.get(safeLink) ?? safeLink;
            const probe = await probeInternalLink(
              page,
              rawLink,
              baseUrl,
              config.networkPolicy,
              linkProbeCache,
              crawlDeadlineAt
            );
            if (probe.broken) {
              brokenLinks.push({
                url: safeLink,
                status: probe.status,
                ...(probe.reason ? { reason: redactSecretsInText(probe.reason) } : {}),
              });
            }
          }

          let a11yViolations: Route['a11yViolations'] = [];
          try {
            const axeResults = await new AxeBuilder({ page })
              .withTags(['wcag2a', 'wcag2aa'])
              .analyze();
            if (debugMode()) {
              const ruleIds = axeResults.violations.map((v) => v.id).join(',');
              progress?.debug(
                `axe violations summary count=${axeResults.violations.length} rules=[${ruleIds}]`
              );
            }
            a11yViolations = axeResults.violations.map((v) => ({
              id: v.id,
              impact: v.impact ?? 'unknown',
              helpUrl: v.helpUrl,
              nodeCount: v.nodes.length,
            }));
          } catch (err) {
            pushBoundedConsoleError(`axe-core failure: ${String(err)}`, false);
          }

          const path = sanitizeUrlPathname(new URL(url).pathname || '/');
          const isHealthyDoc = httpStatus >= 200 && httpStatus < 400;

          const semanticElements = isHealthyDoc ? await capturePageSemanticElements(page) : [];
          const initialDomSignals = isHealthyDoc ? await captureDomUiSignals(page) : null;
          const layoutViolations =
            isHealthyDoc && config.checkLayoutGeometry !== false
              ? await auditPageLayoutGeometry(page)
              : [];

          let interactionsExercised = 0;
          let noOpControls: NonNullable<Route['noOpControls']> = [];
          let postInteractionDomSignals: RawDomUiSignals | null = null;
          if (isHealthyDoc && config.exploreStatefulUi !== false) {
            const stateful = await explorePageStatefulUi(page, {
              maxInteractions: config.maxInteractionsPerPage ?? 5,
              readOnlyMode: config.readOnlyMode,
              authenticated: isAuthenticatedScan,
            });
            interactionsExercised = stateful.interactionsExercised;
            noOpControls = stateful.noOpControls;
            postInteractionDomSignals = await captureDomUiSignals(page);

            for (const rawHref of stateful.discoveredLinks) {
              if (!isInternalHref(rawHref, baseUrl)) continue;
              const stripped = rawHref.split('?')[0]!.split('#')[0]!;
              const cleanLink = sanitizeUrlForOutput(stripped);
              if (cleanLink === '[redacted-non-url]') continue;
              if (!uniqueInternal.includes(cleanLink) && uniqueInternal.length < MAX_LINKS_PER_PAGE) {
                uniqueInternal.push(cleanLink);
              }
              if (
                !visited.has(cleanLink) &&
                !queue.some((q) => q.safeUrl === cleanLink) &&
                queue.length < MAX_CRAWL_QUEUE_SIZE
              ) {
                queue.push({ rawUrl: stripped, safeUrl: cleanLink });
              }
            }

            const existingIds = new Set(a11yViolations.map((v) => v.id));
            for (const extra of stateful.additionalA11yViolations) {
              if (!existingIds.has(extra.id)) {
                existingIds.add(extra.id);
                a11yViolations.push(extra);
              }
            }
          }

          progress?.info(
            `Crawled ${normalized} status=${httpStatus} a11yViolations=${a11yViolations.length} layoutViolations=${layoutViolations.length} interactions=${interactionsExercised}`
          );

          const uiSignals = initialDomSignals
            ? mergeUiSignals(initialDomSignals, postInteractionDomSignals, [...observedApiEndpoints])
            : undefined;

          routes.push({
            path,
            pageTitle,
            links: uniqueInternal,
            formCount,
            buttonLabels: buttonLabels.map((b) => redactSecretsInText(b.trim())).filter(Boolean),
            consoleErrors,
            brokenLinks,
            a11yViolations,
            statusCode: httpStatus,
            ...(headers ? { headers } : {}),
            ...(bodySnippet ? { bodySnippet } : {}),
            ...(layoutViolations.length > 0 ? { layoutViolations } : {}),
            ...(interactionsExercised > 0 ? { interactionsExercised } : {}),
            ...(noOpControls.length > 0 ? { noOpControls } : {}),
            ...(semanticElements.length > 0 ? { semanticElements } : {}),
            ...(uiSignals ? { uiSignals } : {}),
          });
        } catch (err) {
          const path = (() => {
            try {
              return sanitizeUrlPathname(new URL(url).pathname || '/');
            } catch {
              return '/';
            }
          })();
          const safeErr = redactSecretsInText(String(err)).slice(0, 200);
          progress?.info(`Crawled ${normalized} status=error a11yViolations=0 err=${safeErr.slice(0, 120)}`);
          routes.push({
            path,
            pageTitle: '',
            links: [],
            formCount: 0,
            buttonLabels: [],
            consoleErrors: [`Navigation error: ${safeErr}`],
            brokenLinks: [],
            a11yViolations: [],
          });
        } finally {
          await page.close();
        }
      }
    } finally {
      await context.close();
      await browser.close();
    }

    return RouteInventorySchema.parse({
      scannedAt: new Date().toISOString(),
      baseUrl: safeBaseUrl,
      routes,
      pagesSkipped: budgetExceeded ? queue.length : 0,
      budgetExceeded,
    });
  }
}
