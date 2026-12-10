/**
 * rbac recipe — unauthenticated admin UI boundary and protected API 401/403/404 enforcement.
 */
import type { NeutralScenario } from '../schemas/gap-analysis.schema.js';
import type { RecipeConfig } from '../schemas/recipe.schema.js';

const DEFAULT_ADMIN_ROUTE = '/admin';
const DEFAULT_PROTECTED_API = '/api/admin';
const DEFAULT_LOGIN_SUBMIT =
  '[data-testid=login-submit], button[type="submit"], input[type="submit"], main, [role="main"]';

export function buildRbacScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  const adminRoute = config.adminRoute ?? config.protectedRoute ?? DEFAULT_ADMIN_ROUTE;
  const protectedApi = config.protectedApiEndpoint ?? DEFAULT_PROTECTED_API;
  const loginOrGateSelector = config.submitSelector ?? DEFAULT_LOGIN_SUBMIT;

  return [
    {
      id: 'recipe-rbac-admin-route-unauth-blocked',
      title: 'Unauthenticated visit to admin surface does not expose admin controls',
      description:
        'Navigating directly to the admin surface without a session redirects to sign-in or renders an access-denied/not-found gate with zero privileged delete/admin controls',
      targetPath: adminRoute,
      steps: [
        {
          action: 'navigate',
          target: adminRoute,
          description: `Navigate directly to privileged route (${adminRoute}) without credentials`,
        },
        {
          action: 'assert-count',
          target: '[data-testid*="admin-delete"], [data-testid*="impersonate"]',
          value: '0',
          description: 'Zero privileged destructive admin controls are rendered to anonymous visitor',
        },
        {
          action: 'assert-visible',
          target: loginOrGateSelector,
          description: 'Sign-in gate or public fallback region renders cleanly without unhandled crash',
        },
      ],
      tags: ['rbac', 'security', 'auth', 'recipe-rbac'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'Verifies anonymous access cannot render privileged admin controls',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'Verifies anonymous access cannot render privileged admin controls',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-rbac'],
    },
    {
      id: 'recipe-rbac-protected-api-rejects-anonymous',
      title: 'Protected API route rejects unauthenticated requests without 200 or 5xx',
      description:
        'Requesting a privileged API endpoint without credentials returns 401, 403, or 404 — never 200 OK or an unhandled 500 server error',
      targetPath: protectedApi,
      steps: [
        {
          action: 'api-call',
          target: protectedApi,
          value: 'EXPECT_AUTH_DENIED',
          description: `GET ${protectedApi} anonymously — expect 401, 403, or 404`,
        },
      ],
      tags: ['rbac', 'security', 'api', 'recipe-rbac'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'Asserts HTTP 401/403/404 fail-closed API perimeter',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'Asserts HTTP 401/403/404 fail-closed API perimeter',
          confidence: 'high',
        },
        {
          adapter: 'api',
          reason: 'Direct HTTP boundary assertion',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-rbac'],
    },
  ];
}
