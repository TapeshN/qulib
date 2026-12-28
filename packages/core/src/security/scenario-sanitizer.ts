import type { NeutralScenario, TestStep } from '../schemas/gap-analysis.schema.js';
import { getActiveTaintedSecrets, registerTaintedSecret } from './secret-taint.js';
import { redactSecretsInText, sanitizeUrlPathname } from './url-safety.js';

export const SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER = '{{REDACTED_CREDENTIAL}}';

const SENSITIVE_FIELD_RE =
  /(?:password|passwd|passcode|passphrase|recovery[-_ ]?phrase|seed[-_ ]?phrase|mnemonic|master[-_ ]?key|security[-_ ]?answer|client[-_ ]?secret|pwd|secret|api[-_]?key|apikey|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|session[-_]?id|otp|totp|mfa|cvv|cvc|ssn|pin[-_]?code|cookie|bearer|auth[-_]?code|credential|private[-_]?key|type\s*=\s*["']?password)/i;

const IDENTIFIER_FIELD_RE =
  /(?:e[-_]?mail|user[-_ ]?name|user[-_ ]?id|login[-_ ]?id|account|tenant|workspace|company|role|locale|language|remember)/i;

/**
 * Word-bounded explicit non-secret input semantics (intentionally excludes common
 * structural CSS wrapper tokens like `item`, `state`, `title`, `project`, `org`,
 * `tag`, `desc`, `url` so `.form-item #f2` or `[data-state="ready"] #f2` never
 * disables credential protection).
 */
const BENIGN_SEMANTIC_FIELD_RE =
  /\b(?:search|query|filter|hint|prompt|help|about|first[-_ ]?name|last[-_ ]?name|full[-_ ]?name|display[-_ ]?name|company|phone|tel|city|zip|postal|country|address|street|apartment|apt|suite|department|subject|headline|summary|feedback|comment|note|message|bio|quantity|qty|amount|price|website|coupon|promo|category|email|user[-_ ]?name|todo|task|nickname|slug|sku|order[-_ ]?id)\b/i;

const AUTH_FLOW_CONTEXT_RE =
  /\b(?:log[-_ ]?in|sign[-_ ]?in|sign[-_ ]?up|auth|authenticate|authentication|password|passwd|passphrase|recovery[-_ ]?phrase|seed[-_ ]?phrase|mnemonic|reset[-_ ]?password|forgot[-_ ]?password|credential|sso|mfa|otp|unlock|verify[-_ ]?identity)\b/i;

const SENSITIVE_QUERY_PARAM_RE =
  /^(?:token|access[_-]?token|id[_-]?token|refresh[_-]?token|api[_-]?key|apikey|key|secret|password|passwd|pwd|passphrase|sig|signature|auth|auth[_-]?token|code|magic[_-]?token|reset[_-]?token|invite[_-]?token|jwt|session|session[_-]?id|session[_-]?token|sid|bearer|cookie|xsrf[_-]?token|csrf[_-]?token|client[_-]?secret)$/i;

/** Credential words anywhere in a query name (`apiToken`, `accessKey`, `x-session-id`), beyond the exact names above. */
const CREDENTIAL_QUERY_NAME_PART_RE =
  /(?:token|secret|passw|pwd|passphrase|api[-_]?key|apikey|access[-_]?key|private[-_]?key|signature|auth|session|jwt|credential|bearer|cookie|csrf|xsrf|otp|nonce)/i;

const SECRET_LIKE_VALUE_RE =
  /^(?:Bearer\s+\S+|Basic\s+[A-Za-z0-9+/=]{8,}|Token\s+\S+|-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----|sk-[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|whsec_[A-Za-z0-9_-]{16,}|sq0[a-z]{3}-[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|sbp_[A-Za-z0-9]{20,}|dop_v1_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9._-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})$/i;

const EMAIL_VALUE_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Reserved DOM / test-framework / boilerplate words that must NOT be substring-tainted
 * across descriptions/code (even when a synthetic test uses e.g. value="password" — the
 * step value itself is still replaced with `{{REDACTED_CREDENTIAL}}`, but boilerplate
 * selectors `#password` or `import ... from '@playwright/test'` stay valid).
 */
const RESERVED_TAINT_SKIP_WORDS = new Set([
  'password',
  'passwd',
  'passcode',
  'login',
  'signin',
  'submit',
  'email',
  'username',
  'playwright',
  'cypress',
  'vitest',
  'supertest',
  'describe',
  'expect',
  'locator',
  'import',
  'export',
  'request',
  'response',
  'default',
  'system',
  'dashboard',
  'test',
  'page',
  'body',
  'form',
  'input',
  'button',
  'click',
  'fill',
  'type',
  'select',
  'visible',
  'hidden',
]);

function looksLikeOpaqueSelector(selector: string): boolean {
  const s = selector.trim();
  if (!s) return true;
  if (BENIGN_SEMANTIC_FIELD_RE.test(s) || IDENTIFIER_FIELD_RE.test(s)) return false;
  // Short/hashed IDs, nth-child/nth-of-type positional chains, CSS-in-JS classes, or generic input/field tokens
  if (
    /:nth-(?:child|of-type)\(/i.test(s) ||
    /(?:^|[#.[\s>])(?:f|field|input|txt|el|box|ctrl|x|a|b)[_-]?[0-9a-f]{1,8}\b/i.test(s) ||
    /^(?:#|\.)[a-z0-9_-]{1,12}$/i.test(s) ||
    /\.css-[a-z0-9]+/i.test(s) ||
    /^(?:input|form|div|span|section)[\s>+~.#[\]="'0-9a-z_-]*$/i.test(s)
  ) {
    return true;
  }
  return false;
}

function looksLikeHighEntropySecretValue(raw: string): boolean {
  const val = raw.trim();
  if (!val) return false;
  if (val.includes('REDACTED_CREDENTIAL') || val.includes('[REDACTED')) return false;
  if (SECRET_LIKE_VALUE_RE.test(val)) return true;
  if (EMAIL_VALUE_RE.test(val) || /^https?:\/\//i.test(val)) return false;
  if (/\s/.test(val) || val.length < 12) return false;
  let classes = 0;
  if (/[a-z]/.test(val)) classes += 1;
  if (/[A-Z]/.test(val)) classes += 1;
  if (/[0-9]/.test(val)) classes += 1;
  if (/[^a-zA-Z0-9]/.test(val)) classes += 1;
  return classes >= 3;
}

/**
 * True only when a typed value is verifiably non-secret: no selector names a sensitive field, the
 * value does not look like a secret, and some selector names an explicitly benign field (search,
 * quantity, country, ...) or an identifier field receiving an email address. Anything else is
 * treated as potential credential input by callers that cannot see the field itself (Recorder
 * imports), so an opaque `#f2` holding a low-entropy password never reaches generated source.
 */
export function isVerifiedBenignInputTarget(selectors: readonly string[], value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  const isBenignEmailField = EMAIL_VALUE_RE.test(trimmed) && selectors.some((s) => IDENTIFIER_FIELD_RE.test(s));
  if (isBenignEmailField) return true;
  if (selectors.some((s) => SENSITIVE_FIELD_RE.test(s))) return false;
  if (
    SECRET_LIKE_VALUE_RE.test(trimmed) ||
    looksLikeHighEntropySecretValue(trimmed) ||
    redactSecretsInText(value) !== value
  ) {
    return false;
  }
  return selectors.some((s) => BENIGN_SEMANTIC_FIELD_RE.test(s));
}

function addTaintCandidate(tainted: Set<string>, raw: string, registerGlobally = true): void {
  const trimmed = raw.trim();
  if (trimmed.length < 4) return;
  if (RESERVED_TAINT_SKIP_WORDS.has(trimmed.toLowerCase())) return;
  tainted.add(trimmed);
  if (registerGlobally) {
    registerTaintedSecret(trimmed, { priority: 'high' });
  }
}

function sanitizeScenarioPathOrUrl(rawTarget: string | undefined, taintedOut: Set<string>): string {
  if (!rawTarget || typeof rawTarget !== 'string') return rawTarget ?? '';
  const trimmed = rawTarget.trim();
  if (!trimmed) return rawTarget;

  const sanitizeQuery = (params: URLSearchParams): string => {
    const next = new URLSearchParams();
    for (const [k, v] of params.entries()) {
      if (
        SENSITIVE_QUERY_PARAM_RE.test(k) ||
        CREDENTIAL_QUERY_NAME_PART_RE.test(k) ||
        SECRET_LIKE_VALUE_RE.test(v.trim())
      ) {
        addTaintCandidate(taintedOut, v.trim());
        continue;
      }
      next.append(k, v);
    }
    const qs = next.toString();
    return qs ? `?${qs}` : '';
  };

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return rawTarget;
    }
    const [withoutHash] = trimmed.split('#');
    const qIdx = withoutHash!.indexOf('?');
    const rawPath = qIdx >= 0 ? withoutHash!.slice(0, qIdx) : withoutHash!;
    const safePath = sanitizeUrlPathname(rawPath, taintedOut);
    if (qIdx >= 0) {
      const safeSearch = sanitizeQuery(new URLSearchParams(withoutHash!.slice(qIdx + 1)));
      return `${safePath}${safeSearch}`;
    }
    return safePath;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return rawTarget;
    }
    if (parsed.password) {
      addTaintCandidate(taintedOut, parsed.password);
    }
    const safePath = sanitizeUrlPathname(parsed.pathname, taintedOut);
    const safeSearch = sanitizeQuery(parsed.searchParams);
    return `${parsed.protocol}//${parsed.host}${safePath}${safeSearch}`;
  } catch {
    return rawTarget;
  }
}

function scrubTaintedLiterals(text: string, tainted: ReadonlySet<string>): string {
  let out = redactSecretsInText(text);
  if (tainted.size === 0) return out;
  const sorted = [...tainted]
    .filter((s) => s.length >= 4 && !RESERVED_TAINT_SKIP_WORDS.has(s.toLowerCase()))
    .sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (out.includes(secret)) {
      out = out.split(secret).join(SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER);
    }
  }
  return out;
}

/** A key-press value that types one printable character (one code point, not a key name such as "Enter"). */
function isPrintableKeyValue(key: string | undefined): key is string {
  if (!key) return false;
  return [...key].length === 1 && !/[\u0000-\u001f\u007f]/.test(key);
}

/** Below this many consecutive printable keys, outside a credential context, a run reads as shortcuts. */
const MIN_TYPED_KEY_RUN = 4;

/**
 * Consecutive printable key-press steps on one target are typed text, not shortcuts. Each single
 * character passes every whole-value secret check, so a password recorded key by key would be
 * written out as an ordered series of `.type("x")` calls. Collapse such a run into one `type` step
 * carrying the credential placeholder whenever the field is sensitive, the flow is a credential
 * flow and the field is not explicitly benign, or the run is long enough to be typed text into a
 * field nothing marks as non-secret. Short shortcut runs (`j`, `k`) outside credential flows stay.
 */
function redactTypedKeyRuns(
  steps: readonly TestStep[],
  inAuthContext: boolean,
  tainted: Set<string>,
  warnings: string[]
): TestStep[] {
  const out: TestStep[] = [];
  let i = 0;
  while (i < steps.length) {
    const first = steps[i]!;
    if (first.action !== 'key-press' || !isPrintableKeyValue(first.value)) {
      out.push(first);
      i += 1;
      continue;
    }
    const target = first.target ?? '';
    let j = i;
    while (
      j < steps.length &&
      steps[j]!.action === 'key-press' &&
      isPrintableKeyValue(steps[j]!.value) &&
      (steps[j]!.target ?? '') === target
    ) {
      j += 1;
    }
    const run = steps.slice(i, j);
    const benign = BENIGN_SEMANTIC_FIELD_RE.test(target) || IDENTIFIER_FIELD_RE.test(target);
    const sensitive =
      SENSITIVE_FIELD_RE.test(target) || run.some((s) => SENSITIVE_FIELD_RE.test(s.description ?? ''));
    if (sensitive || (!benign && (inAuthContext || run.length >= MIN_TYPED_KEY_RUN))) {
      addTaintCandidate(tainted, run.map((s) => s.value).join(''));
      warnings.push(
        `steps ${i}-${j - 1} (key-press): replaced ${run.length} typed key(s) with ${SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER}`
      );
      out.push({
        action: 'type',
        ...(first.target !== undefined ? { target: first.target } : {}),
        value: SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER,
        description: `Type ${SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER} into ${target || 'the focused element'}`,
      });
    } else {
      out.push(...run);
    }
    i = j;
  }
  return out;
}

function scenarioLooksAuthContext(scenario: NeutralScenario): boolean {
  if (isTrustedRecipeScenario(scenario) && scenario.tags?.includes('recipe-forms')) {
    return false;
  }
  if (AUTH_FLOW_CONTEXT_RE.test(scenario.title ?? '')) return true;
  if (AUTH_FLOW_CONTEXT_RE.test(scenario.description ?? '')) return true;
  if (AUTH_FLOW_CONTEXT_RE.test(scenario.targetPath ?? '')) return true;
  for (const step of scenario.steps) {
    if (step.action === 'navigate' && step.target && AUTH_FLOW_CONTEXT_RE.test(step.target)) {
      return true;
    }
    if (
      step.action === 'click' &&
      (AUTH_FLOW_CONTEXT_RE.test(step.description ?? '') ||
        (step.target && AUTH_FLOW_CONTEXT_RE.test(step.target)))
    ) {
      return true;
    }
    if (
      (step.action === 'type' || step.action === 'select') &&
      step.target &&
      SENSITIVE_FIELD_RE.test(step.target)
    ) {
      return true;
    }
  }
  return false;
}

const TRUSTED_RECIPE_SCENARIOS = new WeakSet<NeutralScenario>();

/**
 * Marks a NeutralScenario as originating from Qulib's built-in recipe catalog
 * using an unforgeable in-memory WeakSet capability (never derivable from
 * untrusted JSON or LLM-supplied `recipe-*` tag strings).
 */
export function markTrustedRecipeScenario<T extends NeutralScenario>(scenario: T): T {
  TRUSTED_RECIPE_SCENARIOS.add(scenario);
  return scenario;
}

/**
 * Returns true only when `scenario` carries Qulib's internal built-in recipe provenance.
 */
export function isTrustedRecipeScenario(scenario: NeutralScenario): boolean {
  return TRUSTED_RECIPE_SCENARIOS.has(scenario);
}

export interface SanitizeScenarioCredentialsResult {
  scenario: NeutralScenario;
  warnings: string[];
  taintedSecrets: Set<string>;
}

/**
 * Mandatory unified credential-aware sanitizer applied to EVERY NeutralScenario
 * representation (direct MCP journeys, Chrome DevTools Recorder imports, LLM-generated
 * scenarios, recipe expansions, and direct adapter.render inputs).
 */
export function sanitizeScenarioCredentials(
  scenario: NeutralScenario,
  options?: { taintedSecrets?: Iterable<string>; redactAllInputs?: boolean }
): SanitizeScenarioCredentialsResult {
  const tainted = new Set<string>(getActiveTaintedSecrets());
  if (options?.taintedSecrets) {
    for (const s of options.taintedSecrets) {
      addTaintCandidate(tainted, s, false);
    }
  }

  const warnings: string[] = [];
  const inAuthContext = scenarioLooksAuthContext(scenario);
  // Applies only to the immediately following `type` step (reset on navigate/click/non-identifier type)
  let previousStepWasIdentifier = false;

  const inputSteps = redactTypedKeyRuns(scenario.steps, inAuthContext, tainted, warnings);

  const firstPassSteps: TestStep[] = inputSteps.map((step, index) => {
    const targetStr = step.target ?? '';
    const descStr = step.description ?? '';

    if (step.action === 'navigate' || step.action === 'api-call') {
      previousStepWasIdentifier = false;
      const nextTarget =
        step.target !== undefined ? sanitizeScenarioPathOrUrl(step.target, tainted) : undefined;
      const nextValue =
        step.value !== undefined && (step.value.startsWith('/') || /^https?:\/\//i.test(step.value))
          ? sanitizeScenarioPathOrUrl(step.value, tainted)
          : step.value;
      return {
        ...step,
        ...(nextTarget !== undefined ? { target: nextTarget } : {}),
        ...(nextValue !== undefined ? { value: nextValue } : {}),
      };
    }

    if (step.action === 'click') {
      previousStepWasIdentifier = false;
      return step;
    }

    if (step.action === 'type' || step.action === 'select' || step.action === 'assert-text') {
      const rawVal = step.value ?? '';
      const trimmedVal = rawVal.trim();
      const alreadyRedacted =
        trimmedVal === SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER ||
        trimmedVal === '[REDACTED]' ||
        trimmedVal === '[REDACTED_SECRET]';
      const isEmailVal = EMAIL_VALUE_RE.test(trimmedVal);
      const isExplicitIdentifier = IDENTIFIER_FIELD_RE.test(targetStr);
      const isExplicitBenign = BENIGN_SEMANTIC_FIELD_RE.test(targetStr);

      // Exempt legitimate email address fields such as `#forgot-password-email`
      const isBenignEmailField = isEmailVal && isExplicitIdentifier;
      const explicitSensitive =
        !isBenignEmailField &&
        (SENSITIVE_FIELD_RE.test(targetStr) || SENSITIVE_FIELD_RE.test(descStr));

      const wasImmediatelyAfterIdentifier = previousStepWasIdentifier;
      if (step.action === 'type') {
        previousStepWasIdentifier = isExplicitIdentifier || isEmailVal;
      } else {
        previousStepWasIdentifier = false;
      }

      const opaqueAuthPassword =
        (step.action === 'type' || step.action === 'select') &&
        inAuthContext &&
        !isExplicitIdentifier &&
        !isEmailVal &&
        (!isExplicitBenign || wasImmediatelyAfterIdentifier) &&
        trimmedVal.length > 0;

      const postIdentifierOpaquePassword =
        step.action === 'type' &&
        wasImmediatelyAfterIdentifier &&
        !isExplicitIdentifier &&
        !isEmailVal &&
        trimmedVal.length > 0 &&
        (inAuthContext || (!isExplicitBenign && looksLikeOpaqueSelector(targetStr)));

      const valueLooksSecret =
        !alreadyRedacted &&
        !isBenignEmailField &&
        (SECRET_LIKE_VALUE_RE.test(trimmedVal) ||
          looksLikeHighEntropySecretValue(trimmedVal) ||
          redactSecretsInText(rawVal) !== rawVal);

      const strictRedactAll =
        options?.redactAllInputs === true &&
        (step.action === 'type' || step.action === 'select') &&
        !isExplicitBenign &&
        !isBenignEmailField &&
        trimmedVal.length > 0;

      // Multi-word passphrase typed into an opaque non-benign selector (e.g. 4+ words / 20+ chars)
      const phraseWords = trimmedVal.split(/\s+/);
      const opaqueMultiwordPassphrase =
        step.action === 'type' &&
        !isExplicitBenign &&
        !isExplicitIdentifier &&
        !isEmailVal &&
        looksLikeOpaqueSelector(targetStr) &&
        /\s/.test(trimmedVal) &&
        trimmedVal.length >= 20 &&
        phraseWords.length >= 4 &&
        phraseWords.every((w) => /^[a-zA-Z0-9_-]{3,}$/.test(w)) &&
        !/[.!?]$/.test(trimmedVal);

      const shouldRedact =
        !alreadyRedacted &&
        (explicitSensitive ||
          opaqueAuthPassword ||
          postIdentifierOpaquePassword ||
          opaqueMultiwordPassphrase ||
          strictRedactAll ||
          valueLooksSecret);

      if (shouldRedact) {
        addTaintCandidate(tainted, trimmedVal);
        if (rawVal !== trimmedVal) addTaintCandidate(tainted, rawVal);
        warnings.push(
          `step ${index} (${step.action}): replaced sensitive credential value with ${SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER}`
        );
        return {
          ...step,
          value: SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER,
        };
      }
    }

    return step;
  });

  // Second pass: scrub titles, descriptions, assertions, and targets against collected taint + redactor rules
  const sanitizedSteps: TestStep[] = firstPassSteps.map((step) => {
    const nextDescription = scrubTaintedLiterals(step.description, tainted);
    const nextTarget =
      step.target !== undefined
        ? step.action === 'navigate' || step.action === 'api-call'
          ? scrubTaintedLiterals(step.target, tainted)
          : // For DOM selectors, avoid arbitrary substring tainting (which could corrupt `#password`),
            // applying structured secret redaction instead.
            redactSecretsInText(step.target)
        : undefined;
    const nextValue =
      step.value !== undefined && step.value !== SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER
        ? scrubTaintedLiterals(step.value, tainted)
        : step.value;
    return {
      ...step,
      description: nextDescription,
      ...(nextTarget !== undefined ? { target: nextTarget } : {}),
      ...(nextValue !== undefined ? { value: nextValue } : {}),
    };
  });

  const safeTargetPath = scrubTaintedLiterals(
    sanitizeScenarioPathOrUrl(scenario.targetPath, tainted),
    tainted
  );

  const trustedRecipe = isTrustedRecipeScenario(scenario);
  // Only strip privileged mutating/redaction-exempt recipe tags (`recipe-seed`, `recipe-forms`)
  // from untrusted scenarios so read-only serialized recipe fixtures (e.g. `recipe-a11y`, `recipe-nav`)
  // still render cleanly while forged tags can never authorize mutating POST or suppress auth redaction.
  const sanitizedTags = trustedRecipe
    ? scenario.tags
    : scenario.tags?.filter((tag) => !/^recipe-(?:seed|forms)$/i.test(tag.trim()));

  const resultScenario: NeutralScenario = {
    ...scenario,
    ...(sanitizedTags !== undefined ? { tags: sanitizedTags } : {}),
    title: scrubTaintedLiterals(scenario.title, tainted),
    description: scrubTaintedLiterals(scenario.description, tainted),
    targetPath: safeTargetPath,
    steps: sanitizedSteps,
  };
  if (trustedRecipe) {
    markTrustedRecipeScenario(resultScenario);
  }

  return {
    scenario: resultScenario,
    warnings,
    taintedSecrets: tainted,
  };
}

/**
 * Fail-closed final secret boundary scan executed on every generated test source
 * string immediately before adapters return it. Throws if any tainted secret
 * (raw, JSON-escaped, or Cypress-escaped) or residual credential/token literal
 * survived into generated source code.
 */
export function assertGeneratedSourceSecretFree(
  code: string,
  taintedSecrets?: ReadonlySet<string>,
  label = 'generated test source'
): void {
  if (!code) return;

  const combined = new Set<string>(getActiveTaintedSecrets());
  if (taintedSecrets) {
    for (const s of taintedSecrets) {
      if (s && s.length >= 4 && !RESERVED_TAINT_SKIP_WORDS.has(s.toLowerCase())) {
        combined.add(s);
      }
    }
  }
  // Strip Qulib's own redaction placeholders from a scratch copy before taint substring
  // scans so short tainted secrets (e.g. `SEC`, `CRED`, `RED`) never self-collide with
  // `{{REDACTED_CREDENTIAL}}` or `[REDACTED_SECRET]`.
  const codeWithoutPlaceholders = code.replace(
    /\{\{REDACTED_CREDENTIAL\}\}|\[REDACTED(?:_SECRET|_PRIVATE_KEY|_JWT|_KEY)?\]/g,
    ' '
  );

  for (const secret of combined) {
    if (secret.length < 4) continue;
    if (RESERVED_TAINT_SKIP_WORDS.has(secret.toLowerCase())) continue;
    if (
      secret === SCENARIO_REDACTED_CREDENTIAL_PLACEHOLDER ||
      secret === '[REDACTED]' ||
      secret === '[REDACTED_SECRET]'
    ) {
      continue;
    }
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    const cypressEscaped = JSON.stringify(secret.replace(/\{/g, '{{}')).slice(1, -1);
    const cypressDoubleBrace = JSON.stringify(secret.replace(/\{/g, '{{')).slice(1, -1);
    if (
      codeWithoutPlaceholders.includes(secret) ||
      (jsonEscaped.length >= 4 && codeWithoutPlaceholders.includes(jsonEscaped)) ||
      (cypressEscaped.length >= 4 && codeWithoutPlaceholders.includes(cypressEscaped)) ||
      (cypressDoubleBrace.length >= 4 && codeWithoutPlaceholders.includes(cypressDoubleBrace))
    ) {
      throw new Error(
        `Security violation: ${label} contained a tainted credential value; refusing to emit test code.`
      );
    }
  }

  const denyChecks: Array<{ name: string; re: RegExp }> = [
    {
      name: 'embedded PEM private key',
      re: /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----/,
    },
    {
      name: 'embedded JWT literal',
      re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    },
    {
      name: 'embedded provider API key',
      re: /\b(?:sk-[A-Za-z0-9_-]{16,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{35}|whsec_[A-Za-z0-9_-]{16,}|sq0[a-z]{3}-[A-Za-z0-9_-]{16,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|hf_[A-Za-z0-9]{20,}|sbp_[A-Za-z0-9]{20,}|dop_v1_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|ya29\.[A-Za-z0-9._-]{20,})\b/,
    },
    {
      name: 'embedded Authorization header credential',
      re: /\bAuthorization\s*:\s*[A-Za-z0-9._-]+\s+(?!\[REDACTED\])[^\s"',;\r\n]{4,}/i,
    },
    {
      name: 'embedded Cookie/Set-Cookie header credential',
      re: /\b(?:Set-Cookie|Cookie)\s*:\s*[^=\r\n;]+=(?!\[REDACTED\])[^\s;,\r\n"']{3,}/i,
    },
    {
      name: 'embedded URL userinfo credential',
      re: /https?:\/\/[^\s/@"'<>]+:[^\s/@"'<>]+@/i,
    },
    {
      name: 'unredacted literal password/secret input',
      re: /(?:password|passwd|passcode|passphrase|recovery[-_ ]?phrase|seed[-_ ]?phrase|mnemonic|master[-_ ]?key|api[-_ ]?secret|client[-_ ]?secret)[^\r\n]{0,120}\.(?:fill|type|select|selectOption|toContainText)\(\s*["'](?![^"']*REDACTED_CREDENTIAL)(?![^"']*\[REDACTED)(?!\{[a-z]+\}["'])(?![^\s@"']+@[^\s@"']+\.[^\s@"']+["'])([^"']{1,})["']\s*\)/i,
    },
  ];

  for (const { name, re } of denyChecks) {
    if (re.test(code)) {
      throw new Error(
        `Security violation: ${label} failed final secret boundary scan (${name}); refusing to emit test code.`
      );
    }
  }
}

/**
 * Validates whether a `navigate` or `api-call` step target is safe to emit into
 * executable Playwright/Cypress test code.
 */
const RELATIVE_TARGET_SENTINEL_BASE = 'http://qulib-relative-target.invalid/';
const RELATIVE_TARGET_SENTINEL_ORIGIN = new URL(RELATIVE_TARGET_SENTINEL_BASE).origin;

export function isSafeScenarioNetworkTarget(
  rawTarget: string | undefined,
  approvedOrigins?: ReadonlySet<string>
): boolean {
  if (!rawTarget) return true;
  const trimmed = rawTarget.trim();
  // URL parsing silently drops ASCII tab/newline anywhere and strips leading C0 controls, so a
  // raw string that looks app-relative ("/\t/host/path") can resolve scheme-relative. Reject
  // every ASCII control character outright.
  // eslint-disable-next-line no-control-regex
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return false;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return false;
    }
    // Resolve with the same URL semantics the generated runner uses: an app-relative target
    // must stay on the base origin.
    try {
      return new URL(trimmed, RELATIVE_TARGET_SENTINEL_BASE).origin === RELATIVE_TARGET_SENTINEL_ORIGIN;
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    if (approvedOrigins && approvedOrigins.has(parsed.origin)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Sanitizes an untrusted (e.g. LLM-generated) `NeutralScenario` so `navigate` and
 * `api-call` steps cannot target arbitrary external, private, or metadata URLs AND
 * runs mandatory credential sanitization across every step and descriptive field.
 */
export function sanitizeGeneratedScenario(
  scenario: NeutralScenario,
  approvedOrigins?: ReadonlySet<string>
): NeutralScenario | null {
  const safeSteps: TestStep[] = [];
  for (const step of scenario.steps) {
    if (step.action === 'navigate' || step.action === 'api-call') {
      const candidate = step.target ?? step.value ?? '/';
      if (!isSafeScenarioNetworkTarget(candidate, approvedOrigins)) {
        continue;
      }
    }
    safeSteps.push(step);
  }
  if (safeSteps.length === 0) {
    return null;
  }
  const safeTargetPath = isSafeScenarioNetworkTarget(scenario.targetPath, approvedOrigins)
    ? scenario.targetPath
    : '/';
  // Strip any recipe-* tags from untrusted/LLM-generated scenarios so model output
  // can never self-authorize built-in recipe rendering capabilities (e.g. mutating POST).
  const safeTags = (scenario.tags ?? []).filter((tag) => !/^recipe-/i.test(tag.trim()));
  const { scenario: credSafe } = sanitizeScenarioCredentials({
    ...scenario,
    tags: safeTags,
    targetPath: safeTargetPath,
    steps: safeSteps,
  });
  return credSafe;
}
