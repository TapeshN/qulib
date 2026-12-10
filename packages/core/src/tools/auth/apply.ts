import type { Browser, BrowserContext } from '@playwright/test';
import type { AuthConfig } from '../../schemas/config.schema.js';
import {
  assertApprovedAuthOrigin,
  assertHttpUrl,
  resolveApprovedAuthOrigins,
} from '../../security/url-safety.js';
import { resolveAuthorizedStorageStatePath } from '../../security/storage-state-guard.js';

export async function createAuthenticatedContext(
  browser: Browser,
  auth: AuthConfig | undefined,
  timeoutMs: number,
  targetBaseUrl?: string
): Promise<BrowserContext> {
  if (!auth) {
    return browser.newContext();
  }

  if (auth.type === 'storage-state') {
    const storagePath = await resolveAuthorizedStorageStatePath(auth.path, {
      allowedRootDir: auth.allowedRootDir,
      requireOwnerOnly: auth.requireOwnerOnly,
      targetUrl: targetBaseUrl,
      allowedOrigins: auth.allowedOrigins,
    });
    return browser.newContext({ storageState: storagePath });
  }

  assertHttpUrl(auth.loginUrl, 'auth.loginUrl');
  const approvedOrigins = resolveApprovedAuthOrigins(
    targetBaseUrl,
    auth.loginUrl,
    auth.allowedAuthOrigins
  );
  assertApprovedAuthOrigin(auth.loginUrl, approvedOrigins, 'pre-navigation loginUrl');

  const context = await browser.newContext();
  const page = await context.newPage();

  try {
    await page.goto(auth.loginUrl, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'post-navigation before username fill');
    await page.fill(auth.selectors.username, auth.credentials.username);
    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before password fill');
    await page.fill(auth.selectors.password, auth.credentials.password);
    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before login submit');
    await page.click(auth.selectors.submit);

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
  } finally {
    await page.close();
  }

  return context;
}
