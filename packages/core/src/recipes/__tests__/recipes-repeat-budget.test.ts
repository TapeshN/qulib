import test from 'node:test';
import assert from 'node:assert/strict';
import { expandRecipes } from '../index.js';
import { scaffoldTests } from '../../scaffold-tests.js';

// Repeating a recipe id must not multiply the work done before the scaffold scenario cap
// applies: ids are de-duplicated (first-seen order) before any scenario is built.

test('expandRecipes de-duplicates repeated recipe ids before building scenarios', () => {
  const single = expandRecipes(['auth', 'a11y']);
  const repeated = expandRecipes([
    ...Array.from({ length: 20_000 }, () => 'auth' as const),
    ...Array.from({ length: 20_000 }, () => 'a11y' as const),
  ]);
  assert.equal(repeated.length, single.length);
  assert.deepEqual(
    repeated.map((s) => s.title),
    single.map((s) => s.title)
  );
});

test('scaffoldTests with a long repeated recipe list builds each recipe once', async () => {
  const res = await scaffoldTests('https://app.example.test', {
    framework: 'playwright',
    scenarios: [],
    recipes: Array.from({ length: 5_000 }, () => 'a11y' as const),
  });
  const once = await scaffoldTests('https://app.example.test', {
    framework: 'playwright',
    scenarios: [],
    recipes: ['a11y'],
  });
  assert.equal(res.scenarios.length, once.scenarios.length);
});
