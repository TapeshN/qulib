import { isIP } from 'node:net';
import type { Browser, BrowserContext, Page, Route } from '@playwright/test';
import type { AuthConfig } from '../../schemas/config.schema.js';
import {
  fulfillViaPinnedAddress,
  resolveAndValidateBrowserTarget,
  type BrowserNetworkPolicy,
  type ValidatedBrowserTarget,
} from '../../security/network-policy.js';
import { loadAuthorizedStorageState } from '../../security/storage-state-guard.js';
import { registerTaintedSecret, shouldTaintStorageEntry } from '../../security/secret-taint.js';
import {
  assertApprovedAuthOrigin,
  assertHttpUrl,
  resolveApprovedAuthOrigins,
} from '../../security/url-safety.js';

const MAX_LOGIN_POST_REQUESTS = 2;

const DISABLE_WEBRTC_INIT_SCRIPT = `(() => {
  const blocked = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel'];
  for (const name of blocked) {
    try {
      Object.defineProperty(globalThis, name, {
        value: undefined,
        writable: false,
        configurable: false,
      });
    } catch {}
  }
})();`;

const SENSITIVE_QUERY_PARAM_RE = /(?:^|&)(?:password|passwd|pass|pwd|secret|token|passphrase|credential)=/i;
const SENSITIVE_QUERY_PARAM_KEY_RE = /^(?:password|passwd|pass|pwd|secret|token|passphrase|credential)$/i;

export function urlCarriesCredentialInQuery(parsed: URL, secretValues: string[]): boolean {
  if (!parsed.search) return false;
  if (SENSITIVE_QUERY_PARAM_RE.test(parsed.search.slice(1))) {
    return true;
  }
  const paramValues: string[] = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_PARAM_KEY_RE.test(k)) {
      return true;
    }
    if (v) paramValues.push(v);
  }
  const rawQuery = parsed.search;
  let decodedQuery = rawQuery;
  try {
    decodedQuery = decodeURIComponent(rawQuery);
  } catch {
    /* keep raw */
  }
  for (const val of secretValues) {
    if (!val || val.length < 3) continue;
    if (
      rawQuery.includes(val) ||
      decodedQuery.includes(val) ||
      rawQuery.includes(encodeURIComponent(val)) ||
      paramValues.some((pv) => pv.includes(val))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the owning `<form action>`, effective submitter `formaction` URLs,
 * and effective HTTP submission methods in the live DOM. Verifies every submission
 * destination belongs to `approvedOrigins` AND enforces `POST`-only submission
 * whenever a `<form>` or `formmethod` governs credential entry (rejecting `<form method="GET">`,
 * omitted method defaulting to GET, and `formmethod="get"` BEFORE typing credentials).
 */
export async function assertEffectiveFormActionsApproved(
  page: Page,
  selectors: { username?: string; password?: string; submit?: string },
  approvedOrigins: ReadonlySet<string>,
  stage: string
): Promise<string[]> {
  const payloadJson = JSON.stringify(selectors);
  const inspected = (await page.evaluate(`(() => {
    const sels = ${payloadJson};
    const actions = [];
    const unsafeMethods = [];
    const resolveAction = (raw) => {
      if (!raw || !raw.trim()) return document.location.href;
      try {
        return new URL(raw, document.baseURI).href;
      } catch {
        return raw;
      }
    };
    const recordFormMethod = (form, submitBtn) => {
      const btnMethod = submitBtn && submitBtn.getAttribute ? submitBtn.getAttribute('formmethod') : null;
      const rawMethod = (btnMethod && btnMethod.trim())
        || (form && form.getAttribute ? form.getAttribute('method') : null)
        || 'get';
      const normalized = rawMethod.trim().toLowerCase();
      if (normalized !== 'post') {
        unsafeMethods.push(normalized);
      }
    };
    const submitBtn = sels.submit ? document.querySelector(sels.submit) : null;
    const checkInput = (sel) => {
      if (!sel) return;
      const el = document.querySelector(sel);
      if (!el) return;
      const form = el.form || (el.closest ? el.closest('form') : null);
      if (form) {
        actions.push(resolveAction(form.getAttribute('action')));
        recordFormMethod(form, submitBtn);
      }
    };
    checkInput(sels.username);
    checkInput(sels.password);
    if (submitBtn) {
      const fa = submitBtn.getAttribute('formaction');
      const form = submitBtn.form || (submitBtn.closest ? submitBtn.closest('form') : null);
      if (fa && fa.trim()) {
        actions.push(resolveAction(fa));
        recordFormMethod(form, submitBtn);
      } else if (form) {
        actions.push(resolveAction(form.getAttribute('action')));
        recordFormMethod(form, submitBtn);
      } else if (submitBtn.getAttribute('formmethod')) {
        recordFormMethod(null, submitBtn);
      }
    }
    return { actions, unsafeMethods };
  })()`)) as { actions: string[]; unsafeMethods: string[] };

  if (inspected.unsafeMethods.length > 0) {
    throw new Error(
      `Security violation: refusing credential interaction at ${stage} — login form uses unsafe HTTP method "${inspected.unsafeMethods[0]!.toUpperCase()}" (explicit method="POST" is required so credentials are never placed in URLs).`
    );
  }
  for (const url of inspected.actions) {
    assertApprovedAuthOrigin(url, approvedOrigins, `${stage} (effective form action)`);
  }
  return inspected.actions;
}

export async function createAuthenticatedContext(
  browser: Browser,
  auth: AuthConfig | undefined,
  timeoutMs: number,
  targetBaseUrl?: string,
  networkPolicy?: BrowserNetworkPolicy
): Promise<BrowserContext> {
  if (!auth) {
    return browser.newContext({ serviceWorkers: 'block' });
  }

  if (auth.type === 'storage-state') {
    const loaded = await loadAuthorizedStorageState(auth.path, {
      allowedRootDir: auth.allowedRootDir,
      requireOwnerOnly: auth.requireOwnerOnly,
      targetUrl: targetBaseUrl,
      allowedOrigins: auth.allowedOrigins,
      strictAllEntriesApproved: auth.strictAllEntriesApproved ?? true,
    });
    if (loaded.state) {
      for (const c of loaded.state.cookies) {
        if (c.value && shouldTaintStorageEntry(c.name, c.value)) {
          registerTaintedSecret(c.value, { priority: 'high', bypassHeuristics: true });
        }
      }
      for (const originEntry of loaded.state.origins) {
        for (const item of originEntry.localStorage ?? []) {
          if (item.value && shouldTaintStorageEntry(item.name, item.value)) {
            registerTaintedSecret(item.value, { priority: 'high', bypassHeuristics: true });
          }
        }
      }
    }
    return browser.newContext({
      serviceWorkers: 'block',
      storageState: (loaded.state ?? loaded.resolvedPath) as Parameters<Browser['newContext']>[0] extends
        | { storageState?: infer S }
        | undefined
        ? S
        : never,
    });
  }

  assertHttpUrl(auth.loginUrl, 'auth.loginUrl');
  await resolveAndValidateBrowserTarget(auth.loginUrl, networkPolicy, 'auth.loginUrl');
  const approvedOrigins = resolveApprovedAuthOrigins(
    targetBaseUrl,
    auth.loginUrl,
    auth.allowedAuthOrigins
  );
  assertApprovedAuthOrigin(auth.loginUrl, approvedOrigins, 'pre-navigation loginUrl');
  registerTaintedSecret(auth.credentials.password, { priority: 'high', bypassHeuristics: true });

  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addInitScript(DISABLE_WEBRTC_INIT_SCRIPT);
  let abortedCrossOriginEgress: string | null = null;
  let abortedUnsafeGetCredential = false;
  let credentialLockdownActive = false;
  let loginSubmitAllowed = false;
  let loginPostCount = 0;
  const loginSecrets = [auth.credentials.password].filter(Boolean);

  // Block all WebSockets during login flow unconditionally
  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket(/.*/, async (ws) => {
      await ws.close({ code: 1008, reason: 'WebSockets blocked during login' }).catch(() => {});
    });
  }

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

    // Origin lockdown: once credential fill begins, abort EVERY HTTP(S) request
    // (GET/HEAD/OPTIONS/POST, image/fetch/script/stylesheet/sub_frame/etc.)
    // whose origin is outside approvedOrigins so hostile login JS cannot exfiltrate
    // typed secrets via cross-origin GET beacons or subresources.
    if (credentialLockdownActive && !approvedOrigins.has(parsed.origin)) {
      abortedCrossOriginEgress = parsed.origin;
      await route.abort('accessdenied');
      return;
    }

    // Never permit credential-bearing GET/HEAD requests during login lockdown (blocks GET form / JS beacon leaks)
    if (
      credentialLockdownActive &&
      (method === 'GET' || method === 'HEAD') &&
      urlCarriesCredentialInQuery(parsed, loginSecrets)
    ) {
      abortedUnsafeGetCredential = true;
      await route.abort('accessdenied');
      return;
    }

    // Before lockdown, top-level documents must still remain on approvedOrigins
    if (resourceType === 'document' && !approvedOrigins.has(parsed.origin)) {
      abortedCrossOriginEgress = parsed.origin;
      await route.abort('accessdenied');
      return;
    }

    // Strict method control: block ALL unsafe requests before explicit submit click,
    // allow ONLY POST to approvedOrigins during submission (capped), never PUT/DELETE/PATCH.
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      if (!approvedOrigins.has(parsed.origin)) {
        abortedCrossOriginEgress = parsed.origin;
        await route.abort('accessdenied');
        return;
      }
      if (!loginSubmitAllowed || method !== 'POST' || loginPostCount >= MAX_LOGIN_POST_REQUESTS) {
        await route.abort('blockedbyclient');
        return;
      }
      loginPostCount += 1;
    }

    let validated: ValidatedBrowserTarget;
    try {
      validated = await resolveAndValidateBrowserTarget(reqUrl, networkPolicy, 'login request');
    } catch {
      await route.abort('accessdenied');
      return;
    }

    const hostNoBrackets = validated.parsed.hostname.replace(/^\[|\]$/g, '');
    const shouldPinDns =
      validated.pinnedAddresses.length > 0 &&
      isIP(hostNoBrackets) === 0 &&
      (!validated.allowPrivate || networkPolicy?.pinResolvedDns === true);

    if (shouldPinDns) {
      try {
        await fulfillViaPinnedAddress(route, context, validated, {
          networkPolicy,
          readOnlyMode: false,
          assertRedirectAllowed: (nextUrl, nextMethod) => {
            if (!approvedOrigins.has(nextUrl.origin)) {
              abortedCrossOriginEgress = nextUrl.origin;
              throw new Error(`Network policy violation: unapproved login redirect origin "${nextUrl.origin}".`);
            }
            if (
              credentialLockdownActive &&
              (nextMethod === 'GET' || nextMethod === 'HEAD') &&
              urlCarriesCredentialInQuery(nextUrl, loginSecrets)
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
          },
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        await route.abort(/Network policy violation/i.test(msg) ? 'accessdenied' : 'failed');
      }
      return;
    }

    await route.continue();
  };

  await context.route('**/*', loginFirewall);
  const page = await context.newPage();

  try {
    await page.goto(auth.loginUrl, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
    if (abortedCrossOriginEgress) {
      throw new Error(
        `Refusing credential interaction: login redirected or attempted egress to unapproved origin "${abortedCrossOriginEgress}".`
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

    // Enter strict origin-only egress lockdown BEFORE filling any credential field
    credentialLockdownActive = true;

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

    loginSubmitAllowed = true;
    await page.click(auth.selectors.submit);

    if (abortedUnsafeGetCredential) {
      throw new Error(
        'Security violation: refusing credential submission — login attempted a GET/HEAD request carrying credential data in the URL query.'
      );
    }
    if (abortedCrossOriginEgress) {
      throw new Error(
        `Refusing credential submission: login attempted egress or redirect to unapproved origin "${abortedCrossOriginEgress}".`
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

    if (abortedCrossOriginEgress) {
      throw new Error(
        `Refusing credential submission: post-submit traffic targeted unapproved origin "${abortedCrossOriginEgress}".`
      );
    }
  } finally {
    await page.close();
    await context.unroute('**/*', loginFirewall);
  }

  return context;
}
