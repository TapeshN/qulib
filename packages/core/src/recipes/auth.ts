/**
 * auth recipe — login, empty-submit guard, invalid-credentials, protected-route redirect.
 *
 * Uses resilient multi-selector fallback chains (data-testid -> semantic type/name/autocomplete -> ARIA role)
 * so generated Cypress and Playwright specs work out-of-the-box across real web apps while remaining
 * 100% overridable via RecipeConfig.
 */
import type { NeutralScenario } from '../schemas/gap-analysis.schema.js';
import type { RecipeConfig } from '../schemas/recipe.schema.js';

const DEFAULTS = {
  loginUrl: '/login',
  protectedRoute: '/dashboard',
  usernameSelector:
    '[data-testid=login-email], [data-testid=email], input[type="email"], input[name="email"], input[autocomplete="username"]',
  passwordSelector:
    '[data-testid=login-password], [data-testid=password], input[type="password"], input[name="password"]',
  submitSelector:
    '[data-testid=login-submit], button[type="submit"], input[type="submit"]',
  errorSelector:
    '[data-testid=login-error], [role="alert"], [aria-live="assertive"], [aria-live="polite"]',
  successSelector: '[data-testid=dashboard-root], main, [role="main"]',
};

export function buildAuthScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  const loginUrl = config.loginUrl ?? DEFAULTS.loginUrl;
  const protectedRoute = config.protectedRoute ?? DEFAULTS.protectedRoute;
  const usernameSelector = config.usernameSelector ?? DEFAULTS.usernameSelector;
  const passwordSelector = config.passwordSelector ?? DEFAULTS.passwordSelector;
  const submitSelector = config.submitSelector ?? DEFAULTS.submitSelector;
  const errorSelector = config.errorSelector ?? DEFAULTS.errorSelector;
  const successSelector = config.successSelector ?? DEFAULTS.successSelector;

  return [
    {
      id: 'recipe-auth-happy-path',
      title: 'User can log in with valid credentials',
      description: 'Submitting valid credentials navigates to the authenticated dashboard',
      targetPath: loginUrl,
      steps: [
        { action: 'navigate', target: loginUrl, description: 'Open the login page' },
        {
          action: 'type',
          target: usernameSelector,
          value: 'user@example.test',
          description: 'Enter email address',
        },
        {
          action: 'type',
          target: passwordSelector,
          value: 'correct-horse',
          description: 'Enter password',
        },
        {
          action: 'click',
          target: submitSelector,
          description: 'Submit the login form',
        },
        {
          action: 'assert-visible',
          target: successSelector,
          description: 'Dashboard or success indicator is shown',
        },
      ],
      tags: ['auth', 'smoke', 'recipe-auth'],
      recommendations: [
        {
          adapter: 'cypress-e2e',
          reason: 'Field-proven E2E pattern — resilient selector chain + type/click/should',
          confidence: 'high',
        },
        {
          adapter: 'playwright',
          reason: 'Field-proven E2E pattern — locator.first() + fill/click/expect',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-auth'],
    },
    {
      id: 'recipe-auth-invalid-credentials',
      title: 'Invalid credentials show an inline error',
      description: 'Submitting wrong credentials stays on the login page and surfaces an alert or error banner',
      targetPath: loginUrl,
      steps: [
        { action: 'navigate', target: loginUrl, description: 'Open the login page' },
        {
          action: 'type',
          target: usernameSelector,
          value: 'user@example.test',
          description: 'Enter email address',
        },
        {
          action: 'type',
          target: passwordSelector,
          value: 'wrong-password',
          description: 'Enter an incorrect password',
        },
        {
          action: 'click',
          target: submitSelector,
          description: 'Submit with wrong credentials',
        },
        {
          action: 'assert-visible',
          target: errorSelector,
          description: 'Accessible alert or inline error indicator is visible',
        },
        {
          action: 'assert-visible',
          target: submitSelector,
          description: 'User remains on the login page (submit control still present)',
        },
      ],
      tags: ['auth', 'negative', 'recipe-auth'],
      recommendations: [
        {
          adapter: 'cypress-e2e',
          reason: 'Field-proven negative path — resilient error/role=alert visibility check',
          confidence: 'high',
        },
        {
          adapter: 'playwright',
          reason: 'Field-proven negative path — resilient error/role=alert visibility check',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-auth'],
    },
    {
      id: 'recipe-auth-empty-submit-guard',
      title: 'Empty login submission does not bypass authentication',
      description: 'Clicking submit with blank credentials keeps the user on the login form without granting session access',
      targetPath: loginUrl,
      steps: [
        { action: 'navigate', target: loginUrl, description: 'Open the login page' },
        {
          action: 'click',
          target: submitSelector,
          description: 'Attempt submission without entering credentials',
        },
        {
          action: 'assert-visible',
          target: usernameSelector,
          description: 'Username input remains visible on the login gate',
        },
        {
          action: 'assert-visible',
          target: passwordSelector,
          description: 'Password input remains visible on the login gate',
        },
      ],
      tags: ['auth', 'validation', 'negative', 'recipe-auth'],
      recommendations: [
        {
          adapter: 'cypress-e2e',
          reason: 'Verifies client/server empty-credential guard blocks progression',
          confidence: 'high',
        },
        {
          adapter: 'playwright',
          reason: 'Verifies client/server empty-credential guard blocks progression',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-auth'],
    },
    {
      id: 'recipe-auth-protected-redirect',
      title: 'Unauthenticated access to a protected route redirects to login',
      description:
        'Visiting a protected route without a session redirects to the login page — authentication guard is wired',
      targetPath: protectedRoute,
      steps: [
        {
          action: 'navigate',
          target: protectedRoute,
          description: 'Navigate directly to a protected route without credentials',
        },
        {
          action: 'assert-visible',
          target: submitSelector,
          description: 'Login form submit control is visible after auth guard redirect',
        },
      ],
      tags: ['auth', 'security', 'recipe-auth'],
      recommendations: [
        {
          adapter: 'cypress-e2e',
          reason: 'Guards a critical security property — protected routes must redirect',
          confidence: 'medium',
        },
        {
          adapter: 'playwright',
          reason: 'Guards a critical security property — protected routes must redirect',
          confidence: 'medium',
        },
      ],
      sourceGapIds: ['recipe-auth'],
    },
  ];
}
