import type { Page } from '@playwright/test';
import type { AuthPath } from '../schemas/config.schema.js';
import { BUILT_IN_OAUTH_PROVIDERS } from '../tools/auth/providers.js';
import { waitForReturnToOrigin } from '../tools/auth/detect.js';
import {
  assertEffectiveFormActionsApproved,
  urlCarriesCredentialInQuery,
} from '../tools/auth/apply.js';
import { DEFAULT_CHROMIUM_SECURITY_ARGS } from '../tools/explorers/browser.js';
import {
  assertApprovedAuthOrigin,
  assertHttpUrl,
  resolveApprovedAuthOrigins,
  sanitizeUrlForOutput,
} from '../security/url-safety.js';
import { filterAndSaveStorageState } from '../security/storage-state-guard.js';
import {
  assertAllowedBrowserTargetUrl,
  fulfillViaPinnedAddress,
  resolveAndValidateBrowserTarget,
  type ValidatedBrowserTarget,
} from '../security/network-policy.js';
import { abortUnlessSettled } from '../security/route-settle.js';

const builtInOAuthIds = new Set(BUILT_IN_OAUTH_PROVIDERS.map((p) => p.id));

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function waitNetworkIdleBestEffort(page: Page): Promise<void> {
  try {
    await page.waitForLoadState('networkidle', { timeout: 5000 });
  } catch {
    /* best-effort */
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function authPathNeedsClickReveal(path: AuthPath): boolean {
  return (
    (path.type === 'form-login' || path.type === 'form-multi') &&
    (path.source === 'heuristic' || path.source === 'user-local') &&
    !builtInOAuthIds.has(path.id)
  );
}

export async function runAutomatedAuthLogin(params: {
  loginUrl: string;
  path: AuthPath;
  credentials: Record<string, string>;
  outPath: string;
  headed: boolean;
  timeoutMs: number;
  successUrlContains?: string;
  baseUrlHint: string;
  allowedAuthOrigins?: string[];
}): Promise<void> {
  assertHttpUrl(params.loginUrl, 'loginUrl');
  assertHttpUrl(params.baseUrlHint, 'baseUrlHint');
  const approvedOrigins = resolveApprovedAuthOrigins(
    params.baseUrlHint,
    params.loginUrl,
    params.allowedAuthOrigins
  );
  await assertAllowedBrowserTargetUrl(params.loginUrl, undefined, 'pre-navigation loginUrl');
  assertApprovedAuthOrigin(params.loginUrl, approvedOrigins, 'pre-navigation loginUrl');

  const { chromium } = await import('@playwright/test');
  const browser = await chromium.launch({
    headless: !params.headed,
    args: [...DEFAULT_CHROMIUM_SECURITY_ARGS],
  });
  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addInitScript(`(() => {
    for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel', 'WebTransport', 'WebTransportError']) {
      try { Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false }); } catch {}
    }
  })();`);
  let abortedCrossOriginSubmit: string | null = null;
  let abortedUnsafeGetCredential = false;
  let credentialLockdownActive = false;
  let loginSubmitAllowed = false;
  let loginPostCount = 0;
  const credSecrets = Object.values(params.credentials).filter((v) => v && v.length >= 3);

  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket(/.*/, async (ws) => {
      await ws.close({ code: 1008, reason: 'WebSockets blocked during login' }).catch(() => {});
    });
  }

  await context.route('**/*', async (route) => {
    const req = route.request();
    const method = req.method().toUpperCase();
    const resourceType = req.resourceType();
    try {
      const u = new URL(req.url());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') {
        if (
          (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') &&
          resourceType !== 'document'
        ) {
          await route.continue();
          return;
        }
        await route.abort('accessdenied');
        return;
      }
      if (credentialLockdownActive && !approvedOrigins.has(u.origin)) {
        abortedCrossOriginSubmit = u.origin;
        await route.abort('accessdenied');
        return;
      }
      if (
        credentialLockdownActive &&
        (method === 'GET' || method === 'HEAD') &&
        urlCarriesCredentialInQuery(u, credSecrets)
      ) {
        abortedUnsafeGetCredential = true;
        await route.abort('accessdenied');
        return;
      }
      if (resourceType === 'document' && !approvedOrigins.has(u.origin)) {
        abortedCrossOriginSubmit = u.origin;
        await route.abort('accessdenied');
        return;
      }
      if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
        if (!approvedOrigins.has(u.origin)) {
          abortedCrossOriginSubmit = u.origin;
          await route.abort('accessdenied');
          return;
        }
        if (!loginSubmitAllowed || method !== 'POST' || loginPostCount >= 2) {
          await route.abort('blockedbyclient');
          return;
        }
        loginPostCount += 1;
      }
      const validated: ValidatedBrowserTarget = await resolveAndValidateBrowserTarget(
        req.url(),
        undefined,
        'auth login browser request'
      );
      // Every request goes through the pinned transport, IP literals and private targets included,
      // so each redirect hop meets assertRedirectAllowed. On route.continue() Chromium followed a
      // 307 natively and replayed the credential POST to whatever origin it named.
      if (validated.pinnedAddresses.length === 0) {
        await route.abort('namenotresolved');
        return;
      }
      await fulfillViaPinnedAddress(route, context, validated, {
        readOnlyMode: false,
        assertRedirectAllowed: (nextUrl, nextMethod) => {
          if (!approvedOrigins.has(nextUrl.origin)) {
            abortedCrossOriginSubmit = nextUrl.origin;
            throw new Error(`Network policy violation: unapproved redirect origin "${nextUrl.origin}".`);
          }
          if (
            credentialLockdownActive &&
            (nextMethod === 'GET' || nextMethod === 'HEAD') &&
            urlCarriesCredentialInQuery(nextUrl, credSecrets)
          ) {
            abortedUnsafeGetCredential = true;
            throw new Error('Network policy violation: login redirect places credential material in query string.');
          }
          if (
            nextMethod !== 'GET' &&
            nextMethod !== 'HEAD' &&
            nextMethod !== 'OPTIONS' &&
            (!loginSubmitAllowed || nextMethod !== 'POST')
          ) {
            throw new Error(`Network policy violation: disallowed ${nextMethod} login redirect.`);
          }
          // A 307/308 replays the credential POST: it is another POST and counts against the cap.
          if (nextMethod === 'POST') {
            if (loginPostCount >= 2) {
              throw new Error('Network policy violation: login POST redirect replay exceeds the POST cap.');
            }
            loginPostCount += 1;
          }
        },
      });
      return;
    } catch {
      await abortUnlessSettled(route, 'accessdenied');
      return;
    }
  });
  const page = await context.newPage();
  let confirmed = false;
  try {
    await page.goto(params.loginUrl, { waitUntil: 'domcontentloaded', timeout: params.timeoutMs });
    if (abortedCrossOriginSubmit) {
      throw new Error(
        `Refusing credential interaction: login redirected to unapproved origin "${abortedCrossOriginSubmit}".`
      );
    }
    await waitNetworkIdleBestEffort(page);
    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'post-navigation login page');

    if (authPathNeedsClickReveal(params.path)) {
      try {
        await page.getByRole('button', { name: params.path.label, exact: true }).first().click({ timeout: 2000 });
      } catch {
        await page
          .locator('button')
          .filter({ hasText: new RegExp(`^\\s*${escapeRegExp(params.path.label)}\\s*$`, 'i') })
          .first()
          .click({ timeout: 2000 });
      }
      await page.locator('input[type="password"]').first().waitFor({ state: 'visible', timeout: 2000 });
      assertApprovedAuthOrigin(page.url(), approvedOrigins, 'post-click-reveal login form');
    }

    if (params.path.requirements.method !== 'credentials') {
      throw new Error('Internal error: expected credentials method on form-login path.');
    }

    credentialLockdownActive = true;
    for (const field of params.path.requirements.fields) {
      assertApprovedAuthOrigin(page.url(), approvedOrigins, `before filling field "${field.name}"`);
      const nameJsonCheck = JSON.stringify(field.name);
      await assertEffectiveFormActionsApproved(
        page,
        {
          username: `input[name=${nameJsonCheck}], select[name=${nameJsonCheck}]`,
          submit: 'button[type="submit"], input[type="submit"]',
        },
        approvedOrigins,
        `before filling field "${field.name}"`
      );
      const val = params.credentials[field.name];
      const nameJson = JSON.stringify(field.name);
      const inputByName = `input[name=${nameJson}]`;
      const selectByName = `select[name=${nameJson}]`;
      try {
        if (field.type === 'select') {
          const sel = page.locator(selectByName).first();
          try {
            await sel.selectOption(val, { timeout: 8000 });
          } catch {
            await sel.selectOption({ label: val }, { timeout: 8000 });
          }
        } else if (field.type === 'checkbox') {
          const loc = page.locator(`input[type="checkbox"][name=${nameJson}]`).first();
          if (val === 'true' || val === '1' || val === 'on' || val === 'yes') {
            await loc.check({ timeout: 8000 });
          } else {
            await loc.uncheck({ timeout: 8000 });
          }
        } else {
          await page.locator(inputByName).first().fill(val, { timeout: 8000 });
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw new Error(`Failed to fill field "${field.name}" (${field.label}): ${msg}`);
      }
    }

    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before login submit');
    await assertEffectiveFormActionsApproved(
      page,
      { submit: 'button[type="submit"], input[type="submit"]' },
      approvedOrigins,
      'before login submit'
    );
    const preSubmit = page.url();
    loginSubmitAllowed = true;
    try {
      await page.locator('button[type="submit"]').first().click({ timeout: 8000 });
    } catch {
      await page.locator('input[type="password"]').first().press('Enter');
    }
    if (abortedUnsafeGetCredential) {
      throw new Error(
        'Security violation: refusing credential submission — login attempted a GET/HEAD request carrying credential data in the URL query.'
      );
    }
    if (abortedCrossOriginSubmit) {
      throw new Error(
        `Refusing credential submission: login attempted to submit or redirect to unapproved origin "${abortedCrossOriginSubmit}".`
      );
    }

    if (params.successUrlContains && params.successUrlContains.trim().length > 0) {
      const frag = params.successUrlContains.trim();
      try {
        await page.waitForURL((u) => u.toString().includes(frag), { timeout: params.timeoutMs });
        confirmed = true;
      } catch {
        confirmed = false;
      }
    } else {
      const t0 = Date.now();
      while (Date.now() - t0 < params.timeoutMs) {
        if (page.url() !== preSubmit) {
          confirmed = true;
          break;
        }
        if (Date.now() - t0 >= 5000) {
          const vis = await page.locator('input[type="password"]:visible').count();
          if (vis === 0) {
            confirmed = true;
            break;
          }
        }
        await sleep(250);
      }
    }

    const originReturn = await waitForReturnToOrigin(page, params.baseUrlHint, params.timeoutMs);
    if (!originReturn.returned) {
      let targetOrigin = '<unknown>';
      let finalOrigin = '<unknown>';
      try {
        targetOrigin = new URL(params.baseUrlHint).origin;
      } catch {
        /* targetOrigin stays <unknown> */
      }
      try {
        finalOrigin = new URL(originReturn.finalUrl).origin;
      } catch {
        /* finalOrigin stays <unknown> */
      }
      throw new Error(
        `Login flow did not return to the app origin (expected ${targetOrigin}, final ${finalOrigin}). ` +
          `Refusing to save the storage state — it would belong to the wrong domain and produce ` +
          `false-confidence scans. Retry the login (the federated provider may need a redirect tweak) ` +
          `or capture the session manually with \`qulib auth init --base-url ${params.baseUrlHint}\`.`
      );
    }

    if (!confirmed) {
      console.error(
        '[qulib] Could not confirm login success heuristically, but the browser ended on the app origin. ' +
          'Storage state will be saved; verify the session before relying on it (run `qulib analyze` ' +
          'and check that releaseConfidence is not null).'
      );
    }

    const rawState = await context.storageState();
    const saved = await filterAndSaveStorageState(rawState, {
      outPath: params.outPath,
      targetUrl: params.baseUrlHint,
      allowedOrigins: params.allowedAuthOrigins,
    });
    const safeHint = sanitizeUrlForOutput(params.baseUrlHint);

    console.log(`\n[qulib] Saved origin-filtered owner-only (0600) storage state to ${saved.savedPath}`);
    console.log('[qulib] To use it, pass to qulib like:');
    console.log(`        qulib analyze --url ${safeHint} --auth-storage-state ${saved.savedPath}`);
    console.log(`[qulib] Or in MCP, save under ~/.qulib/sessions and pass auth: { type: 'storage-state', path: '<session-name>' }`);
  } finally {
    await browser.close();
  }
}
