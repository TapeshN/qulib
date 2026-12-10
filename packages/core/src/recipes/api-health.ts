/**
 * api-health recipe — deployment liveness probe and unknown-API-route non-5xx resilience.
 */
import type { NeutralScenario } from '../schemas/gap-analysis.schema.js';
import type { RecipeConfig } from '../schemas/recipe.schema.js';

const DEFAULT_HEALTH_ENDPOINT = '/api/health';
const UNKNOWN_API_PROBE = '/api/__qulib_nonexistent_route_probe__';

export function buildApiHealthScenarios(config: RecipeConfig = {}): NeutralScenario[] {
  const healthEndpoint = config.healthEndpoint ?? DEFAULT_HEALTH_ENDPOINT;

  return [
    {
      id: 'recipe-api-health-no-5xx',
      title: 'API health endpoint responds without server errors',
      description:
        'Probing the health endpoint returns a non-5xx HTTP status — confirming backend runtime liveness',
      targetPath: healthEndpoint,
      steps: [
        {
          action: 'api-call',
          target: healthEndpoint,
          value: 'EXPECT_NO_5XX',
          description: `GET ${healthEndpoint} — expect status < 500`,
        },
      ],
      tags: ['api-health', 'smoke', 'api', 'recipe-api-health'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'Fast HTTP liveness check asserting status < 500',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'Fast HTTP liveness check asserting status < 500',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-api-health'],
    },
    {
      id: 'recipe-api-unknown-route-graceful-4xx',
      title: 'Unknown API route returns graceful 4xx instead of unhandled 500',
      description:
        'Requesting a non-existent API path returns a controlled 4xx status (401/403/404) rather than crashing middleware with an HTTP 500',
      targetPath: UNKNOWN_API_PROBE,
      steps: [
        {
          action: 'api-call',
          target: UNKNOWN_API_PROBE,
          value: 'EXPECT_NO_5XX',
          description: `GET ${UNKNOWN_API_PROBE} — expect controlled non-5xx response`,
        },
      ],
      tags: ['api-health', 'error-handling', 'api', 'recipe-api-health'],
      recommendations: [
        {
          adapter: 'playwright',
          reason: 'Catches brittle catch-all middleware or unhandled route exceptions',
          confidence: 'high',
        },
        {
          adapter: 'cypress-e2e',
          reason: 'Catches brittle catch-all middleware or unhandled route exceptions',
          confidence: 'high',
        },
      ],
      sourceGapIds: ['recipe-api-health'],
    },
  ];
}
