/**
 * Recipe toolshed — reusable NeutralScenario builders.
 *
 * Each recipe module exports a build* function that returns NeutralScenario[].
 * Recipes are merged (additive) into whatever scenarios the adapter already has;
 * they never replace existing scenarios.
 *
 * Available recipes:
 *   auth       — login, empty-submit guard, invalid-credentials, protected-route redirect
 *   a11y       — accessibility checks (landmark/heading/aria/title/images)
 *   nav        — deep-link, real browser-back history traversal, 404-handling
 *   seed       — POST data-seeding and state-reset helpers (200/201/204)
 *   forms      — special-character/markup escaping and keyboard Enter submission
 *   rbac       — anonymous admin UI guard and protected API 401/403/404 enforcement
 *   api-health — liveness probe and unknown-API-route non-5xx resilience
 */
import type { RecipeId, RecipeConfig } from '../schemas/recipe.schema.js';
import type { NeutralScenario } from '../schemas/gap-analysis.schema.js';
import { buildAuthScenarios } from './auth.js';
import { buildA11yScenarios } from './a11y.js';
import { buildNavScenarios } from './nav.js';
import { buildSeedScenarios } from './seed.js';
import { buildFormsScenarios } from './forms.js';
import { buildRbacScenarios } from './rbac.js';
import { buildApiHealthScenarios } from './api-health.js';

export { buildAuthScenarios } from './auth.js';
export { buildA11yScenarios } from './a11y.js';
export { buildNavScenarios } from './nav.js';
export { buildSeedScenarios } from './seed.js';
export { buildFormsScenarios } from './forms.js';
export { buildRbacScenarios } from './rbac.js';
export { buildApiHealthScenarios } from './api-health.js';

/**
 * Expand a list of RecipeIds into their NeutralScenario arrays, applying
 * optional per-recipe config. Returns an empty array when ids is empty or
 * undefined — safe to call unconditionally.
 */
export function expandRecipes(
  ids: RecipeId[] | undefined,
  config: RecipeConfig = {}
): NeutralScenario[] {
  if (!ids || ids.length === 0) return [];

  const scenarios: NeutralScenario[] = [];
  for (const id of ids) {
    switch (id) {
      case 'auth':
        scenarios.push(...buildAuthScenarios(config));
        break;
      case 'a11y':
        scenarios.push(...buildA11yScenarios(config));
        break;
      case 'nav':
        scenarios.push(...buildNavScenarios(config));
        break;
      case 'seed':
        scenarios.push(...buildSeedScenarios(config));
        break;
      case 'forms':
        scenarios.push(...buildFormsScenarios(config));
        break;
      case 'rbac':
        scenarios.push(...buildRbacScenarios(config));
        break;
      case 'api-health':
        scenarios.push(...buildApiHealthScenarios(config));
        break;
      default: {
        const _exhaustive: never = id;
        throw new Error(`Unknown recipe id: ${String(_exhaustive)}`);
      }
    }
  }
  return scenarios;
}
