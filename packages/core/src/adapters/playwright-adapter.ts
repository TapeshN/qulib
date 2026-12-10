import type { TestAdapter } from './adapter.interface.js';
import type { NeutralScenario, GeneratedTest, TestStep } from '../schemas/gap-analysis.schema.js';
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
      return `    await page.goto(${JSON.stringify(navTarget)});`;
    }
    case 'click':
      return t ? `    await page.locator(${t}).click();` : `    // click: ${sanitizeForComment(step.description)}`;
    case 'type':
      return t && v
        ? `    await page.locator(${t}).fill(${v});`
        : `    // type: ${sanitizeForComment(step.description)}`;
    case 'select':
      return t && v
        ? `    await page.locator(${t}).selectOption(${v});`
        : `    // select: ${sanitizeForComment(step.description)}`;
    case 'key-press':
      // Playwright's .press() takes the exact same key names Chrome
      // DevTools Recorder captures (KeyboardEvent.key values like "Enter",
      // "Tab", "ArrowDown") — unlike Cypress's .type(), it is not limited
      // to a fixed special-sequence whitelist, so this is faithful for
      // every key the converter hands it, including ones Cypress cannot
      // render (see cypress-e2e-adapter.ts's key-press case).
      return t && v
        ? `    await page.locator(${t}).press(${v});`
        : `    // key-press: ${sanitizeForComment(step.description)}`;
    case 'assert-visible':
      return t
        ? `    await expect(page.locator(${t})).toBeVisible();`
        : `    await expect(page.locator('body')).toBeVisible();`;
    case 'assert-hidden':
      return t
        ? `    await expect(page.locator(${t})).toBeHidden();`
        : `    // assert-hidden: ${sanitizeForComment(step.description)}`;
    case 'assert-text':
      if (t && v) return `    await expect(page.locator(${t})).toContainText(${v});`;
      if (t) return `    await expect(page.locator(${t})).not.toBeEmpty();`;
      return `    // assert-text: ${sanitizeForComment(step.description)}`;
    case 'assert-disabled':
      return t
        ? `    await expect(page.locator(${t})).toBeDisabled();`
        : `    // assert-disabled: ${sanitizeForComment(step.description)}`;
    case 'assert-count':
      return t
        ? `    expect(await page.locator(${t}).count()).toBeGreaterThanOrEqual(${parseInt(step.value ?? '1', 10)});`
        : `    // assert-count: ${sanitizeForComment(step.description)}`;
    case 'wait':
      return `    await page.waitForTimeout(${parseInt(step.value ?? '1000', 10)});`;
    case 'api-call': {
      const apiTarget = step.target ?? step.value ?? '/';
      if (!isSafeScenarioNetworkTarget(apiTarget)) {
        return `    // QUARANTINED unsafe external/non-relative api-call target: ${sanitizeForComment(apiTarget)}`;
      }
      return `    expect((await page.request.get(${JSON.stringify(apiTarget)})).status()).toBe(200);`;
    }
    default:
      return `    // TODO: ${sanitizeForComment(step.description)}`;
  }
}

/**
 * Render a recipe-specific step override for Playwright.
 * Returns null when no override applies — falls through to renderStep.
 */
function renderRecipeStep(step: TestStep, scenario: NeutralScenario): string | null {
  const tags = scenario.tags ?? [];
  const isRecipe = tags.some((tag) => tag.startsWith('recipe-'));
  if (!isRecipe) return null;

  const t = step.target != null ? JSON.stringify(step.target) : null;
  const v = step.value != null ? JSON.stringify(step.value) : null;
  const isMultiSelector = Boolean(step.target && step.target.includes(','));

  // a11y recipe: title assertion — page.title() instead of page.locator('title')
  if (tags.includes('recipe-a11y') && step.action === 'assert-text' && step.target === 'title') {
    return `    expect(await page.title()).not.toBe('');`;
  }

  // Exact zero-count guard vs >= N
  if (step.action === 'assert-count' && t) {
    const expectedCount = parseInt(step.value ?? '1', 10);
    if (expectedCount === 0) {
      return `    await expect(page.locator(${t})).toHaveCount(0);`;
    }
    if (tags.includes('recipe-a11y')) {
      return `    expect(await page.locator(${t}).count()).toBeGreaterThanOrEqual(${expectedCount});`;
    }
  }

  // nav recipe: real browser history back traversal + pathname check
  if (tags.includes('recipe-nav') && step.action === 'wait' && step.target === 'history:back') {
    const expectedRoot = step.value ?? '/';
    return `    await page.goBack();\n    expect(new URL(page.url()).pathname).toBe(${JSON.stringify(expectedRoot)});`;
  }

  // seed / rbac / api-health: method-aware and status-aware request assertions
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
      return `    expect([200, 201, 204]).toContain((await page.request.post(${urlLit})).status());`;
    }
    if (step.value === 'EXPECT_AUTH_DENIED') {
      return `    expect([401, 403, 404]).toContain((await page.request.get(${urlLit})).status());`;
    }
    if (step.value === 'EXPECT_NO_5XX') {
      return `    expect((await page.request.get(${urlLit})).status()).toBeLessThan(500);`;
    }
  }

  // Playwright strict mode fails if a comma-separated fallback chain resolves to >1 element; scope with .first()
  if (isMultiSelector && t) {
    if (step.action === 'click') {
      return `    await page.locator(${t}).first().click();`;
    }
    if (step.action === 'type' && v) {
      return `    await page.locator(${t}).first().fill(${v});`;
    }
    if (step.action === 'key-press' && v) {
      return `    await page.locator(${t}).first().press(${v});`;
    }
    if (step.action === 'assert-visible') {
      return `    await expect(page.locator(${t}).first()).toBeVisible();`;
    }
  }

  return null;
}

export class PlaywrightAdapter implements TestAdapter {
  readonly adapterType = 'playwright';

  render(rawScenario: NeutralScenario): GeneratedTest {
    const { scenario, taintedSecrets } = sanitizeScenarioCredentials(rawScenario);
    const slug = slugify(scenario.title);
    const filename = `${slug}.spec.ts`;

    const stepLines = scenario.steps
      .map((step) => renderRecipeStep(step, scenario) ?? renderStep(step))
      .join('\n');

    const recipeTag = (scenario.tags ?? []).find((t) => t.startsWith('recipe-'));
    // FINDING 3: same newline-safe-comment fix as cypress-e2e-adapter.ts —
    // these are raw, externally-derived NeutralScenario fields going
    // straight into `//` header comments below.
    //
    // ROUND-7: same restructure as cypress-e2e-adapter.ts — emit the recipe
    // note as its own standalone `//` line (only when present) instead of
    // splicing an already-sanitized `recipeComment` string into a second
    // template as a bare `${recipeComment}` hole. The round-7 guard flags
    // every unsanitized interpolation in a comment template regardless of
    // whether its value happens to already be safe — no exceptions to track.
    const recipeLine = recipeTag ? `// recipe: ${sanitizeForComment(recipeTag.replace('recipe-', ''))}` : null;

    const code = [
      `// ${sanitizeForComment(scenario.description)}`,
      `// qulib-generated — scenario: ${sanitizeForComment(scenario.id)}`,
      ...(recipeLine ? [recipeLine] : []),
      ``,
      `import { test, expect } from '@playwright/test';`,
      ``,
      `test.describe(${JSON.stringify(scenario.title)}, () => {`,
      `  test(${JSON.stringify(scenario.description)}, async ({ page }) => {`,
      stepLines || `    // no steps — add assertions for: ${sanitizeForComment(scenario.targetPath)}`,
      `  });`,
      `});`,
      ``,
    ].join('\n');

    assertGeneratedSourceSecretFree(code, taintedSecrets, `Playwright test (${filename})`);

    return {
      scenarioId: scenario.id,
      adapter: 'playwright',
      filename,
      code,
      source: 'template',
      outputPath: `tests/${filename}`,
    };
  }

  renderAll(scenarios: NeutralScenario[]): GeneratedTest[] {
    return scenarios.map((s) => this.render(s));
  }
}
