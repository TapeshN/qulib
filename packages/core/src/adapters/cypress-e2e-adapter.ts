import type { TestAdapter } from './adapter.interface.js';
import type { NeutralScenario, GeneratedTest, TestStep } from '../schemas/gap-analysis.schema.js';
import {
  isCypressTypeableKey,
  toCypressTypeToken,
  isSingleTypeableCharacter,
  escapeCypressType,
} from './cypress-special-keys.js';
import { sanitizeForComment } from './comment-safety.js';
import {
  assertGeneratedSourceSecretFree,
  isSafeScenarioNetworkTarget,
  isTrustedRecipeScenario,
  sanitizeScenarioCredentials,
} from '../security/scenario-sanitizer.js';

function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '') || 'scenario'
  );
}

function renderStep(step: TestStep): string {
  const t = step.target != null ? JSON.stringify(step.target) : null;
  const v = step.value != null ? JSON.stringify(step.value) : null;

  switch (step.action) {
    case 'navigate': {
      const navTarget = step.target ?? step.value ?? '/';
      if (!isSafeScenarioNetworkTarget(navTarget)) {
        return `    // QUARANTINED unsafe external/non-relative navigate target: ${sanitizeForComment(navTarget)}`;
      }
      return `    cy.visit(${JSON.stringify(navTarget)});`;
    }
    case 'click':
      return t ? `    cy.get(${t}).click();` : `    // click: ${sanitizeForComment(step.description)}`;
    // FINDING 1 (round-6 STRUCTURAL fix): this is the COMMON path — any
    // recorded `change`-event text becomes a 'type' TestStep — and it used
    // to interpolate `v` (a plain `JSON.stringify(step.value)`) into
    // `.type()` with NO Cypress-DSL escaping. `JSON.stringify` only escapes
    // for the surrounding JS *string literal*; it does nothing about `{`,
    // which Cypress's `.type()` DSL treats as a special-sequence opener at
    // its OWN runtime layer, one level below JS string parsing. A value
    // like `"press {enter} to search"` compiled fine but silently typed
    // "press ", fired a REAL Enter keypress, then typed " to search" — see
    // `escapeCypressType` in cypress-special-keys.ts for the full citation.
    // Every `.type()` call in this file now routes through that ONE
    // choke-point — see the guard test in
    // __tests__/type-and-comment-choke-point-guard.test.ts, which fails the
    // build if a future `.type()` site bypasses it.
    case 'type':
      return t && step.value != null
        ? `    cy.get(${t}).type(${JSON.stringify(escapeCypressType(step.value))});`
        : `    // type: ${sanitizeForComment(step.description)}`;
    case 'select':
      return t && v ? `    cy.get(${t}).select(${v});` : `    // select: ${sanitizeForComment(step.description)}`;
    case 'key-press': {
      const key = step.value;
      if (!t || !key) return `    // key-press: ${sanitizeForComment(step.description)}`;
      if (isCypressTypeableKey(key)) {
        return `    cy.get(${t}).type(${JSON.stringify(toCypressTypeToken(key))});`;
      }
      // FINDING 2 (round-4): a single printable character (letter/digit/
      // punctuation/space) is NOT a Cypress special-sequence token, but it
      // renders FAITHFULLY via a plain unbraced .type(char) call — the exact
      // same primitive the 'type' action above already uses — firing a real
      // keydown/keypress/input/keyup sequence. Routing this through the
      // {token} whitelist check (which it can never pass, since it isn't a
      // multi-character key NAME) or the safe-comment fallback below would
      // be an inverse facade: a common single-key shortcut recording (e.g.
      // Gmail's "c"/"j"/"k") would wrongly get a broken comment instead of
      // the working code. Never route this through toCypressTypeToken —
      // that throws for anything outside CYPRESS_SPECIAL_KEY_MAP.
      //
      // FINDING 1 (round-5 fix, round-6 re-homed): "faithful" is not
      // "verbatim". A literal "{" keypress is a single printable character,
      // but Cypress's .type() treats an unescaped "{" as the OPENING of a
      // {token} special-sequence — cy.get(t).type("{") THROWS at real
      // Cypress runtime (it never finds a closing "}" that resolves to a
      // known token), even though the generated spec compiles fine. This
      // now routes through the SAME escapeCypressType choke-point the
      // 'type' action above uses (round-6 unified the two call sites into
      // one escaper — see cypress-special-keys.ts) rather than a
      // single-char-only variant; every other single printable character
      // (including "}", which is never special on its own) still passes
      // through unchanged.
      if (isSingleTypeableCharacter(key)) {
        return `    cy.get(${t}).type(${JSON.stringify(escapeCypressType(key))});`;
      }
      // Genuinely un-typeable: outside BOTH the {token} whitelist AND a
      // single printable character (e.g. "Tab", "F1", "Shift") —
      // cy.type("{tab}") throws at real Cypress runtime, so NEVER emit that
      // string. A safe, non-throwing comment naming the exact gap beats a
      // spec that compiles but crashes the first time it actually runs.
      // FINDING 3 (round-5): `key` and `step.description` are raw external
      // text going straight into a `//` comment — sanitizeForComment strips
      // any embedded newline so neither field can prematurely terminate
      // this comment and leak the rest of the line as live code.
      //
      // FINDING 2 (round-8, caught by the BEHAVIORAL guard — the exact
      // `+`-concatenation bypass class the round-7 SOURCE-TEXT scanner is
      // structurally blind to): this multi-line comment is three separate
      // backtick template literals joined by `+`, not one literal. Only the
      // FIRST one's own content starts with `//`, so the round-7 scanner —
      // which only inspects a `${...}` hole when the ENCLOSING backtick
      // literal's content starts with `//` — never even looked at the
      // second/third literals below, even though at runtime they are
      // concatenated onto the first and become part of the SAME logical
      // comment line in the generated file. Both `${t}` (the selector) and
      // the two `JSON.stringify(key)` calls there are NOT real generated
      // code (there is no actual string literal in the OUTPUT at this
      // position — the quotes are just decorative text inside a comment
      // describing the trigger()/realPress() call the reviewer should write
      // by hand), so JSON.stringify's "safe because it escapes inside a
      // real string literal" property does not apply. Worse, `JSON.
      // stringify` does NOT escape U+2028 LINE SEPARATOR / U+2029 PARAGRAPH
      // SEPARATOR at all (those became legal RAW content inside a genuine
      // JS string literal as of ES2019, so `JSON.stringify` has no reason
      // to escape them) — so a `key`/`step.target` containing either one
      // sailed straight through, and because this text is comment
      // decoration rather than a real string literal, terminated the `//`
      // comment in the GENERATED file exactly like a raw CR/LF would,
      // leaking everything after it as live, uncommented code. `t` (reused
      // from the top of this function for the REAL `cy.get(${t})` code
      // sites elsewhere, where it IS safe) is therefore NOT reused here —
      // `targetForComment` re-derives a comment-safe rendering by routing
      // `step.target` through `sanitizeForComment` FIRST before
      // `JSON.stringify`, same as `key` below. See
      // `behavioral-injection-guard.test.ts` for the OUTPUT-based proof,
      // which is immune to this exact `${JSON.stringify(...)}` "inside a
      // comment, not real code" misclassification because it checks what
      // the generated file IS, not how this source was shaped.
      const targetForComment = JSON.stringify(sanitizeForComment(step.target ?? ''));
      return (
        `    // key-press: "${sanitizeForComment(key)}" is outside Cypress's .type() special-sequence whitelist — ` +
        `cy.type() would throw at runtime for this key. Use cy.get(${targetForComment}).trigger('keydown', { key: ${JSON.stringify(sanitizeForComment(key))} }) ` +
        `or cy.realPress(${JSON.stringify(sanitizeForComment(key))}) (cypress-real-events) instead. ${sanitizeForComment(step.description)}`
      );
    }
    case 'assert-visible':
      return t ? `    cy.get(${t}).should('be.visible');` : `    cy.get('body').should('be.visible');`;
    case 'assert-hidden':
      return t
        ? `    cy.get(${t}).should('not.be.visible');`
        : `    // assert-hidden: ${sanitizeForComment(step.description)}`;
    case 'assert-text':
      if (t && v) return `    cy.get(${t}).should('contain.text', ${v});`;
      if (t) return `    cy.get(${t}).should('not.be.empty');`;
      return `    // assert-text: ${sanitizeForComment(step.description)}`;
    case 'assert-disabled':
      return t
        ? `    cy.get(${t}).should('be.disabled');`
        : `    // assert-disabled: ${sanitizeForComment(step.description)}`;
    case 'assert-count':
      return t
        ? `    cy.get(${t}).should('have.length.gte', ${parseInt(step.value ?? '1', 10)});`
        : `    // assert-count: ${sanitizeForComment(step.description)}`;
    case 'wait':
      return `    cy.wait(${parseInt(step.value ?? '1000', 10)});`;
    case 'api-call': {
      const apiTarget = step.target ?? step.value ?? '/';
      if (!isSafeScenarioNetworkTarget(apiTarget)) {
        return `    // QUARANTINED unsafe external/non-relative api-call target: ${sanitizeForComment(apiTarget)}`;
      }
      return `    cy.request(${JSON.stringify(apiTarget)}).its('status').should('eq', 200);`;
    }
    default:
      return `    // TODO: ${sanitizeForComment(step.description)}`;
  }
}

/**
 * Render a recipe-specific step override for Cypress.
 * Returns null when no override applies — falls through to renderStep.
 */
function renderRecipeStep(step: TestStep, scenario: NeutralScenario): string | null {
  const tags = scenario.tags ?? [];
  const isRecipe = tags.some((tag) => tag.startsWith('recipe-'));
  if (!isRecipe) return null;

  const t = step.target != null ? JSON.stringify(step.target) : null;
  const isMultiSelector = Boolean(step.target && step.target.includes(','));

  // a11y recipe: title assertion — cy.title() instead of cy.get('title')
  if (tags.includes('recipe-a11y') && step.action === 'assert-text' && step.target === 'title') {
    return `    cy.title().should('not.be.empty');`;
  }

  // Exact zero-count guard (e.g. img:not([alt]) === 0 or forbidden admin controls === 0) vs >= N
  if (step.action === 'assert-count' && t) {
    const expectedCount = parseInt(step.value ?? '1', 10);
    if (expectedCount === 0) {
      return `    cy.get(${t}).should('have.length', 0);`;
    }
    if (tags.includes('recipe-a11y')) {
      return `    cy.get(${t}).its('length').should('be.gte', ${expectedCount});`;
    }
  }

  // nav recipe: real browser history back traversal + pathname check
  if (tags.includes('recipe-nav') && step.action === 'wait' && step.target === 'history:back') {
    const expectedRoot = JSON.stringify(step.value ?? '/');
    return `    cy.go('back');\n    cy.location('pathname').should('eq', ${expectedRoot});`;
  }

  // seed / rbac / api-health: method-aware and status-aware cy.request assertions
  if (step.action === 'api-call') {
    const rawTarget = step.target ?? '/';
    if (!isSafeScenarioNetworkTarget(rawTarget)) {
      return `    // QUARANTINED unsafe external/non-relative api-call target: ${sanitizeForComment(rawTarget)}`;
    }
    const urlLit = JSON.stringify(rawTarget);
    if (step.value === 'POST') {
      if (!isTrustedRecipeScenario(scenario)) {
        return `    // QUARANTINED untrusted POST api-call (only built-in recipes may emit mutating POST): ${sanitizeForComment(rawTarget)}`;
      }
      return `    cy.request({ method: 'POST', url: ${urlLit}, failOnStatusCode: false }).its('status').should('be.oneOf', [200, 201, 204]);`;
    }
    if (step.value === 'EXPECT_AUTH_DENIED') {
      return `    cy.request({ method: 'GET', url: ${urlLit}, failOnStatusCode: false }).its('status').should('be.oneOf', [401, 403, 404]);`;
    }
    if (step.value === 'EXPECT_NO_5XX') {
      return `    cy.request({ method: 'GET', url: ${urlLit}, failOnStatusCode: false }).its('status').should('be.lt', 500);`;
    }
  }

  // Resilient comma-separated fallback chains: scope single-element interactions with .first()
  if (isMultiSelector && t) {
    if (step.action === 'click') {
      return `    cy.get(${t}).first().click();`;
    }
    if (step.action === 'type' && step.value != null) {
      return `    cy.get(${t}).first().type(${JSON.stringify(escapeCypressType(step.value))});`;
    }
    if (step.action === 'key-press' && step.value && isCypressTypeableKey(step.value)) {
      return `    cy.get(${t}).first().type(${JSON.stringify(toCypressTypeToken(step.value))});`;
    }
    if (step.action === 'assert-visible') {
      return `    cy.get(${t}).first().should('be.visible');`;
    }
  }

  return null;
}

export class CypressE2EAdapter implements TestAdapter {
  readonly adapterType = 'cypress-e2e';

  render(rawScenario: NeutralScenario): GeneratedTest {
    const { scenario, taintedSecrets } = sanitizeScenarioCredentials(rawScenario);
    const slug = slugify(scenario.title);
    const filename = `${slug}.cy.ts`;

    const stepLines = scenario.steps
      .map((step) => renderRecipeStep(step, scenario) ?? renderStep(step))
      .join('\n');

    const recipeTag = (scenario.tags ?? []).find((t) => t.startsWith('recipe-'));
    // FINDING 3: recipeTag/scenario.description/scenario.id/scenario.targetPath
    // are all raw, externally-derived fields (NeutralScenario is a caller-
    // supplied shape, not something only Recorder ever produces) going
    // straight into `//` header comments below — sanitizeForComment strips
    // any embedded newline so none of them can prematurely terminate a
    // comment and leak trailing text as live code.
    //
    // ROUND-7: this used to be built as a separate `recipeComment` string
    // (itself safely sanitized) and then spliced into the SAME template as a
    // second, bare `${recipeComment}` interpolation. The round-7 guard is
    // shape-based — it flags every unsanitized `${...}` hole in a `//`
    // comment, with no "trust me, this one's already safe" carve-out — so a
    // bare-identifier splice like that reads as a violation even though the
    // value itself was safe. Emitting the recipe note as its own standalone
    // comment line (only when present) avoids the double-interpolation
    // pattern entirely: each `//` line now sanitizes its own field directly.
    const recipeLine = recipeTag ? `// recipe: ${sanitizeForComment(recipeTag.replace('recipe-', ''))}` : null;

    const code = [
      `// ${sanitizeForComment(scenario.description)}`,
      `// qulib-generated — scenario: ${sanitizeForComment(scenario.id)}`,
      ...(recipeLine ? [recipeLine] : []),
      ``,
      `describe(${JSON.stringify(scenario.title)}, () => {`,
      `  it(${JSON.stringify(scenario.description)}, () => {`,
      stepLines || `    // no steps — add assertions for: ${sanitizeForComment(scenario.targetPath)}`,
      `  });`,
      `});`,
      ``,
    ].join('\n');

    assertGeneratedSourceSecretFree(code, taintedSecrets, `Cypress test (${filename})`);

    return {
      scenarioId: scenario.id,
      adapter: 'cypress-e2e',
      filename,
      code,
      source: 'template',
      outputPath: `cypress/e2e/${filename}`,
    };
  }

  renderAll(scenarios: NeutralScenario[]): GeneratedTest[] {
    return scenarios.map((s) => this.render(s));
  }
}
