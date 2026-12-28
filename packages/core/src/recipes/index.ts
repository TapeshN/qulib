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
import { markTrustedRecipeScenario } from '../security/scenario-sanitizer.js';
import { buildAuthScenarios as rawBuildAuthScenarios } from './auth.js';
import { buildA11yScenarios as rawBuildA11yScenarios } from './a11y.js';
import { buildNavScenarios as rawBuildNavScenarios } from './nav.js';
import { buildSeedScenarios as rawBuildSeedScenarios } from './seed.js';
import { buildFormsScenarios as rawBuildFormsScenarios } from './forms.js';
import { buildRbacScenarios as rawBuildRbacScenarios } from './rbac.js';
import { buildApiHealthScenarios as rawBuildApiHealthScenarios } from './api-health.js';

function markAll(list: NeutralScenario[]): NeutralScenario[] {
  return list.map((s) => markTrustedRecipeScenario(s));
}

export function buildAuthScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  return markAll(rawBuildAuthScenarios(config));
}
export function buildA11yScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  return markAll(rawBuildA11yScenarios(config));
}
export function buildNavScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  return markAll(rawBuildNavScenarios(config));
}
export function buildSeedScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  return markAll(rawBuildSeedScenarios(config));
}
export function buildFormsScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  return markAll(rawBuildFormsScenarios(config));
}
export function buildRbacScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  return markAll(rawBuildRbacScenarios(config));
}
export function buildApiHealthScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  return markAll(rawBuildApiHealthScenarios(config));
}

/**
 * Expand a list of RecipeIds into their NeutralScenario arrays, applying
 * optional per-recipe config. Returns an empty array when ids is empty or
 * undefined — safe to call unconditionally. Repeated ids are expanded once.
 */
export function expandRecipes(
  ids: RecipeId[] | undefined,
  config: RecipeConfig = {}
): NeutralScenario[] {
  if (!ids || ids.length === 0) return [];

  // A repeated id only duplicates scenarios; de-duplicate (first-seen order) BEFORE building so
  // the work done here is bounded by the recipe catalog size, not by the length of the request.
  const uniqueIds = [...new Set(ids)];
  const scenarios: NeutralScenario[] = [];
  for (const id of uniqueIds) {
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
  return scenarios.map((s) => markTrustedRecipeScenario(s));
}
