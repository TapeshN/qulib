import type { Browser, BrowserContext, Page, Route } from '@playwright/test';
import type { AuthConfig } from '../../schemas/config.schema.js';
import {
  assertAllowedBrowserTargetUrl,
  type BrowserNetworkPolicy,
} from '../../security/network-policy.js';
import { loadAuthorizedStorageState } from '../../security/storage-state-guard.js';
import {
  assertApprovedAuthOrigin,
  assertHttpUrl,
  resolveApprovedAuthOrigins,
} from '../../security/url-safety.js';

/**
 * Resolves the owning `<form action>` and effective submitter `formaction` URLs
 * in the live DOM and verifies every submission destination belongs to `approvedOrigins`
 * BEFORE typing or submitting primary credentials.
 */
export async function assertEffectiveFormActionsApproved(
  page: Page,
  selectors: { username?: string; password?: string; submit?: string },
  approvedOrigins: ReadonlySet<string>,
  stage: string
): Promise<void> {
  const payloadJson = JSON.stringify(selectors);
  const actionUrls = (await page.evaluate(`(() => {
    const sels = ${payloadJson};
    const out = [];
    const resolveAction = (raw) => {
      if (!raw || !raw.trim()) return document.location.href;
      try {
        return new URL(raw, document.baseURI).href;
      } catch {
        return raw;
      }
    };
    const checkInput = (sel) => {
      if (!sel) return;
      const el = document.querySelector(sel);
      if (!el) return;
      const form = el.form || (el.closest ? el.closest('form') : null);
      if (form) {
        const rawAttr = form.getAttribute('action');
        out.push(resolveAction(rawAttr));
      }
    };
    checkInput(sels.username);
    checkInput(sels.password);
    if (sels.submit) {
      const btn = document.querySelector(sels.submit);
      if (btn) {
        const fa = btn.getAttribute('formaction');
        if (fa && fa.trim()) {
          out.push(resolveAction(fa));
        } else {
          const form = btn.form || (btn.closest ? btn.closest('form') : null);
          if (form) {
            out.push(resolveAction(form.getAttribute('action')));
          }
        }
      }
    }
    return out;
  })()`)) as string[];

  for (const url of actionUrls) {
    assertApprovedAuthOrigin(url, approvedOrigins, `${stage} (effective form action)`);
  }
}

export async function createAuthenticatedContext(
  browser: Browser,
  auth: AuthConfig | undefined,
  timeoutMs: number,
  targetBaseUrl?: string,
  networkPolicy?: BrowserNetworkPolicy
): Promise<BrowserContext> {
  if (!auth) {
    return browser.newContext();
  }

  if (auth.type === 'storage-state') {
    const loaded = await loadAuthorizedStorageState(auth.path, {
      allowedRootDir: auth.allowedRootDir,
      requireOwnerOnly: auth.requireOwnerOnly,
      targetUrl: targetBaseUrl,
      allowedOrigins: auth.allowedOrigins,
      strictAllEntriesApproved: auth.strictAllEntriesApproved ?? true,
    });
    return browser.newContext({
      storageState: (loaded.state ?? loaded.resolvedPath) as Parameters<Browser['newContext']>[0] extends
        | { storageState?: infer S }
        | undefined
        ? S
        : never,
    });
  }

  assertHttpUrl(auth.loginUrl, 'auth.loginUrl');
  await assertAllowedBrowserTargetUrl(auth.loginUrl, networkPolicy, 'auth.loginUrl');
  const approvedOrigins = resolveApprovedAuthOrigins(
    targetBaseUrl,
    auth.loginUrl,
    auth.allowedAuthOrigins
  );
  assertApprovedAuthOrigin(auth.loginUrl, approvedOrigins, 'pre-navigation loginUrl');

  const context = await browser.newContext();
  let abortedCrossOriginSubmit: string | null = null;

  const loginFirewall = async (route: Route) => {
    const req = route.request();
    const reqUrl = req.url();
    const method = req.method().toUpperCase();
    const resourceType = req.resourceType();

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

    try {
      await assertAllowedBrowserTargetUrl(reqUrl, networkPolicy, 'login request');
    } catch {
      await route.abort('accessdenied');
      return;
    }

    // Never allow credential-submitting requests or top-level navigations during login to leave approvedOrigins
    if (
      (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') ||
      resourceType === 'document'
    ) {
      if (!approvedOrigins.has(parsed.origin)) {
        abortedCrossOriginSubmit = parsed.origin;
        await route.abort('accessdenied');
        return;
      }
    }

    await route.continue();
  };

  await context.route('**/*', loginFirewall);
  const page = await context.newPage();

  try {
    await page.goto(auth.loginUrl, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
    if (abortedCrossOriginSubmit) {
      throw new Error(
        `Refusing credential interaction: login redirected or submitted to unapproved origin "${abortedCrossOriginSubmit}".`
      );
    }
    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'post-navigation before username fill');
    await assertEffectiveFormActionsApproved(
      page,
      {
        username: auth.selectors.username,
        password: auth.selectors.password,
        submit: auth.selectors.submit,
      },
      approvedOrigins,
      'pre-fill'
    );

    await page.fill(auth.selectors.username, auth.credentials.username);
    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before password fill');
    await page.fill(auth.selectors.password, auth.credentials.password);

    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before login submit');
    await assertEffectiveFormActionsApproved(
      page,
      {
        username: auth.selectors.username,
        password: auth.selectors.password,
        submit: auth.selectors.submit,
      },
      approvedOrigins,
      'pre-submit'
    );
    await page.click(auth.selectors.submit);

    if (abortedCrossOriginSubmit) {
      throw new Error(
        `Refusing credential submission: form attempted to submit or redirect to unapproved origin "${abortedCrossOriginSubmit}".`
      );
    }

    const urlFragment = auth.successIndicator.urlContains;
    if (urlFragment) {
      await page.waitForURL((url) => url.toString().includes(urlFragment), {
        timeout: timeoutMs,
      });
    }

    const visibleSelector = auth.successIndicator.selectorVisible;
    if (visibleSelector) {
      await page.waitForSelector(visibleSelector, {
        timeout: timeoutMs,
        state: 'visible',
      });
    }

    if (abortedCrossOriginSubmit) {
      throw new Error(
        `Refusing credential submission: post-submit redirect targeted unapproved origin "${abortedCrossOriginSubmit}".`
      );
    }
  } finally {
    await page.close();
    await context.unroute('**/*', loginFirewall);
  }

  return context;
}
