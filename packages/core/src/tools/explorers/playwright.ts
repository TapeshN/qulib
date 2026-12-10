import type { BrowserContext, Page } from '@playwright/test';
import { launchBrowser } from './browser.js';
import { AxeBuilder } from '@axe-core/playwright';
import type { AppExplorer } from './types.js';
import { createAuthenticatedContext } from '../auth/apply.js';
import { RouteInventorySchema, type RouteInventory, type Route } from '../../schemas/route-inventory.schema.js';
import type { HarnessConfig } from '../../schemas/config.schema.js';
import type { RunArtifactsOptions } from '../../harness/run-options.js';

function crawlHostKey(hostname: string): string {
  return hostname.replace(/^www\./i, '').toLowerCase();
}

function isInternalHref(href: string, baseUrlStr: string): boolean {
  try {
    const u = new URL(href);
    const base = new URL(baseUrlStr);
    return u.protocol === base.protocol && crawlHostKey(u.hostname) === crawlHostKey(base.hostname);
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

interface LinkProbeOutcome {
  broken: boolean;
  status: number | null;
  reason?: string;
}

async function probeInternalLink(
  page: Page,
  link: string,
  cache: Map<string, LinkProbeOutcome>
): Promise<LinkProbeOutcome> {
  const cached = cache.get(link);
  if (cached) return cached;

  try {
    let response = await page.request.head(link, { timeout: 5000 });
    if (HEAD_FALLBACK_STATUSES.has(response.status())) {
      response = await page.request.get(link, { timeout: 5000 });
    }
    const status = response.status();
    const outcome: LinkProbeOutcome = {
      broken: status >= 400,
      status,
    };
    cache.set(link, outcome);
    return outcome;
  } catch (err) {
    const outcome: LinkProbeOutcome = {
      broken: true,
      status: null,
      reason: String(err),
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
    const progress = artifacts?.progressLog;
    const browser = await launchBrowser();

    let context: BrowserContext;
    try {
      context = await createAuthenticatedContext(browser, config.auth, config.timeoutMs);
    } catch (err) {
      await browser.close();
      throw new Error(`Authentication failed: ${String(err)}. Check your auth config and credentials.`);
    }

    if (config.auth) {
      const label =
        config.auth.type === 'form-login' ? config.auth.credentials.username : 'storage-state';
      progress?.info(`Authenticated context: ${label}`);
      if (!progress) {
        process.stderr.write(`[qulib] authenticated as ${label}\n`);
      }
    }

    const visited = new Set<string>();
    const linkProbeCache = new Map<string, LinkProbeOutcome>();
    const queue: string[] = [baseUrl];
    const routes: Route[] = [];
    let budgetExceeded = false;

    try {
      while (queue.length > 0) {
        if (visited.size >= config.maxPagesToScan) {
          budgetExceeded = queue.length > 0;
          break;
        }

        const url = queue.shift();
        if (!url) {
          continue;
        }

        const normalized = url.split('?')[0].split('#')[0];
        if (visited.has(normalized)) continue;
        visited.add(normalized);

        const page = await context.newPage();
        const consoleErrors: string[] = [];
        const recordedServerErrors = new Set<string>();

        page.on('console', (msg) => {
          if (msg.type() === 'error') {
            consoleErrors.push(msg.text());
          }
        });

        page.on('pageerror', (err) => {
          consoleErrors.push(`Uncaught exception: ${err.message || String(err)}`);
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
              consoleErrors.push(label);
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
          const headers = navResponse ? navResponse.headers() : undefined;
          const html = await page.content();
          const bodySnippet = html.slice(0, MAX_BODY_SNIPPET_CHARS);

          if (debugMode()) {
            progress?.debug(`page HTML byteLength=${Buffer.byteLength(html, 'utf8')} url=${normalized}`);
          }

          const pageTitle = await page.title();
          const formCount = await page.locator('form').count();
          const buttonLabels = await page.locator('button').allInnerTexts();

          const hrefs = await page.evaluate(() =>
            Array.from(document.querySelectorAll('a[href]'))
              .map((a) => (a as HTMLAnchorElement).href)
              .filter(Boolean)
          );

          const internalLinks = hrefs
            .filter((href) => isInternalHref(href, baseUrl))
            .map((href) => href.split('?')[0].split('#')[0]);

          const uniqueInternal = [...new Set(internalLinks)];

          for (const link of uniqueInternal) {
            if (!visited.has(link) && !queue.includes(link)) {
              queue.push(link);
            }
          }

          // Mark already-visited 2xx/3xx pages in cache to avoid redundant network probes.
          if (httpStatus >= 200 && httpStatus < 400) {
            linkProbeCache.set(normalized, { broken: false, status: httpStatus });
          }

          const brokenLinks: Route['brokenLinks'] = [];
          for (const link of uniqueInternal.slice(0, 20)) {
            const probe = await probeInternalLink(page, link, linkProbeCache);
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

          progress?.info(`Crawled ${normalized} status=${httpStatus} a11yViolations=${a11yViolations.length}`);

          routes.push({
            path,
            pageTitle,
            links: uniqueInternal,
            formCount,
            buttonLabels: buttonLabels.map((b) => b.trim()).filter(Boolean),
            consoleErrors,
            brokenLinks,
            a11yViolations,
            statusCode: httpStatus,
            ...(headers ? { headers } : {}),
            ...(bodySnippet ? { bodySnippet } : {}),
          });
        } catch (err) {
          const path = (() => {
            try {
              return new URL(url).pathname || '/';
            } catch {
              return url;
            }
          })();
          progress?.info(`Crawled ${normalized} status=error a11yViolations=0 err=${String(err).slice(0, 120)}`);
          routes.push({
            path,
            pageTitle: '',
            links: [],
            formCount: 0,
            buttonLabels: [],
            consoleErrors: [`Navigation error: ${String(err)}`],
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
      baseUrl,
      routes,
      pagesSkipped: budgetExceeded ? queue.length : 0,
      budgetExceeded,
    });
  }
}
