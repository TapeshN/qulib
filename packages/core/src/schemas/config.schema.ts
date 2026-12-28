import { z } from 'zod';
import { HttpUrlSchema } from '../security/url-safety.js';

export type ExplorerType = 'playwright' | 'cypress';
export type AdapterType = 'playwright' | 'cypress-e2e' | 'cypress-component' | 'api' | 'accessibility';

export const DEFAULT_AUTH_USERNAME_SELECTOR =
  'input#signInName, input#email, input[type="email"], input[name*="email" i]';
export const DEFAULT_AUTH_PASSWORD_SELECTOR =
  'input#password, input[type="password"]';
export const DEFAULT_AUTH_SUBMIT_SELECTOR =
  'button#next, button[type="submit"], input[type="submit"]';

export const FormLoginAuthSchema = z.object({
  type: z.literal('form-login'),
  loginUrl: HttpUrlSchema,
  allowedAuthOrigins: z.array(HttpUrlSchema).max(20).optional(),
  allowInitialIdpRedirect: z
    .boolean()
    .optional()
    .describe(
      'Declares that the initial unauthenticated navigation is expected to redirect to a separate identity-provider origin. It never approves an origin on its own: the IdP origin must be listed in allowedAuthOrigins, and a redirect, frame, or popup to any other origin is refused before credentials are entered.'
    ),
  credentials: z.object({
    username: z.string(),
    password: z.string(),
  }),
  selectors: z
    .object({
      username: z.string().min(1).optional(),
      password: z.string().min(1).optional(),
      submit: z.string().min(1).optional(),
      next: z.string().min(1).optional(),
    })
    .optional(),
  successIndicator: z
    .object({
      urlContains: z.string().optional(),
      selectorVisible: z.string().optional(),
    })
    .optional(),
});

export const StorageStateAuthSchema = z.object({
  type: z.literal('storage-state'),
  path: z.string().min(1),
  allowedRootDir: z.string().optional(),
  requireOwnerOnly: z.boolean().optional(),
  allowedOrigins: z.array(HttpUrlSchema).max(20).optional(),
  strictAllEntriesApproved: z.boolean().optional(),
  /** Accept only cookies whose domain is exactly an approved host (defaults on for handle roots). */
  requireExactCookieHosts: z.boolean().optional(),
});

export const AuthConfigSchema = z.discriminatedUnion('type', [FormLoginAuthSchema, StorageStateAuthSchema]);

export type FormLoginAuthConfig = z.infer<typeof FormLoginAuthSchema>;
export type StorageStateAuthConfig = z.infer<typeof StorageStateAuthSchema>;
export type AuthConfig = z.infer<typeof AuthConfigSchema>;

export const HarnessConfigSchema = z.object({
  maxPagesToScan: z.number().int().positive(),
  maxDepth: z.number().int().positive(),
  minPagesForConfidence: z.number().int().min(1).default(3),
  timeoutMs: z.number().int().positive(),
  retryCount: z.number().int().min(0),
  llmTokenBudget: z
    .number()
    .int()
    .positive()
    .max(32768)
    .describe(
      'Legacy name: max output tokens for a single LLM completion request. Prefer llmMaxOutputTokensPerCall when set.'
    ),
  llmMaxOutputTokensPerCall: z
    .number()
    .int()
    .positive()
    .max(32768)
    .optional()
    .describe('When set, overrides llmTokenBudget (same semantics: per-completion output cap, not a multi-call total).'),
  testGenerationLimit: z.number().int().positive(),
  enableLlmScenarios: z
    .boolean()
    .default(true)
    .describe('When false, scenario generation uses templates only (no LLM calls).'),
  readOnlyMode: z.boolean(),
  requireHumanReview: z.boolean(),
  failOnConsoleError: z.boolean(),
  explorer: z
    .enum(['playwright', 'cypress'])
    .default('playwright')
    .describe(
      "Browser explorer to use. 'playwright' is the production explorer. " +
        "'cypress' is reserved for future Cypress-driven exploration and is not yet implemented — " +
        'it will throw at runtime. Always use playwright in production.'
    ),
  defaultAdapter: z.enum(['playwright', 'cypress-e2e', 'cypress-component', 'api', 'accessibility']).default('playwright'),
  adapters: z.array(z.enum(['playwright', 'cypress-e2e', 'cypress-component', 'api', 'accessibility'])).default(['playwright']),
  llmProvider: z.enum(['anthropic', 'ollama']).optional(),
  llmModel: z.string().optional(),
  llmBaseUrl: z.string().url().optional(),
  noEgress: z
    .boolean()
    .optional()
    .describe('When true, forbids cloud LLM egress and non-loopback LLM endpoints; enforces local-only execution.'),
  checkLayoutGeometry: z
    .boolean()
    .optional()
    .describe('When true (default), measures dual-viewport 1440x900 + 390x844 rendered layout geometry invariants.'),
  exploreStatefulUi: z
    .boolean()
    .optional()
    .describe('When true (default), exercises bounded mutation-safe tabs, disclosures, and dialogs plus no-op control checks.'),
  enableFakeMediaStream: z
    .boolean()
    .optional()
    .describe(
      'When true, launches headless Chromium with --use-fake-ui-for-media-stream and --use-fake-device-for-media-stream so WebRTC pre-join device lobbies crawl cleanly while preserving WebRTC UDP egress lockdown.'
    ),
  maxInteractionsPerPage: z
    .number()
    .int()
    .min(0)
    .max(15)
    .optional()
    .describe('Maximum safe in-page UI interactions per crawled route (default 5).'),
  priorityPaths: z
    .array(z.string())
    .optional()
    .describe('Route paths prioritized at the front of the crawl queue (e.g. from git diff blast-radius mapping).'),
  retainRawAuthenticatedBody: z
    .boolean()
    .optional()
    .describe('Privileged opt-in (default false): retain truncated HTML bodySnippet on authenticated crawls.'),
  retainRawAuthenticatedConsole: z
    .boolean()
    .optional()
    .describe(
      'Privileged opt-in (default false): retain scrubbed target-controlled console.error text on authenticated crawls. When false, authenticated console errors are minimized to static placeholders.'
    ),
  networkPolicy: z
    .object({
      allowPrivateTargets: z.boolean().optional(),
      allowedTargetOrigins: z.array(HttpUrlSchema).max(50).optional(),
    })
    .optional()
    .describe('Browser destination & SSRF network policy enforced before navigation and across all hops.'),
  outputDir: z.string().optional(),
  scoringWeights: z
    .object({
      critical: z.number().min(0).max(100).optional(),
      high: z.number().min(0).max(100).optional(),
      medium: z.number().min(0).max(100).optional(),
      low: z.number().min(0).max(100).optional(),
    })
    .optional(),
  auth: AuthConfigSchema.optional(),
});

export type HarnessConfig = z.infer<typeof HarnessConfigSchema>;

export function resolveMaxOutputTokensPerLlmCall(config: HarnessConfig): number {
  return config.llmMaxOutputTokensPerCall ?? config.llmTokenBudget;
}

export const AuthPathRequirementsSchema = z.discriminatedUnion('method', [
  z.object({ method: z.literal('storage-state'), instruction: z.string() }),
  z.object({
    method: z.literal('credentials'),
    fields: z.array(
      z.object({
        name: z.string(),
        label: z.string(),
        type: z.enum(['text', 'password', 'email', 'select', 'checkbox']),
        observedOptions: z.array(z.string()).default([]),
      })
    ),
  }),
  z.object({ method: z.literal('unknown'), instruction: z.string() }),
]);

export const AuthPathSchema = z.object({
  id: z.string(),
  label: z.string(),
  type: z.enum(['oauth', 'oauth-unknown', 'form-login', 'form-multi', 'magic-link', 'unknown']),
  provider: z.string().nullable(),
  source: z.enum(['built-in', 'user-local', 'heuristic']),
  automatable: z.boolean(),
  confidence: z.enum(['high', 'medium', 'low']),
  requirements: AuthPathRequirementsSchema,
});

export const DetectedAuthSchema = z.object({
  hasAuth: z.boolean(),
  type: z.enum(['none', 'form-login', 'oauth', 'magic-link', 'unknown']),
  provider: z.string().nullable(),
  loginUrl: z.string().nullable(),
  observedSelectors: z
    .object({
      usernameSelector: z.string().nullable(),
      passwordSelector: z.string().nullable(),
      submitSelector: z.string().nullable(),
    })
    .nullable(),
  oauthButtons: z.array(
    z.object({
      provider: z.string(),
      text: z.string(),
    })
  ),
  authOptions: z.array(AuthPathSchema).optional(),
  recommendation: z.string(),
});

export type DetectedAuth = z.infer<typeof DetectedAuthSchema>;

export const AuthExplorationSchema = z.object({
  url: z.string(),
  authRequired: z.boolean(),
  authScope: z.enum(['site-wide', 'section-only', 'optional', 'none']),
  authPaths: z.array(AuthPathSchema),
  observedAt: z.string(),
  suggestedAgentBehavior: z.string(),
  unrecognizedButtons: z
    .array(
      z.object({
        label: z.string(),
        hint: z.string(),
      })
    )
    .default([]),
});

export type AuthPathRequirements = z.infer<typeof AuthPathRequirementsSchema>;
export type AuthPath = z.infer<typeof AuthPathSchema>;
export type AuthExploration = z.infer<typeof AuthExplorationSchema>;
