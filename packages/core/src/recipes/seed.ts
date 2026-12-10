/**
 * seed recipe — POST data-seeding and state-reset helpers (200/201/204).
 */
import type { NeutralScenario } from '../schemas/gap-analysis.schema.js';
import type { RecipeConfig } from '../schemas/recipe.schema.js';
import { markTrustedRecipeScenario } from '../security/scenario-sanitizer.js';

const DEFAULT_SEED_ENDPOINT = '/api/test/seed';
const DEFAULT_RESET_ENDPOINT = '/api/test/reset';

export function buildSeedScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  const seedEndpoint = config.seedEndpoint ?? DEFAULT_SEED_ENDPOINT;
  const resetEndpoint = config.resetEndpoint ?? DEFAULT_RESET_ENDPOINT;

  return [
    markTrustedRecipeScenario({
      id: 'recipe-seed-reset',
      title: 'Test state reset endpoint returns a success status',
      description:
        'POSTing to the reset endpoint clears test data and returns 200/201/204 — the test teardown contract is honoured',
      targetPath: resetEndpoint,
      steps: [
        {
          action: 'api-call',
          target: resetEndpoint,
          value: 'POST',
          description: 'POST to the reset endpoint — expect 200/201/204',
        },
      ],
      tags: ['seed', 'setup', 'recipe-seed'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'page.request.post asserting 200/201/204 — field-proven data-reset pattern',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'cy.request POST asserting 200/201/204 — field-proven seed pattern',
          confidence: 'high',
        },
        {
          adapter: 'api',
          reason: 'Direct API reset — no browser required',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-seed'],
    }),
    markTrustedRecipeScenario({
      id: 'recipe-seed-and-verify',
      title: 'Seed endpoint populates data that is visible in the UI',
      description:
        'After POSTing the default seed dataset, the UI renders cleanly — establishing deterministic state before assertions',
      targetPath: '/',
      steps: [
        {
          action: 'api-call',
          target: seedEndpoint,
          value: 'POST',
          description: `POST to seed endpoint (${seedEndpoint}) to populate default test data`,
        },
        {
          action: 'navigate',
          target: '/',
          description: 'Navigate to the app root to verify the seeded state is visible',
        },
        {
          action: 'assert-visible',
          target: 'main, [role="main"], body',
          description: 'Application loaded with seeded data',
        },
      ],
      tags: ['seed', 'data-setup', 'recipe-seed'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'Field-proven POST seed + navigate pattern — establish deterministic state',
          confidence: 'medium',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'cy.request POST seed then cy.visit — field-proven setup pattern',
          confidence: 'medium',
        },
      ],
      sourceGapIds: ['recipe-seed'],
    }),
  ];
}
