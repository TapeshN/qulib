import type { BrowserContext, Page } from '@playwright/test';
import { launchBrowser } from './browser.js';
import { AxeBuilder } from '@axe-core/playwright';
import type { AppExplorer } from './types.js';
import { createAuthenticatedContext } from '../auth/apply.js';
import { RouteInventorySchema, type RouteInventory, type Route } from '../../schemas/route-inventory.schema.js';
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
} from '../../security/url-safety.js';
import {
  assertAllowedBrowserTargetUrl,
  installContextSecurityFirewall,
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
  networkPolicy: HarnessConfig['networkPolicy'],
  cache: Map<string, LinkProbeOutcome>
): Promise<LinkProbeOutcome> {
  const cached = cache.get(link);
  if (cached) return cached;

  try {
    let currentUrl = link;
    let status = 0;

    for (let hop = 0; hop <= MAX_LINK_PROBE_REDIRECT_HOPS; hop++) {
      await assertAllowedBrowserTargetUrl(currentUrl, networkPolicy, 'link probe');
      let response = await page.request.head(currentUrl, { timeout: 5000, maxRedirects: 0 });
      if (HEAD_FALLBACK_STATUSES.has(response.status())) {
        response = await page.request.get(currentUrl, { timeout: 5000, maxRedirects: 0 });
      }
      status = response.status();

      if (status >= 300 && status < 400) {
        const location = response.headers()['location'];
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
    const browser = await launchBrowser();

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
      const authMode = config.auth.type;
      progress?.info(`Authenticated context initialized (mode=${authMode})`);
      if (!progress) {
        process.stderr.write(`[qulib] authenticated context initialized (mode=${authMode})\n`);
      }
    }

    const visited = new Set<string>();
    const linkProbeCache = new Map<string, LinkProbeOutcome>();
    const queue: string[] = [baseUrl];
    if (config.priorityPaths && config.priorityPaths.length > 0) {
      for (const rawPath of config.priorityPaths) {
        if (!rawPath || rawPath.includes('[') || rawPath.includes(':')) continue;
        try {
          const seeded = new URL(rawPath.startsWith('/') ? rawPath : `/${rawPath}`, baseUrl)
            .toString()
            .split('?')[0]!
            .split('#')[0]!;
          if (!queue.includes(seeded) && queue.length < MAX_CRAWL_QUEUE_SIZE) {
            queue.push(seeded);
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

    try {
      while (queue.length > 0) {
        if (visited.size >= config.maxPagesToScan || Date.now() - scanStartedAt > maxTotalScanMs) {
          budgetExceeded = queue.length > 0;
          break;
        }

        const url = queue.shift();
        if (!url) {
          continue;
        }
        assertHttpUrl(url, 'crawl route url');

        const normalized = sanitizeUrlForOutput(url.split('?')[0]!.split('#')[0]!);
        if (visited.has(normalized)) continue;
        visited.add(normalized);

        const page = await context.newPage();
        const consoleErrors: string[] = [];
        const recordedServerErrors = new Set<string>();
        const pushBoundedConsoleError = (rawMsg: string): void => {
          if (consoleErrors.length >= MAX_CONSOLE_ERRORS_PER_PAGE) return;
          consoleErrors.push(redactSecretsInText(rawMsg).slice(0, MAX_CONSOLE_ERROR_CHARS));
        };

        page.on('console', (msg) => {
          if (msg.type() === 'error') {
            const text = msg.text();
            // Do not penalize the target application for Qulib's own readOnlyMode request aborts
            if (config.readOnlyMode && /ERR_BLOCKED_BY_CLIENT/i.test(text)) {
              return;
            }
            pushBoundedConsoleError(text);
          }
        });

        page.on('pageerror', (err) => {
          pushBoundedConsoleError(`Uncaught exception: ${err.message || String(err)}`);
        });

        page.on('response', (res) => {
          try {
            const status = res.status();
            if (status < 500 || recordedServerErrors.size >= MAX_SERVER_ERRORS_PER_PAGE) return;
            const resUrl = res.url();
            if (!isInternalHref(resUrl, baseUrl)) return;
            const resourceType = res.request().resourceType();
            if (resourceType !== 'xhr' && resourceType !== 'fetch' && resourceType !== 'document') {
              return;
            }
            const resPath = new URL(resUrl).pathname || '/';
            const label = `HTTP ${status} (${resourceType}): ${resPath}`;
            if (!recordedServerErrors.has(label)) {
              recordedServerErrors.add(label);
              pushBoundedConsoleError(label);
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
          await settlePageForSpa(page, config.timeoutMs);

          const httpStatus = navResponse?.status() ?? 0;
          const headers = sanitizeHeadersForRetention(navResponse ? navResponse.headers() : undefined);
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

          const internalLinks = hrefs
            .filter((href) => isInternalHref(href, baseUrl))
            .map((href) => sanitizeUrlForOutput(href.split('?')[0]!.split('#')[0]!))
            .filter((href) => href !== '[redacted-non-url]');

          const uniqueInternal = [...new Set(internalLinks)].slice(0, MAX_LINKS_PER_PAGE);

          for (const link of uniqueInternal) {
            if (!visited.has(link) && !queue.includes(link)) {
              if (queue.length >= MAX_CRAWL_QUEUE_SIZE) {
                budgetExceeded = true;
                break;
              }
              queue.push(link);
            }
          }

          // Mark already-visited 2xx/3xx pages in cache to avoid redundant network probes.
          if (httpStatus >= 200 && httpStatus < 400) {
            linkProbeCache.set(normalized, { broken: false, status: httpStatus });
          }

          const brokenLinks: Route['brokenLinks'] = [];
          for (const link of uniqueInternal.slice(0, 20)) {
            const probe = await probeInternalLink(
              page,
              link,
              baseUrl,
              config.networkPolicy,
              linkProbeCache
            );
            if (probe.broken) {
              brokenLinks.push({
                url: link,
                status: probe.status,
                ...(probe.reason ? { reason: probe.reason } : {}),
              });
            }
          }

          let a11yViolations: Route['a11yViolations'] = [];
          try {
            const axeResults = await new AxeBuilder({ page })
              .withTags(['wcag2a', 'wcag2aa'])
              .analyze();
            if (debugMode()) {
              progress?.debug(`raw axe violations (pre-map) count=${axeResults.violations.length} json=${JSON.stringify(axeResults.violations)}`);
            }
            a11yViolations = axeResults.violations.map((v) => ({
              id: v.id,
              impact: v.impact ?? 'unknown',
              helpUrl: v.helpUrl,
              nodeCount: v.nodes.length,
            }));
          } catch (err) {
            consoleErrors.push(`axe-core failure: ${String(err)}`);
          }

          const path = new URL(url).pathname || '/';
          const isHealthyDoc = httpStatus >= 200 && httpStatus < 400;

          const semanticElements = isHealthyDoc ? await capturePageSemanticElements(page) : [];
          const layoutViolations =
            isHealthyDoc && config.checkLayoutGeometry !== false
              ? await auditPageLayoutGeometry(page)
              : [];

          let interactionsExercised = 0;
          let noOpControls: NonNullable<Route['noOpControls']> = [];
          if (isHealthyDoc && config.exploreStatefulUi !== false) {
            const stateful = await explorePageStatefulUi(page, {
              maxInteractions: config.maxInteractionsPerPage ?? 5,
              readOnlyMode: config.readOnlyMode,
            });
            interactionsExercised = stateful.interactionsExercised;
            noOpControls = stateful.noOpControls;

            for (const rawHref of stateful.discoveredLinks) {
              if (!isInternalHref(rawHref, baseUrl)) continue;
              const cleanLink = sanitizeUrlForOutput(rawHref.split('?')[0]!.split('#')[0]!);
              if (cleanLink === '[redacted-non-url]') continue;
              if (!uniqueInternal.includes(cleanLink) && uniqueInternal.length < MAX_LINKS_PER_PAGE) {
                uniqueInternal.push(cleanLink);
              }
              if (!visited.has(cleanLink) && !queue.includes(cleanLink) && queue.length < MAX_CRAWL_QUEUE_SIZE) {
                queue.push(cleanLink);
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
          });
        } catch (err) {
          const path = (() => {
            try {
              return new URL(url).pathname || '/';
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
