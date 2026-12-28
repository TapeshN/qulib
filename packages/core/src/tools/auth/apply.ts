import type { Browser, BrowserContext, Page, Response as PlaywrightResponse, Route } from '@playwright/test';
import {
  DEFAULT_AUTH_PASSWORD_SELECTOR,
  DEFAULT_AUTH_SUBMIT_SELECTOR,
  DEFAULT_AUTH_USERNAME_SELECTOR,
  type AuthConfig,
  type FormLoginAuthConfig,
} from '../../schemas/config.schema.js';
import {
  fulfillViaPinnedAddress,
  resolveAndValidateBrowserTarget,
  type BrowserNetworkPolicy,
  type ValidatedBrowserTarget,
} from '../../security/network-policy.js';
import {
  filterAndSaveStorageState,
  inspectAndFilterStorageState,
  loadAuthorizedStorageState,
  type RawPlaywrightStorageState,
} from '../../security/storage-state-guard.js';
import {
  registerTaintedSecret,
  runWithSecretTaint,
  shouldTaintStorageEntry,
} from '../../security/secret-taint.js';
import {
  assertApprovedAuthOrigin,
  assertHttpUrl,
  redactSecretsInText,
  resolveApprovedAuthOrigins,
} from '../../security/url-safety.js';
import { launchBrowser } from '../explorers/browser.js';
import { abortUnlessSettled } from '../../security/route-settle.js';

export {
  DEFAULT_AUTH_USERNAME_SELECTOR,
  DEFAULT_AUTH_PASSWORD_SELECTOR,
  DEFAULT_AUTH_SUBMIT_SELECTOR,
};

export const MAX_LOGIN_POST_REQUESTS = 5;

// WebRTC and WebTransport open UDP/QUIC channels that bypass context.route, so the login firewall
// could not see or block them; remove both from every page of the login context.
const DISABLE_UNROUTED_TRANSPORTS_INIT_SCRIPT = `(() => {
  const blocked = [
    'RTCPeerConnection',
    'webkitRTCPeerConnection',
    'mozRTCPeerConnection',
    'RTCDataChannel',
    'WebTransport',
    'WebTransportError',
  ];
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
    if (!val) continue;
    if (val.length < 3) {
      // A one- or two-character secret is matched as a whole parameter value only (substring
      // matching would flag unrelated values), under any field name.
      if ([...parsed.searchParams.values()].some((pv) => pv === val)) return true;
      continue;
    }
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
 * and effective HTTP submission methods in the live DOM.
 *
 * Security invariants enforced BEFORE typing credentials:
 * - Rejects any `<form>` or submitter explicitly using a non-`POST` method (`method="GET"`, `formmethod="get"`).
 * - Rejects any `<form action="/path">` with an explicit HTTP/path `action` whose `method` is omitted (which natively defaults to `GET`).
 * - Rejects any effective HTTP(S) `action` / `formaction` resolving outside `approvedOrigins`.
 * - Allows XHR/JS-driven login containers without a `<form>` element (e.g. Azure AD B2C `<div id="api">`),
 *   `<form action="JavaScript:void(0);">`, and SPA `<form onSubmit={...}>` containers without `action`/`method`
 *   (all runtime XHR/fetch/navigation requests remain strictly governed by `loginFirewall`).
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
    const isJsOrNoopAction = (raw) => {
      if (!raw) return true;
      const trimmed = raw.trim();
      return trimmed === '' || trimmed === '#' || /^javascript:/i.test(trimmed);
    };
    const resolveAction = (raw) => {
      if (!raw || !raw.trim() || raw.trim() === '#') return document.location.href;
      try {
        return new URL(raw, document.baseURI).href;
      } catch {
        return raw;
      }
    };
    const queryPreferred = (sel) => {
      if (!sel) return null;
      let nodes = [];
      try {
        nodes = Array.from(document.querySelectorAll(sel));
      } catch {
        return null;
      }
      if (nodes.length === 0) return null;
      const visible = nodes.find((n) => {
        const st = window.getComputedStyle(n);
        return st && st.display !== 'none' && st.visibility !== 'hidden' && !n.hidden;
      });
      return visible || nodes[0];
    };
    const inspectFormAndButton = (form, submitBtn) => {
      const btnMethod = submitBtn && submitBtn.getAttribute ? submitBtn.getAttribute('formmethod') : null;
      const formMethod = form && form.getAttribute ? form.getAttribute('method') : null;
      const explicitMethod = (btnMethod && btnMethod.trim()) || (formMethod && formMethod.trim()) || null;
      const btnAction = submitBtn && submitBtn.getAttribute ? submitBtn.getAttribute('formaction') : null;
      const formAction = form && form.getAttribute ? form.getAttribute('action') : null;
      const effectiveRawAction = (btnAction && btnAction.trim()) || (formAction && formAction.trim()) || '';

      if (explicitMethod) {
        const normalized = explicitMethod.toLowerCase();
        if (normalized !== 'post') {
          unsafeMethods.push(normalized);
        }
      } else if (form && !isJsOrNoopAction(effectiveRawAction)) {
        // Explicit HTTP/relative form action with omitted method defaults natively to GET
        unsafeMethods.push('get');
      }

      if (!isJsOrNoopAction(effectiveRawAction)) {
        actions.push(resolveAction(effectiveRawAction));
      } else if (explicitMethod && explicitMethod.toLowerCase() === 'post') {
        actions.push(document.location.href);
      }
    };

    const submitBtn = queryPreferred(sels.submit);
    const checkInput = (sel) => {
      const el = queryPreferred(sel);
      if (!el) return;
      const form = el.form || (el.closest ? el.closest('form') : null);
      if (form) {
        inspectFormAndButton(form, submitBtn);
      }
    };
    checkInput(sels.username);
    checkInput(sels.password);
    if (submitBtn) {
      const form = submitBtn.form || (submitBtn.closest ? submitBtn.closest('form') : null);
      if (form || submitBtn.getAttribute('formaction') || submitBtn.getAttribute('formmethod')) {
        inspectFormAndButton(form, submitBtn);
      }
    }
    return { actions, unsafeMethods };
  })()`)) as { actions: string[]; unsafeMethods: string[] };

  if (inspected.unsafeMethods.length > 0) {
    throw new Error(
      `Security violation: refusing credential interaction at ${stage} — login form uses unsafe HTTP method "${inspected.unsafeMethods[0]!.toUpperCase()}" (explicit method="POST" or XHR POST is required so credentials are never placed in URLs).`
    );
  }
  for (const url of inspected.actions) {
    assertApprovedAuthOrigin(url, approvedOrigins, `${stage} (effective form action)`);
  }
  return inspected.actions;
}

interface AuthenticatedContextResult {
  context: BrowserContext;
  approvedOrigins: string[];
  landedUrl?: string;
}

async function createAuthenticatedContextInternal(
  browser: Browser,
  auth: AuthConfig | undefined,
  timeoutMs: number,
  targetBaseUrl?: string,
  networkPolicy?: BrowserNetworkPolicy
): Promise<AuthenticatedContextResult> {
  if (!auth) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    return {
      context,
      approvedOrigins: targetBaseUrl ? [assertHttpUrl(targetBaseUrl, 'targetBaseUrl').origin] : [],
    };
  }

  if (auth.type === 'storage-state') {
    const loaded = await loadAuthorizedStorageState(auth.path, {
      allowedRootDir: auth.allowedRootDir,
      requireOwnerOnly: auth.requireOwnerOnly,
      targetUrl: targetBaseUrl,
      allowedOrigins: auth.allowedOrigins,
      strictAllEntriesApproved: auth.strictAllEntriesApproved ?? true,
      ...(auth.requireExactCookieHosts !== undefined && {
        requireExactCookieHosts: auth.requireExactCookieHosts,
      }),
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
    const approved = resolveApprovedAuthOrigins(
      targetBaseUrl,
      targetBaseUrl ?? 'https://localhost',
      auth.allowedOrigins
    );
    const context = await browser.newContext({
      serviceWorkers: 'block',
      storageState: (loaded.state ?? loaded.resolvedPath) as Parameters<Browser['newContext']>[0] extends
        | { storageState?: infer S }
        | undefined
        ? S
        : never,
    });
    return {
      context,
      approvedOrigins: targetBaseUrl ? [...approved] : [...(auth.allowedOrigins ?? [])],
    };
  }

  assertHttpUrl(auth.loginUrl, 'auth.loginUrl');
  await resolveAndValidateBrowserTarget(auth.loginUrl, networkPolicy, 'auth.loginUrl');
  const approvedOrigins = new Set<string>(
    resolveApprovedAuthOrigins(targetBaseUrl, auth.loginUrl, auth.allowedAuthOrigins)
  );
  assertApprovedAuthOrigin(auth.loginUrl, approvedOrigins, 'pre-navigation loginUrl');
  registerTaintedSecret(auth.credentials.password, { priority: 'high', bypassHeuristics: true });

  const usernameSelector = auth.selectors?.username?.trim() || DEFAULT_AUTH_USERNAME_SELECTOR;
  const passwordSelector = auth.selectors?.password?.trim() || DEFAULT_AUTH_PASSWORD_SELECTOR;
  const submitSelector = auth.selectors?.submit?.trim() || DEFAULT_AUTH_SUBMIT_SELECTOR;
  const nextSelector = auth.selectors?.next?.trim() || submitSelector;

  const context = await browser.newContext({ serviceWorkers: 'block' });
  await context.addInitScript(DISABLE_UNROUTED_TRANSPORTS_INIT_SCRIPT);
  let abortedCrossOriginEgress: string | null = null;
  let abortedUnsafeGetCredential = false;
  let credentialLockdownActive = false;
  let loginSubmitAllowed = false;
  let loginPostCount = 0;
  const loginSecrets = [auth.credentials.password].filter(Boolean);

  // approvedOrigins is fixed for the whole login: the target (or login) origin plus the explicit
  // allowedAuthOrigins. No navigation, redirect, frame, or popup can add to it — in particular
  // allowInitialIdpRedirect never approves an origin by itself (Daybreak ab1842c0).
  const unapprovedOriginRefusal = (origin: string, prefix: string): Error => {
    const hint =
      auth.allowInitialIdpRedirect === true
        ? ' allowInitialIdpRedirect never approves an origin by itself; an identity-provider origin must be listed in allowedAuthOrigins (and, over MCP, bound in the credential handle and host QULIB_MCP_ALLOWED_AUTH_ORIGINS).'
        : ' List the identity-provider origin in allowedAuthOrigins if your login uses a separate identity domain.';
    return new Error(`${prefix} unapproved origin "${origin}".${hint}`);
  };

  const postCapRefusal = (): Error =>
    new Error(
      `Security violation: refusing credential submission — login made more than ${MAX_LOGIN_POST_REQUESTS} POST requests (307/308 redirect replays included).`
    );

  // The firewall records every block that ends the login here and wakes any wait that is in
  // progress, so a blocked redirect (meta-refresh, JS location, step-1 hand-off, post-submit 3xx)
  // or a POST over the cap is reported as the refusal it is, immediately, instead of surfacing
  // later as a login timeout.
  type LoginBlock = { kind: 'origin'; origin: string } | { kind: 'post-cap' } | { kind: 'unsafe-get' };
  let postCapExceeded = false;
  let signalLoginBlocked: (block: LoginBlock) => void = () => {};
  const loginBlocked = new Promise<LoginBlock>((resolve) => {
    signalLoginBlocked = resolve;
  });
  const markEgressBlocked = (origin: string): void => {
    abortedCrossOriginEgress = origin;
    signalLoginBlocked({ kind: 'origin', origin });
  };
  const markPostCapExceeded = (): void => {
    postCapExceeded = true;
    signalLoginBlocked({ kind: 'post-cap' });
  };
  const unsafeGetRefusal = (): Error =>
    new Error(
      'Security violation: refusing credential submission — login attempted a GET/HEAD request carrying credential data in the URL query.'
    );
  const markUnsafeGetCredential = (): void => {
    abortedUnsafeGetCredential = true;
    signalLoginBlocked({ kind: 'unsafe-get' });
  };
  const raceLoginBlocked = <T>(wait: Promise<T>, prefix: string): Promise<T> =>
    Promise.race([
      wait,
      loginBlocked.then((block): never => {
        throw block.kind === 'origin'
          ? unapprovedOriginRefusal(block.origin, prefix)
          : block.kind === 'unsafe-get'
            ? unsafeGetRefusal()
            : postCapRefusal();
      }),
    ]);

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
      markEgressBlocked(parsed.origin);
      await route.abort('accessdenied');
      return;
    }

    // Never permit credential-bearing GET/HEAD requests during login (blocks GET form / JS beacon leaks)
    if (
      (method === 'GET' || method === 'HEAD') &&
      urlCarriesCredentialInQuery(parsed, loginSecrets)
    ) {
      markUnsafeGetCredential();
      await route.abort('accessdenied');
      return;
    }

    // Every document (main frame, iframe, popup) must stay on approvedOrigins, before and after lockdown.
    if (resourceType === 'document' && !approvedOrigins.has(parsed.origin)) {
      markEgressBlocked(parsed.origin);
      await route.abort('accessdenied');
      return;
    }

    // Strict method control: block ALL unsafe requests before explicit submit click,
    // allow ONLY POST to approvedOrigins during submission (capped at MAX_LOGIN_POST_REQUESTS), never PUT/DELETE/PATCH.
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      if (!approvedOrigins.has(parsed.origin)) {
        markEgressBlocked(parsed.origin);
        await route.abort('accessdenied');
        return;
      }
      if (!loginSubmitAllowed || method !== 'POST') {
        await route.abort('blockedbyclient');
        return;
      }
      if (loginPostCount >= MAX_LOGIN_POST_REQUESTS) {
        markPostCapExceeded();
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

    // Every login request is fulfilled through the pinned path, whatever the host or private-target
    // policy: it connects to the address validated above (no DNS rebinding between check and
    // connect) and it follows redirects itself, so each hop passes assertRedirectAllowed. On
    // route.continue() Chromium follows a 307 natively and the hop never reaches this firewall,
    // which let an approved origin bounce the credential POST to an outside origin.
    if (validated.pinnedAddresses.length === 0) {
      await route.abort('namenotresolved');
      return;
    }

    try {
      await fulfillViaPinnedAddress(route, context, validated, {
        networkPolicy,
        readOnlyMode: false,
        assertRedirectAllowed: (nextUrl, nextMethod) => {
          if (!approvedOrigins.has(nextUrl.origin)) {
            markEgressBlocked(nextUrl.origin);
            throw new Error(
              `Network policy violation: unapproved login redirect origin "${nextUrl.origin}".`
            );
          }
          if (
            (nextMethod === 'GET' || nextMethod === 'HEAD') &&
            urlCarriesCredentialInQuery(nextUrl, loginSecrets)
          ) {
            markUnsafeGetCredential();
            throw new Error(
              'Network policy violation: login redirect places credential material in query string.'
            );
          }
          if (
            nextMethod !== 'GET' &&
            nextMethod !== 'HEAD' &&
            nextMethod !== 'OPTIONS' &&
            (!loginSubmitAllowed || nextMethod !== 'POST')
          ) {
            throw new Error(`Network policy violation: disallowed ${nextMethod} login redirect.`);
          }
          // A 307/308 replays the credential POST to the next hop: it is another POST and counts.
          if (nextMethod === 'POST') {
            if (loginPostCount >= MAX_LOGIN_POST_REQUESTS) {
              markPostCapExceeded();
              throw new Error(
                `Network policy violation: login POST redirect replay exceeds MAX_LOGIN_POST_REQUESTS (${MAX_LOGIN_POST_REQUESTS}).`
              );
            }
            loginPostCount += 1;
          }
        },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      await abortUnlessSettled(route, /Network policy violation/i.test(msg) ? 'accessdenied' : 'failed');
    }
  };

  await context.route('**/*', loginFirewall);
  const page = await context.newPage();
  let latestDocResponse: PlaywrightResponse | null = null;
  page.on('response', (res) => {
    if (
      res.request().isNavigationRequest() &&
      res.frame() === page.mainFrame() &&
      res.headers()['x-qulib-pinned-redirect'] !== '1'
    ) {
      latestDocResponse = res;
    }
  });

  let landedUrl: string | undefined;

  try {
    let navRes: PlaywrightResponse | null;
    try {
      navRes = await page.goto(auth.loginUrl, {
        timeout: timeoutMs,
        waitUntil: 'domcontentloaded',
      });
    } catch (err) {
      // A redirect hop the firewall refused aborts the navigation itself; report the policy reason.
      if (abortedCrossOriginEgress) {
        throw unapprovedOriginRefusal(
          abortedCrossOriginEgress,
          'Refusing credential interaction: login redirected or attempted egress to'
        );
      }
      // Playwright's message quotes the full login URL; strip its query, fragment and token paths.
      const safe = new Error(redactSecretsInText(err instanceof Error ? err.message : String(err)));
      if (err instanceof Error) safe.name = err.name;
      throw safe;
    }
    if (navRes?.headers()['x-qulib-pinned-redirect'] === '1' && !latestDocResponse) {
      await page
        .waitForResponse(
          (r) =>
            r.request().isNavigationRequest() &&
            r.frame() === page.mainFrame() &&
            r.headers()['x-qulib-pinned-redirect'] !== '1',
          { timeout: Math.min(timeoutMs, 8000) }
        )
        .catch(() => {});
      await page
        .waitForLoadState('domcontentloaded', { timeout: Math.min(timeoutMs, 5000) })
        .catch(() => {});
    }

    if (abortedCrossOriginEgress) {
      throw unapprovedOriginRefusal(
        abortedCrossOriginEgress,
        'Refusing credential interaction: login redirected or attempted egress to'
      );
    }

    // A native 3xx followed inside route.continue() can land the main frame on an origin the
    // firewall never saw as a document request; refuse it here, before any credential entry.
    const postGotoUrl = new URL(page.url());
    if (!approvedOrigins.has(postGotoUrl.origin)) {
      throw unapprovedOriginRefusal(
        postGotoUrl.origin,
        'Refusing credential interaction: login redirected to'
      );
    }

    const visibleLocator = (sel: string) => page.locator(sel).filter({ visible: true }).first();

    // Deterministically wait for the username/email input to mount (supports async SPA & Azure B2C <div id="api"> injection)
    await raceLoginBlocked(
      visibleLocator(usernameSelector).waitFor({ state: 'visible', timeout: timeoutMs }),
      'Refusing credential interaction: login redirected or attempted egress to'
    );

    if (abortedCrossOriginEgress) {
      throw unapprovedOriginRefusal(
        abortedCrossOriginEgress,
        'Refusing credential interaction: login redirected or attempted egress to'
      );
    }

    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'post-navigation before username fill');
    await assertEffectiveFormActionsApproved(
      page,
      {
        username: usernameSelector,
        password: passwordSelector,
        submit: submitSelector,
      },
      approvedOrigins,
      'pre-fill'
    );

    // Enter strict origin-only egress lockdown BEFORE filling any credential field
    credentialLockdownActive = true;

    await visibleLocator(usernameSelector).fill(auth.credentials.username, { timeout: timeoutMs });
    if (abortedCrossOriginEgress) {
      throw new Error(
        `Refusing credential interaction: login attempted egress to unapproved origin "${abortedCrossOriginEgress}".`
      );
    }

    const passwordVisibleOnStep1 = await visibleLocator(passwordSelector)
      .isVisible()
      .catch(() => false);

    if (passwordVisibleOnStep1) {
      // 1-screen login flow
      assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before password fill');
      await visibleLocator(passwordSelector).fill(auth.credentials.password, { timeout: timeoutMs });
    } else {
      // 2-step sign-in flow: Email -> Next -> deterministically wait for password input -> Password -> Submit
      assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before step-1 next click');
      await assertEffectiveFormActionsApproved(
        page,
        {
          username: usernameSelector,
          submit: nextSelector,
        },
        approvedOrigins,
        'pre-step1-submit'
      );

      loginSubmitAllowed = true;
      await visibleLocator(nextSelector).click({ timeout: timeoutMs });

      if (abortedUnsafeGetCredential) {
        throw new Error(
          'Security violation: refusing credential submission — step-1 login attempted a GET/HEAD request carrying credential data in the URL query.'
        );
      }
      if (abortedCrossOriginEgress) {
        throw new Error(
          `Refusing credential submission: step-1 login attempted egress or redirect to unapproved origin "${abortedCrossOriginEgress}".`
        );
      }

      await raceLoginBlocked(
        visibleLocator(passwordSelector).waitFor({ state: 'visible', timeout: timeoutMs }),
        'Refusing credential submission: step-1 login attempted egress or redirect to'
      );
      loginSubmitAllowed = false;

      if (abortedCrossOriginEgress) {
        throw new Error(
          `Refusing credential interaction: step-2 login attempted egress to unapproved origin "${abortedCrossOriginEgress}".`
        );
      }

      assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before step-2 password fill');
      await assertEffectiveFormActionsApproved(
        page,
        {
          password: passwordSelector,
          submit: submitSelector,
        },
        approvedOrigins,
        'pre-step2-fill'
      );

      await visibleLocator(passwordSelector).fill(auth.credentials.password, { timeout: timeoutMs });
    }

    if (abortedCrossOriginEgress) {
      throw new Error(
        `Refusing credential submission: login attempted egress to unapproved origin "${abortedCrossOriginEgress}".`
      );
    }

    assertApprovedAuthOrigin(page.url(), approvedOrigins, 'before login submit');
    await assertEffectiveFormActionsApproved(
      page,
      {
        username: usernameSelector,
        password: passwordSelector,
        submit: submitSelector,
      },
      approvedOrigins,
      'pre-submit'
    );

    const preSubmitOrigin = new URL(page.url()).origin;
    const expectedAppOrigin = targetBaseUrl ? assertHttpUrl(targetBaseUrl, 'targetBaseUrl').origin : null;

    loginSubmitAllowed = true;
    await visibleLocator(submitSelector).click({ timeout: timeoutMs });

    const urlFragment = auth.successIndicator?.urlContains;
    const visibleSelector = auth.successIndicator?.selectorVisible;

    if (urlFragment) {
      await raceLoginBlocked(
        page.waitForURL((url) => url.toString().includes(urlFragment), { timeout: timeoutMs }),
        'Refusing credential submission: post-submit traffic targeted'
      );
    } else if (expectedAppOrigin && preSubmitOrigin !== expectedAppOrigin) {
      // Cross-origin IdP / OIDC / Azure B2C form_post flow: deterministically wait until callback returns to app origin
      await raceLoginBlocked(
        page.waitForURL((url) => url.origin === expectedAppOrigin, { timeout: timeoutMs }),
        'Refusing credential submission: post-submit traffic targeted'
      );
    } else if (!visibleSelector) {
      // Same-origin login without explicit successIndicator: let XHR / redirect Set-Cookie settle deterministically
      await page
        .waitForLoadState('networkidle', { timeout: Math.min(timeoutMs, 1500) })
        .catch(() => {});
    }

    if (visibleSelector) {
      await raceLoginBlocked(
        page.waitForSelector(visibleSelector, { timeout: timeoutMs, state: 'visible' }),
        'Refusing credential submission: post-submit traffic targeted'
      );
    }

    if (abortedUnsafeGetCredential) {
      throw new Error(
        'Security violation: refusing credential submission — login attempted a GET/HEAD request carrying credential data in the URL query.'
      );
    }
    if (postCapExceeded) {
      throw postCapRefusal();
    }
    if (abortedCrossOriginEgress) {
      throw new Error(
        `Refusing credential submission: post-submit traffic targeted unapproved origin "${abortedCrossOriginEgress}".`
      );
    }

    landedUrl = page.url();
  } finally {
    await page.close();
    // A script on the login origin can open a same-origin popup that keeps the typed password and
    // waits for the lockdown to lift. Close every page the login created (repeating until none is
    // left, since a closing page may still open another) before the firewall comes off.
    for (let round = 0; round < 10 && context.pages().length > 0; round++) {
      await Promise.all(context.pages().map((p) => p.close().catch(() => {})));
    }
    if (context.pages().length > 0) {
      await context.close().catch(() => {});
      throw new Error('Security violation: login-created pages could not be closed before lifting the credential lockdown.');
    }
    await context.unroute('**/*', loginFirewall);
  }

  return {
    context,
    approvedOrigins: [...approvedOrigins],
    landedUrl,
  };
}

export async function createAuthenticatedContext(
  browser: Browser,
  auth: AuthConfig | undefined,
  timeoutMs: number,
  targetBaseUrl?: string,
  networkPolicy?: BrowserNetworkPolicy
): Promise<BrowserContext> {
  const result = await createAuthenticatedContextInternal(
    browser,
    auth,
    timeoutMs,
    targetBaseUrl,
    networkPolicy
  );
  return result.context;
}

export interface BootstrapStorageStateOptions {
  auth: FormLoginAuthConfig;
  targetUrl?: string;
  outPath?: string;
  timeoutMs?: number;
  networkPolicy?: BrowserNetworkPolicy;
  enableFakeMediaStream?: boolean;
}

export interface BootstrapStorageStateResult {
  storageState: RawPlaywrightStorageState;
  approvedOrigins: string[];
  landedUrl?: string;
  savedPath?: string;
  keptOrigins: string[];
  keptCookies: number;
}

/**
 * Authenticates via `createAuthenticatedContext` (supporting 1-screen, 2-step, XHR/B2C,
 * and OIDC/SSO `form_post` redirects), filters cookies/localStorage strictly to
 * `approvedOrigins`, and optionally writes an owner-only (`0600`) Playwright
 * `storageState.json` file.
 */
export async function bootstrapAuthenticatedStorageState(
  options: BootstrapStorageStateOptions
): Promise<BootstrapStorageStateResult> {
  return runWithSecretTaint(async () => {
    const effectiveTargetUrl = options.targetUrl ?? options.auth.loginUrl;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const browser = await launchBrowser({
      enableFakeMediaStream: options.enableFakeMediaStream === true,
    });

    try {
      const { context, approvedOrigins, landedUrl } = await createAuthenticatedContextInternal(
        browser,
        options.auth,
        timeoutMs,
        effectiveTargetUrl,
        options.networkPolicy
      );
      try {
        const rawState = (await context.storageState()) as RawPlaywrightStorageState;
        for (const c of rawState.cookies) {
          if (c.value && shouldTaintStorageEntry(c.name, c.value)) {
            registerTaintedSecret(c.value, { priority: 'high', bypassHeuristics: true });
          }
        }
        if (options.outPath) {
          const saved = await filterAndSaveStorageState(rawState, {
            outPath: options.outPath,
            targetUrl: effectiveTargetUrl,
            allowedOrigins: approvedOrigins,
          });
          const inspected = inspectAndFilterStorageState(
            rawState,
            effectiveTargetUrl,
            approvedOrigins
          );
          return {
            storageState: inspected.filtered,
            approvedOrigins,
            landedUrl,
            savedPath: saved.savedPath,
            keptOrigins: saved.keptOrigins,
            keptCookies: saved.keptCookies,
          };
        }

        const inspected = inspectAndFilterStorageState(rawState, effectiveTargetUrl, approvedOrigins);
        return {
          storageState: inspected.filtered,
          approvedOrigins,
          landedUrl,
          keptOrigins: inspected.filtered.origins.map((o) => o.origin),
          keptCookies: inspected.filtered.cookies.length,
        };
      } finally {
        await context.close();
      }
    } finally {
      await browser.close();
    }
  });
}
