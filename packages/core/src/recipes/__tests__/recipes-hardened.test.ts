import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scaffoldTests } from '../../scaffold-tests.js';
import { RecipeIdSchema, type RecipeId } from '../../schemas/recipe.schema.js';

const ALL_RECIPES: RecipeId[] = RecipeIdSchema.options;

describe('hardened E2E recipes catalog (auth, a11y, nav, seed, forms, rbac, api-health)', () => {
  it('compiles every recipe cleanly through dry-run TypeScript validation for cypress-e2e', async () => {
    const res = await scaffoldTests('https://app.example.test', {
      framework: 'cypress-e2e',
      scenarios: [],
      recipes: ALL_RECIPES,
    });

    assert.equal(res.specValidation.ok, true, JSON.stringify(res.specValidation.results, null, 2));
    assert.equal(res.specValidation.invalidCount, 0);
    assert.ok(res.generatedTests.length >= 17, `expected >= 17 specs across 7 recipes, got ${res.generatedTests.length}`);

    const allCode = res.generatedTests.map((t) => t.code).join('\n');

    // 1. seed uses POST + [200, 201, 204]
    assert.match(allCode, /cy\.request\(\{ method: 'POST', url: "\/api\/test\/reset", failOnStatusCode: false \}\)\.its\('status'\)\.should\('be\.oneOf', \[200, 201, 204\]\);/);

    // 2. nav uses real cy.go('back') + pathname check
    assert.match(allCode, /cy\.go\('back'\);/);
    assert.match(allCode, /cy\.location\('pathname'\)\.should\('eq', "\/"\);/);

    // 3. zero-count assertions use have.length, 0 (not >= 0)
    assert.match(allCode, /cy\.get\("img:not\(\[alt\]\)"\)\.should\('have\.length', 0\);/);

    // 4. comma-separated fallback chains use .first()
    assert.match(allCode, /\.first\(\)\.click\(\);/);
    assert.match(allCode, /\.first\(\)\.type\(/);

    // 5. forms escapes braces in Cypress .type() DSL
    assert.ok(allCode.includes('{{}test}'), 'expected Cypress brace escaping {{}test} in forms recipe');

    // 6. rbac & api-health HTTP assertions
    assert.match(allCode, /\.should\('be\.oneOf', \[401, 403, 404\]\);/);
    assert.match(allCode, /\.should\('be\.lt', 500\);/);
  });

  it('compiles every recipe cleanly through dry-run TypeScript validation for playwright', async () => {
    const res = await scaffoldTests('https://app.example.test', {
      framework: 'playwright',
      scenarios: [],
      recipes: ALL_RECIPES,
    });

    assert.equal(res.specValidation.ok, true, JSON.stringify(res.specValidation.results, null, 2));
    assert.equal(res.specValidation.invalidCount, 0);
    assert.ok(res.generatedTests.length >= 17);

    const allCode = res.generatedTests.map((t) => t.code).join('\n');

    // 1. seed uses page.request.post + [200, 201, 204]
    assert.match(allCode, /expect\(\[200, 201, 204\]\)\.toContain\(\(await page\.request\.post\("\/api\/test\/reset"\)\)\.status\(\)\);/);

    // 2. nav uses real page.goBack() + pathname check
    assert.match(allCode, /await page\.goBack\(\);/);
    assert.match(allCode, /expect\(new URL\(page\.url\(\)\)\.pathname\)\.toBe\("\/"\);/);

    // 3. zero-count assertions use toHaveCount(0)
    assert.match(allCode, /await expect\(page\.locator\("img:not\(\[alt\]\)"\)\)\.toHaveCount\(0\);/);

    // 4. comma-separated fallback chains use .first() for Playwright strict-mode safety
    assert.match(allCode, /\.first\(\)\.click\(\);/);
    assert.match(allCode, /\.first\(\)\.fill\(/);
    assert.match(allCode, /\.first\(\)\)\.toBeVisible\(\);/);

    // 5. rbac & api-health HTTP assertions
    assert.match(allCode, /expect\(\[401, 403, 404\]\)\.toContain\(/);
    assert.match(allCode, /\.status\(\)\)\.toBeLessThan\(500\);/);
  });
});
