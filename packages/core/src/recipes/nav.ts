/**
 * nav recipe — deep-linking, real browser-back history traversal, and 404 resilience.
 */
import type { NeutralScenario } from '../schemas/gap-analysis.schema.js';
import type { RecipeConfig } from '../schemas/recipe.schema.js';

const DEFAULT_ROUTES = ['/', '/about', '/404'];

export function buildNavScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  const routes = config.navRoutes ?? DEFAULT_ROUTES;
  const root = routes[0] ?? '/';
  const deep = routes[1] ?? '/about';

  return [
    {
      id: 'recipe-nav-deep-link',
      title: 'Direct navigation to a deep route lands on the correct page',
      description:
        'Visiting a non-root route directly (without clicking through) loads the right content — SPA routing and server-side routing both produce the expected page',
      targetPath: deep,
      steps: [
        {
          action: 'navigate',
          target: deep,
          description: `Navigate directly to ${deep}`,
        },
        {
          action: 'assert-visible',
          target: 'main, [role="main"], body',
          description: 'Main content region is visible — page loaded',
        },
        {
          action: 'assert-visible',
          target: 'h1, h2, [role="heading"]',
          description: 'Page has a primary heading — content rendered cleanly',
        },
      ],
      tags: ['nav', 'smoke', 'recipe-nav'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'Field-proven nav pattern — page.goto + landmark/heading assertion',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'Field-proven nav pattern — cy.visit + landmark/heading assertion',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-nav'],
    },
    {
      id: 'recipe-nav-browser-back',
      title: 'Browser back button returns to the previous route',
      description:
        'After navigating from the root to a deep route, invoking browser-back returns the user to the root pathname — history stack is maintained',
      targetPath: deep,
      steps: [
        {
          action: 'navigate',
          target: root,
          description: `Start at the root (${root})`,
        },
        {
          action: 'navigate',
          target: deep,
          description: `Navigate forward to ${deep}`,
        },
        {
          action: 'assert-visible',
          target: 'h1, h2, [role="heading"]',
          description: 'Deep-route heading rendered',
        },
        {
          action: 'wait',
          target: 'history:back',
          value: root,
          description: `Trigger browser back and assert pathname returns to ${root}`,
        },
      ],
      tags: ['nav', 'history', 'recipe-nav'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'page.goBack() + URL assertion verifies real SPA/SSR history state',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'cy.go("back") + cy.location("pathname") verifies real history state',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-nav'],
    },
    {
      id: 'recipe-nav-404-handling',
      title: 'Unknown routes show a user-friendly 404 page',
      description:
        'Navigating to a non-existent route renders a structured not-found page rather than a blank screen or uncaught crash',
      targetPath: '/this-route-definitely-does-not-exist-qulib-404-probe',
      steps: [
        {
          action: 'navigate',
          target: '/this-route-definitely-does-not-exist-qulib-404-probe',
          description: 'Navigate to a route guaranteed to be absent',
        },
        {
          action: 'assert-visible',
          target: 'h1, h2, main, [role="main"]',
          description:
            'A heading or main landmark is visible — the app renders a structured fallback rather than a blank crash',
        },
      ],
      tags: ['nav', 'error-handling', 'recipe-nav'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'Verifies non-blank 404 boundary rendering',
          confidence: 'medium',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'Verifies non-blank 404 boundary rendering',
          confidence: 'medium',
        },
      ],
      sourceGapIds: ['recipe-nav'],
    },
  ];
}
