import type { Page, Route as PwRoute } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import type { A11yViolationSchema, NoOpControl } from '../../schemas/route-inventory.schema.js';
import type { z } from 'zod';
import { redactSecretsInText } from '../../security/url-safety.js';

type A11yViolation = z.infer<typeof A11yViolationSchema>;

export const DESTRUCTIVE_OR_MUTATING_VERB_RE =
  /\b(delete|remove|destroy|drop|reset|wipe|clear|logout|log\s*out|sign\s*out|pay|purchase|checkout|charge|buy|cancel|unsubscribe|revoke|send|submit|save|create|update|publish|deploy|archive|invite)\b/i;

export interface StatefulCandidate {
  qulibIdx: number;
  selector: string;
  label: string;
  triggerKind: NoOpControl['triggerKind'];
}

export interface StatefulExploreResult {
  interactionsExercised: number;
  noOpControls: NoOpControl[];
  discoveredLinks: string[];
  additionalA11yViolations: A11yViolation[];
}

export function isSafeNonDestructiveLabel(combinedText: string): boolean {
  return !DESTRUCTIVE_OR_MUTATING_VERB_RE.test(combinedText);
}

const DISCOVER_CANDIDATES_SCRIPT = `((maxCount) => {
  const destructiveRe = /\\b(delete|remove|destroy|drop|reset|wipe|clear|logout|log\\s*out|sign\\s*out|pay|purchase|checkout|charge|buy|cancel|unsubscribe|revoke|send|submit|save|create|update|publish|deploy|archive|invite)\\b/i;

  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
    if (el.closest && el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width >= 4 && r.height >= 4;
  };

  const describeEl = (el) => {
    const tag = el.tagName.toLowerCase();
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-cy');
    if (testId) return tag + '[data-testid="' + testId.slice(0, 40) + '"]';
    if (el.id) return tag + '#' + String(el.id).slice(0, 40);
    const role = el.getAttribute('role');
    return role ? tag + '[role="' + role + '"]' : tag;
  };

  const query = [
    '[role="tab"][aria-selected="false"]',
    '[aria-expanded="false"]:not(a[href])',
    '[aria-haspopup="dialog"]:not(a[href])',
    'details:not([open]) > summary',
  ].join(', ');

  const nodes = Array.from(document.querySelectorAll(query));
  const candidates = [];
  let idx = 0;

  for (let i = 0; i < nodes.length && candidates.length < maxCount; i++) {
    const el = nodes[i];
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    if (tag === 'a') {
      const href = (el.getAttribute('href') || '').trim();
      if (href && !href.startsWith('#')) continue;
    }
    const typeAttr = (el.getAttribute('type') || '').toLowerCase();
    if (typeAttr === 'submit' || typeAttr === 'reset') continue;
    const role = (el.getAttribute('role') || '').toLowerCase();
    if (el.closest('form') && role !== 'tab') continue;

    const label = (
      (el.getAttribute('aria-label') || '') + ' ' +
      (el.innerText || el.textContent || '')
    ).replace(/\\s+/g, ' ').trim().slice(0, 64);

    const fingerprint = [
      label,
      el.id || '',
      el.getAttribute('name') || '',
      el.getAttribute('data-testid') || '',
    ].join(' ');

    if (destructiveRe.test(fingerprint)) continue;

    let triggerKind = 'disclosure';
    if (role === 'tab') triggerKind = 'tab';
    else if (el.hasAttribute('aria-haspopup')) triggerKind = 'dialog';
    else if (tag === 'summary') triggerKind = 'details';

    idx += 1;
    el.setAttribute('data-qulib-probe-idx', String(idx));
    candidates.push({
      qulibIdx: idx,
      selector: describeEl(el),
      label: label || describeEl(el),
      triggerKind,
    });
  }

  return candidates;
})`;

const SNAPSHOT_STATE_SCRIPT = `((probeIdx) => {
  const el = document.querySelector('[data-qulib-probe-idx="' + probeIdx + '"]');
  const ariaSelected = el ? el.getAttribute('aria-selected') : null;
  const ariaExpanded = el ? el.getAttribute('aria-expanded') : null;
  const detailsParent = el && el.closest ? el.closest('details') : null;
  const detailsOpen = detailsParent ? detailsParent.hasAttribute('open') : null;
  const visibleDialogs = Array.from(document.querySelectorAll('[role="dialog"], dialog[open], [aria-modal="true"]')).filter((d) => {
    const cs = window.getComputedStyle(d);
    const r = d.getBoundingClientRect();
    return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  }).length;
  const root = document.body;
  const text = root ? (root.innerText || '').replace(/\\s+/g, ' ').trim() : '';
  const visibleControls = root ? root.querySelectorAll('button, a[href], input, [role="tabpanel"], [role="menu"], [role="menuitem"]').length : 0;
  return {
    ariaSelected,
    ariaExpanded,
    detailsOpen,
    visibleDialogs,
    textLen: text.length,
    textHead: text.slice(0, 240),
    textTail: text.slice(-240),
    visibleControls,
  };
})`;

interface DomInteractionSnapshot {
  ariaSelected: string | null;
  ariaExpanded: string | null;
  detailsOpen: boolean | null;
  visibleDialogs: number;
  textLen: number;
  textHead: string;
  textTail: string;
  visibleControls: number;
}

function didDomStateChange(before: DomInteractionSnapshot, after: DomInteractionSnapshot): boolean {
  return (
    before.ariaSelected !== after.ariaSelected ||
    before.ariaExpanded !== after.ariaExpanded ||
    before.detailsOpen !== after.detailsOpen ||
    before.visibleDialogs !== after.visibleDialogs ||
    before.textLen !== after.textLen ||
    before.textHead !== after.textHead ||
    before.textTail !== after.textTail ||
    before.visibleControls !== after.visibleControls
  );
}

/**
 * Exercise bounded, mutation-safe in-page UI states (tabs, disclosures, dialogs, <details>)
 * to uncover hidden console/5xx crashes, hidden WCAG violations, newly revealed links,
 * and dead no-op interactive controls.
 */
export async function explorePageStatefulUi(
  page: Page,
  options: {
    maxInteractions?: number;
    readOnlyMode?: boolean;
    authenticated?: boolean;
  } = {}
): Promise<StatefulExploreResult> {
  const maxInteractions = options.maxInteractions ?? 5;
  const readOnlyMode = options.readOnlyMode ?? true;
  const authenticated = options.authenticated === true;

  if (maxInteractions <= 0) {
    return {
      interactionsExercised: 0,
      noOpControls: [],
      discoveredLinks: [],
      additionalA11yViolations: [],
    };
  }

  let candidates: StatefulCandidate[] = [];
  try {
    candidates = (await page.evaluate(
      `${DISCOVER_CANDIDATES_SCRIPT}(${maxInteractions})`
    )) as StatefulCandidate[];
  } catch {
    return {
      interactionsExercised: 0,
      noOpControls: [],
      discoveredLinks: [],
      additionalA11yViolations: [],
    };
  }

  if (candidates.length === 0) {
    return {
      interactionsExercised: 0,
      noOpControls: [],
      discoveredLinks: [],
      additionalA11yViolations: [],
    };
  }

  let observedNetworkCalls = 0;
  const onRequest = () => {
    observedNetworkCalls += 1;
  };
  page.on('request', onRequest);

  const mutationFirewall = async (route: PwRoute) => {
    const method = route.request().method().toUpperCase();
    if (readOnlyMode && method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      await route.abort('blockedbyclient');
      return;
    }
    // CRITICAL: use route.fallback() — NOT route.continue() — so every non-aborted
    // request chains into context.route (installContextSecurityFirewall & DNS pinning).
    await route.fallback();
  };

  if (readOnlyMode) {
    await page.route('**/*', mutationFirewall);
  }

  const initialUrl = page.url();
  let interactionsExercised = 0;
  const noOpControls: NoOpControl[] = [];
  const discoveredLinkSet = new Set<string>();
  const a11yById = new Map<string, A11yViolation>();

  try {
    for (const candidate of candidates) {
      if (!isSafeNonDestructiveLabel(candidate.label)) continue;

      const loc = page.locator(`[data-qulib-probe-idx="${candidate.qulibIdx}"]`).first();
      const visible = await loc.isVisible().catch(() => false);
      if (!visible) continue;

      const beforeSnap = (await page.evaluate(
        `${SNAPSHOT_STATE_SCRIPT}(${candidate.qulibIdx})`
      )) as DomInteractionSnapshot;
      const reqBefore = observedNetworkCalls;

      try {
        await loc.click({ timeout: 1500 });
        interactionsExercised += 1;
      } catch {
        continue;
      }

      await page.waitForTimeout(120);

      // If an unexpected client-side route push occurred, return to initial route cleanly
      if (page.url().split('#')[0] !== initialUrl.split('#')[0]) {
        await page.goto(initialUrl, { waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {});
        break;
      }

      const afterSnap = (await page.evaluate(
        `${SNAPSHOT_STATE_SCRIPT}(${candidate.qulibIdx})`
      )) as DomInteractionSnapshot;
      const networkFired = observedNetworkCalls > reqBefore;

      if (!didDomStateChange(beforeSnap, afterSnap) && !networkFired) {
        const safeSelector = redactSecretsInText(candidate.selector);
        // On authenticated crawls, never propagate raw target DOM labels (which may
        // echo script-readable cookies/session tokens) into gap reasons or LLM prompts.
        const safeLabel = authenticated
          ? `[authenticated ${candidate.triggerKind}]`
          : redactSecretsInText(candidate.label);
        noOpControls.push({
          selector: safeSelector,
          label: safeLabel,
          triggerKind: candidate.triggerKind,
        });
        continue;
      }

      // Harvest newly revealed internal links
      const hrefs = (await page
        .evaluate(`Array.from(document.querySelectorAll('a[href]')).map((a) => a.href).filter(Boolean)`)
        .catch(() => [])) as string[];
      for (const h of hrefs) discoveredLinkSet.add(h);

      // Scoped axe-core audit on newly revealed tabpanel or dialog
      try {
        const hasDialogOrPanel = await page
          .locator('[role="dialog"]:visible, dialog[open]:visible, [role="tabpanel"]:visible')
          .count();
        if (hasDialogOrPanel > 0) {
          const axeRes = await new AxeBuilder({ page })
            .include('[role="dialog"], dialog[open], [role="tabpanel"]')
            .withTags(['wcag2a', 'wcag2aa'])
            .analyze();
          for (const v of axeRes.violations) {
            if (!a11yById.has(v.id)) {
              a11yById.set(v.id, {
                id: v.id,
                impact: v.impact ?? 'unknown',
                helpUrl: v.helpUrl,
                nodeCount: v.nodes.length,
              });
            }
          }
        }
      } catch {
        // Ignore transient axe errors on rapidly closing overlays
      }

      // Dismiss modal dialog if we opened one so subsequent tabs remain reachable
      if (afterSnap.visibleDialogs > beforeSnap.visibleDialogs) {
        await page.keyboard.press('Escape').catch(() => {});
        await page.waitForTimeout(60);
      }
    }
  } finally {
    page.off('request', onRequest);
    if (readOnlyMode) {
      await page.unroute('**/*', mutationFirewall).catch(() => {});
    }
    await page
      .evaluate(
        `Array.from(document.querySelectorAll('[data-qulib-probe-idx]')).forEach((el) => el.removeAttribute('data-qulib-probe-idx'))`
      )
      .catch(() => {});
  }

  return {
    interactionsExercised,
    noOpControls,
    discoveredLinks: [...discoveredLinkSet],
    additionalA11yViolations: [...a11yById.values()],
  };
}
