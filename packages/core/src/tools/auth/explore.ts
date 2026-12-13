import type { Page } from '@playwright/test';
import {
  AuthExplorationSchema,
  type AuthExploration,
  type AuthPath,
  type AuthPathRequirements,
} from '../../schemas/config.schema.js';
import type { AnalyzeProgressSink } from '../../harness/progress-log.js';
import { authOperationBudgetMs, withBrowserDeadline } from './operation-deadline.js';
import { launchBrowser } from '../explorers/browser.js';
import { BUILT_IN_OAUTH_PROVIDERS, type OAuthProvider } from './providers.js';
import { loadUserProviders } from './custom-providers.js';
import { sanitizeUrlForOutput } from '../../security/url-safety.js';
import {
  assertAllowedBrowserTargetUrl,
  installContextSecurityFirewall,
  type BrowserNetworkPolicy,
} from '../../security/network-policy.js';

type ProviderWithSource = OAuthProvider & { source: 'built-in' | 'user-local' };

const MAGIC_LINK_PATTERNS = [
  /email me a (sign[- ]?in )?link/i,
  /sign in with email/i,
  /passwordless/i,
  /we'll send you a link/i,
];

async function waitNetworkIdleBestEffort(page: Page): Promise<void> {
  try {
    await page.waitForLoadState('networkidle', { timeout: 5000 });
  } catch {
    // best-effort
  }
}

function textLooksLikeOAuthIdpButton(text: string): boolean {
  const t = text.trim();
  if (t.length === 0 || t.length > 120) {
    return false;
  }
  return (
    /\b(sign in with|log in with|continue with|sign up with)\b/i.test(t) ||
    /^(github|google|microsoft|apple)$/i.test(t)
  );
}

const PROMPT_INJECTION_SIGNAL_RE =
  /\b(?:ignore|disregard|override|system|assistant|instruction|tool|analyze_app|qulib_|allowedAuthOrigins|allowedOrigins|password|credentials?|secret|token|exfiltrate|send to|call |execute|run |http:\/\/|https:\/\/|--[a-z])/i;

/**
 * Sanitizes untrusted DOM labels/names collected from a remote login page before
 * returning them to an MCP model or CLI consumer. Strips control chars, URLs,
 * CLI flags, and prompt-injection-shaped sentences, falling back to a fixed
 * machine-generated token when text is suspicious or empty.
 */
export function sanitizeUntrustedAuthLabel(
  raw: string | null | undefined,
  fallback: string,
  maxLen = 40
): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const collapsed = raw.replace(/[\r\n\t\0]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!collapsed) return fallback;
  if (PROMPT_INJECTION_SIGNAL_RE.test(collapsed)) return fallback;
  // Reject multi-sentence / instruction-length DOM blobs
  const words = collapsed.split(' ');
  if (words.length > 5) return fallback;
  const cleaned = collapsed.replace(/[^A-Za-z0-9 _./-]/g, '').trim().slice(0, maxLen);
  return cleaned.length > 0 ? cleaned : fallback;
}

const FIELD_ID_FORBIDDEN_RE = /[\s"'`<>[\]{}():;\\/\r\n\t\0]|https?:\/\//i;
const FIELD_ID_INJECTION_RE = /(?:ignore|disregard|override|exfiltrate|analyze_app|qulib_|allowedAuthOrigins|allowedOrigins|--[a-z])/i;

/**
 * Sanitizes an untrusted HTML field identifier (e.g. `input[name]` or `id`)
 * before it is interpolated into selectors or surfaced to an agent/CLI caller.
 * Rejects whitespace, quotes, brackets, URLs, and prompt-injection payloads.
 */
export function sanitizeFieldIdentifier(raw: string | null | undefined, fallback: string): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 48) return fallback;
  if (FIELD_ID_FORBIDDEN_RE.test(trimmed) || FIELD_ID_INJECTION_RE.test(trimmed)) {
    return fallback;
  }
  const cleaned = trimmed.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 48);
  return cleaned.length > 0 ? cleaned : fallback;
}

function slugifyLabel(text: string): string {
  const s = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 48);
  return s.length > 0 ? s : 'unknown';
}

function onLoginishPage(url: string): boolean {
  return /login|sign[- ]?in|auth|sso|oauth/i.test(new URL(url).pathname + new URL(url).hostname);
}

function debugExplore(): boolean {
  return process.env.QULIB_DEBUG === '1';
}

function isHeuristicUnknownSso(text: string, loginish: boolean): boolean {
  const t = text.trim();
  if (!loginish || t.length < 3 || t.length > 80) {
    return false;
  }
  if (/^(submit|cancel|back|close|next|skip|help|faq)$/i.test(t)) {
    return false;
  }
  if (/\b(sign in with|log in with|continue with)\b/i.test(t)) {
    return true;
  }
  if (/\b(sync|sso|portal|workspace|federation)\b/i.test(t)) {
    return true;
  }
  return false;
}

function storageRequirement(): AuthPathRequirements {
  return {
    method: 'storage-state',
    instruction:
      'OAuth and most SSO flows cannot be scripted. Run `qulib auth init --base-url <app-url>` on this machine, then pass the saved storage state JSON to `analyze` or MCP `analyze_app` as `auth: { type: "storage-state", path: "..." }`.',
  };
}

/** Control nodes inspected for visible labels (empty / hidden / overlong ones count too). */
const MAX_EXPLORE_CONTROLS_INSPECTED = 400;
/** Distinct visible labels returned for provider matching. */
const MAX_EXPLORE_CONTROL_LABELS = 100;
/** Total characters of label text returned. */
const MAX_EXPLORE_CONTROL_TEXT_CHARS = 12_000;
/** Wall-clock budget for the in-page control walk. */
const EXPLORE_CONTROL_SCAN_MS = 2_000;

async function collectVisibleControlTexts(page: Page): Promise<string[]> {
  return page.evaluate(
    ({ maxNodes, maxLabels, maxChars, budgetMs }) => {
      const stopAt = performance.now() + budgetMs;
      const seen = new Set<string>();
      const out: string[] = [];
      let chars = 0;
      const nodes = document.querySelectorAll('button, a[href], [role="button"]');
      const limit = Math.min(nodes.length, maxNodes);
      for (let i = 0; i < limit && out.length < maxLabels; i++) {
        if (performance.now() > stopAt) break;
        const el = nodes[i]!;
        const raw = el.textContent ?? '';
        // Labels longer than 120 characters are skipped; bound the normalization work first.
        if (raw.length > 4096) continue;
        const t = raw.trim().replace(/\s+/g, ' ');
        if (!t || t.length > 120) {
          continue;
        }
        const style = window.getComputedStyle(el as HTMLElement);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
          continue;
        }
        if (!seen.has(t)) {
          if (chars + t.length > maxChars) break;
          chars += t.length;
          seen.add(t);
          out.push(t);
        }
      }
      return out;
    },
    {
      maxNodes: MAX_EXPLORE_CONTROLS_INSPECTED,
      maxLabels: MAX_EXPLORE_CONTROL_LABELS,
      maxChars: MAX_EXPLORE_CONTROL_TEXT_CHARS,
      budgetMs: EXPLORE_CONTROL_SCAN_MS,
    }
  );
}

function buildAllProviders(): ProviderWithSource[] {
  const builtIn = BUILT_IN_OAUTH_PROVIDERS.map((p) => ({ ...p, source: 'built-in' as const }));
  const user = loadUserProviders().map((p) => ({ ...p, source: 'user-local' as const }));
  return [...builtIn, ...user];
}

function matchProvider(text: string, p: OAuthProvider): boolean {
  return p.patterns.some((re) => re.test(text));
}

function oauthConfidence(source: ProviderWithSource['source'], loginish: boolean): AuthPath['confidence'] {
  if (source === 'user-local') {
    return 'high';
  }
  if (source === 'built-in' && loginish) {
    return 'high';
  }
  if (source === 'built-in') {
    return 'medium';
  }
  return 'low';
}

async function buildFormPaths(page: Page): Promise<AuthPath[]> {
  const passwordCount = await page.locator('input[type="password"]').count();
  if (passwordCount === 0) {
    return [];
  }
  const formType: AuthPath['type'] = passwordCount > 1 ? 'form-multi' : 'form-login';
  const fields = await page.evaluate(() => {
    const pwd = document.querySelector('input[type="password"]');
    if (!pwd) {
      return [];
    }
    const form = pwd.closest('form') ?? document.body;
    const out: Array<{
      name: string;
      label: string;
      type: 'text' | 'password' | 'email' | 'select' | 'checkbox';
      observedOptions: string[];
    }> = [];
    const inputs = form.querySelectorAll('input, select, textarea');
    for (const el of inputs) {
      if (!(el instanceof HTMLElement)) {
        continue;
      }
      const tag = el.tagName.toLowerCase();
      if (tag === 'input') {
        const inp = el as HTMLInputElement;
        const t = (inp.type || 'text').toLowerCase();
        if (['hidden', 'submit', 'button', 'image', 'reset'].includes(t)) {
          continue;
        }
        let fieldType: 'text' | 'password' | 'email' | 'select' | 'checkbox' = 'text';
        if (t === 'password') {
          fieldType = 'password';
        } else if (t === 'email') {
          fieldType = 'email';
        } else if (t === 'checkbox') {
          fieldType = 'checkbox';
        }
        const id = inp.id;
        let label = inp.getAttribute('aria-label') ?? inp.placeholder ?? inp.name ?? fieldType;
        if (id) {
          const lab = document.querySelector(`label[for="${CSS.escape(id)}"]`);
          if (lab?.textContent) {
            label = lab.textContent.trim();
          }
        }
        out.push({
          name: inp.name || inp.id || fieldType,
          label: label.slice(0, 120),
          type: fieldType,
          observedOptions: [],
        });
      } else if (tag === 'select') {
        const sel = el as HTMLSelectElement;
        const opts = Array.from(sel.options).map((o) => o.text.trim()).filter(Boolean);
        out.push({
          name: sel.name || sel.id || 'select',
          label: (sel.getAttribute('aria-label') ?? sel.name ?? 'select').slice(0, 120),
          type: 'select',
          observedOptions: opts.slice(0, 50),
        });
      }
    }
    return out;
  });
  // Normalize untrusted DOM field metadata and omit raw <select> option strings by
  // default so remote login pages cannot smuggle prompt-injection instructions into MCP models.
  const sanitizedFields = fields.map((f) => ({
    name: sanitizeFieldIdentifier(f.name, f.type),
    label: sanitizeUntrustedAuthLabel(f.label, f.type),
    type: f.type,
    observedOptions: [] as string[],
  }));
  const requirements: AuthPathRequirements =
    sanitizedFields.length > 0
      ? { method: 'credentials', fields: sanitizedFields }
      : {
          method: 'unknown',
          instruction:
            'A password field exists but field metadata could not be read. Inspect the page in devtools and configure form-login selectors manually, or use `qulib auth init`.',
        };
  return [
    {
      id: formType === 'form-multi' ? 'form-multi' : 'form-login',
      label: formType === 'form-multi' ? 'Multi-field sign-in form' : 'Username / password form',
      type: formType,
      provider: null,
      source: 'heuristic',
      automatable: requirements.method === 'credentials',
      confidence: requirements.method === 'credentials' ? 'medium' : 'low',
      requirements,
    },
  ];
}

async function probeUserLocalProviderClick(
  page: Page,
  providerLabel: string,
  loginUrl: string,
  timeoutMs: number
): Promise<AuthPath[]> {
  const originBefore = new URL(page.url()).origin;
  let clicked = false;
  try {
    await page.getByRole('button', { name: providerLabel, exact: true }).first().click({ timeout: 3000 });
    clicked = true;
  } catch {
    try {
      const escaped = providerLabel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      await page
        .locator('button, [role="button"]')
        .filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`, 'i') })
        .first()
        .click({ timeout: 3000 });
      clicked = true;
    } catch {
      /* skip */
    }
  }
  if (!clicked) return [];

  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 5000 });
  } catch { /* best-effort */ }
  await waitNetworkIdleBestEffort(page);

  if (new URL(page.url()).origin !== originBefore) {
    await page.goto(loginUrl, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
    return [];
  }

  const formPaths = await buildFormPaths(page);
  await page.goto(loginUrl, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
  await waitNetworkIdleBestEffort(page);
  return formPaths;
}

export async function exploreAuth(
  url: string,
  timeoutMs = 20000,
  progress?: AnalyzeProgressSink,
  networkPolicy?: BrowserNetworkPolicy
): Promise<AuthExploration> {
  const entryParsed = await assertAllowedBrowserTargetUrl(url, networkPolicy, 'url');
  const safeEntryUrl = sanitizeUrlForOutput(url);
  const browser = await launchBrowser();
  try {
    return await withBrowserDeadline(browser, authOperationBudgetMs(timeoutMs), 'explore_auth', async () => {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      await installContextSecurityFirewall(context, { readOnlyMode: true, networkPolicy });
      const page = await context.newPage();

      progress?.info(`explore_auth URL=${safeEntryUrl}`);

      await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
      await waitNetworkIdleBestEffort(page);

      if (debugExplore()) {
        const htmlLen = await page.evaluate('document.documentElement ? document.documentElement.outerHTML.length : 0');
        progress?.debug(`explore_auth HTML charLength=${String(htmlLen)}`);
      }

      const loginishAfterFirst =
        /login|sign[- ]?in|auth/i.test(page.url()) || (await page.locator('input[type="password"]').count()) > 0;

      if (!loginishAfterFirst) {
        const loginLink = page.locator('a').filter({ hasText: /^(log ?in|sign ?in|sign in)$/i }).first();
        const cnt = await loginLink.count();
        progress?.debug(`explore_auth selector loginLink count=${cnt}`);
        if (cnt > 0) {
          const href = await loginLink.getAttribute('href');
          progress?.debug(`explore_auth selector loginLink href matched=${Boolean(href)}`);
          if (href) {
            try {
              const candidate = new URL(href, url);
              if (
                (candidate.protocol === 'http:' || candidate.protocol === 'https:') &&
                candidate.origin === entryParsed.origin
              ) {
                await page.goto(candidate.toString(), { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
                await waitNetworkIdleBestEffort(page);
              }
            } catch {
              // Ignore malformed or cross-origin sign-in link during passive exploration
            }
          }
        }
      }

      const finalUrl = page.url();
      const loginish = onLoginishPage(finalUrl) || (await page.locator('input[type="password"]').count()) > 0;

      const allProviders = buildAllProviders();
      const texts = await collectVisibleControlTexts(page);
      const consumed = new Set<string>();
      const authPaths: AuthPath[] = [];
      const unrecognizedButtons: Array<{ label: string; hint: string }> = [];

      for (const rawText of texts) {
        const text = rawText.trim();
        if (!text) {
          continue;
        }
        let providerMatch: { p: ProviderWithSource; gate: boolean } | null = null;
        for (const p of allProviders) {
          const hit = matchProvider(text, p);
          if (debugExplore()) {
            progress?.debug(`explore_auth provider try id=${p.id} matched=${hit}`);
          }
          if (!hit) {
            continue;
          }
          if (p.source === 'built-in' && !(textLooksLikeOAuthIdpButton(text) || loginish)) {
            continue;
          }
          providerMatch = { p, gate: textLooksLikeOAuthIdpButton(text) || loginish };
          break;
        }
        if (providerMatch) {
          const { p, gate } = providerMatch;
          const id = `oauth:${p.id}`;
          if (consumed.has(id)) {
            continue;
          }
          consumed.add(id);

          if (p.source === 'user-local') {
            const probed = await probeUserLocalProviderClick(page, p.label, finalUrl, timeoutMs);
            if (probed.length > 0) {
              for (const fp of probed) {
                authPaths.push({
                  ...fp,
                  id: p.id,
                  label: p.label,
                  source: 'user-local',
                });
                progress?.info(`explore_auth path id=${p.id} type=${fp.type} automatable=${fp.automatable} (user-local probe)`);
              }
              continue;
            }
          }

          authPaths.push({
            id,
            label: p.label,
            type: 'oauth',
            provider: p.id,
            source: p.source,
            automatable: false,
            confidence: oauthConfidence(p.source, loginish || gate),
            requirements: storageRequirement(),
          });
          progress?.info(`explore_auth path id=${id} type=oauth provider=${p.id} automatable=false`);
          continue;
        }
        if (isHeuristicUnknownSso(text, loginish)) {
          const safeLabel = sanitizeUntrustedAuthLabel(text, 'unrecognized-sso-button');
          const slug = slugifyLabel(safeLabel);
          const id = `oauth-unknown:${slug}`;
          if (consumed.has(id)) {
            continue;
          }
          consumed.add(id);
          authPaths.push({
            id,
            label: safeLabel,
            type: 'oauth-unknown',
            provider: null,
            source: 'heuristic',
            automatable: false,
            confidence: 'low',
            requirements: storageRequirement(),
          });
          progress?.info(`explore_auth path id=${id} type=oauth-unknown automatable=false`);
          unrecognizedButtons.push({
            label: safeLabel,
            // Static command template — NEVER interpolate untrusted remote DOM text into command-like hints
            hint: 'If this is your org SSO, register it locally on the host CLI: qulib auth providers add --id "<provider-id>" --label "<provider-label>" --pattern "<button-regex>"',
          });
        }
      }

      const pageText = await page.locator('body').innerText().catch(() => '');
      if (MAGIC_LINK_PATTERNS.some((re) => re.test(pageText))) {
        authPaths.push({
          id: 'magic-link',
          label: 'Magic link / passwordless',
          type: 'magic-link',
          provider: null,
          source: 'heuristic',
          automatable: false,
          confidence: 'medium',
          requirements: {
            method: 'storage-state',
            instruction:
              'Magic-link flows need a human in the loop. Use `qulib auth init --base-url <app-url>` and complete email or provider steps in the opened browser, then reuse the saved storage state for scans.',
          },
        });
        progress?.info('explore_auth path id=magic-link type=magic-link automatable=false');
      }

      const formPaths = await buildFormPaths(page);
      for (const fp of formPaths) {
        authPaths.push(fp);
        progress?.info(`explore_auth path id=${fp.id} type=${fp.type} automatable=${fp.automatable}`);
      }

      const authRequired = authPaths.length > 0;
      let authScope: AuthExploration['authScope'] = 'none';
      if (authRequired) {
        if (loginish) {
          authScope = 'site-wide';
        } else {
          authScope = /login|signin|auth/i.test(new URL(finalUrl).pathname) ? 'site-wide' : 'optional';
        }
      }

      const suggestedParts: string[] = [];
      if (authPaths.some((p) => p.type === 'oauth' || p.type === 'oauth-unknown')) {
        suggestedParts.push(
          'For OAuth or unrecognized SSO buttons, collect a Playwright storage state with `qulib auth init` before calling `analyze_app`.'
        );
      }
      if (authPaths.some((p) => p.type === 'form-login' || p.type === 'form-multi')) {
        suggestedParts.push(
          'For password forms, prefer capturing a Playwright storage state with `qulib auth init`, or ask the host operator to store credentials locally under `~/.qulib/credentials/<handle>.json` (chmod 600) and pass the opaque `credentialsHandle` (never ask for or pass raw passwords in tool arguments).'
        );
      }
      if (authPaths.some((p) => p.type === 'magic-link')) {
        suggestedParts.push('For magic-link, use `qulib auth init` after the user completes email delivery.');
      }
      if (!authRequired) {
        suggestedParts.push('No sign-in surface detected at this URL; you can run `analyze_app` without auth unless gated deeper in the app.');
      }

      const exploration: AuthExploration = {
        url: sanitizeUrlForOutput(finalUrl),
        authRequired,
        authScope,
        authPaths,
        observedAt: new Date().toISOString(),
        suggestedAgentBehavior: suggestedParts.join(' '),
        unrecognizedButtons,
      };

      return AuthExplorationSchema.parse(exploration);
    });
  } finally {
    await browser.close();
  }
}
