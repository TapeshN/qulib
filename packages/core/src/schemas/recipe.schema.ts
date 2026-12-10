import { z } from 'zod';

/**
 * RecipeId — the stable vocabulary of reusable test patterns.
 *
 * Each value corresponds to a recipe module under src/recipes/:
 *   auth       — login, empty-submit guard, invalid-credentials, protected-route redirect
 *   a11y       — accessibility checks (landmarks, headings, interactive names, document title, images)
 *   nav        — deep-linking, real browser-back history traversal, 404 handling
 *   seed       — POST data-seeding and state-reset helpers (200/201/204)
 *   forms      — required-field validation, special-character/markup escaping, keyboard Enter submit
 *   rbac       — unauthenticated admin UI guard and protected API 401/403 boundary assertions
 *   api-health — liveness endpoint probe and unknown-API-route non-5xx resilience check
 *
 * The enum is additive — new recipes can be appended without breaking callers.
 */
export const RecipeIdSchema = z.enum([
  'auth',
  'a11y',
  'nav',
  'seed',
  'forms',
  'rbac',
  'api-health',
]);
export type RecipeId = z.infer<typeof RecipeIdSchema>;

/**
 * Per-recipe configuration that callers may pass alongside a RecipeId to
 * override defaults. All fields are optional — recipes work without config.
 */
export const RecipeConfigSchema = z.object({
  /**
   * Selectors to use for form-login auth steps (recipe: auth).
   * When provided, the auth recipe uses these instead of the built-in resilient
   * multi-selector fallback chains.
   */
  loginUrl: z.string().optional(),
  usernameSelector: z.string().optional(),
  passwordSelector: z.string().optional(),
  submitSelector: z.string().optional(),
  /** Selector for inline auth error banner (recipe: auth). */
  errorSelector: z.string().optional(),
  /** Selector for a success indicator visible after login (recipe: auth). */
  successSelector: z.string().optional(),
  /** Protected UI path to probe unauthenticated redirects against (recipes: auth, rbac). */
  protectedRoute: z.string().optional(),
  /** Protected admin UI path (recipe: rbac). Default '/admin'. */
  adminRoute: z.string().optional(),
  /** Protected API endpoint expected to reject unauthenticated requests with 401/403/404 (recipe: rbac). */
  protectedApiEndpoint: z.string().optional(),
  /**
   * Routes that the nav recipe should visit in addition to the root (recipe: nav).
   * If omitted the recipe generates scenarios for '/', '/about', and '/404'.
   */
  navRoutes: z.array(z.string()).optional(),
  /**
   * axe-core impact level threshold — violations at or above this level are
   * asserted (recipe: a11y). Default 'serious'.
   */
  a11yImpact: z.enum(['minor', 'moderate', 'serious', 'critical']).optional(),
  /**
   * API endpoint to call for seeding/resetting state (recipe: seed).
   * POST with an empty body; expects 200/201/204.
   */
  seedEndpoint: z.string().optional(),
  /** State reset API endpoint (recipe: seed). Default '/api/test/reset'. */
  resetEndpoint: z.string().optional(),
  /** Form route and selectors for form-resilience checks (recipe: forms). */
  formUrl: z.string().optional(),
  formInputSelector: z.string().optional(),
  formSubmitSelector: z.string().optional(),
  /** Liveness / health API route (recipe: api-health). Default '/api/health'. */
  healthEndpoint: z.string().optional(),
});
export type RecipeConfig = z.infer<typeof RecipeConfigSchema>;
