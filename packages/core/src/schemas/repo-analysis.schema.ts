import { z } from 'zod';
import { AutomationMaturitySchema } from './automation-maturity.schema.js';

export const DetectedFrameworkPrimarySchema = z.enum([
  'nextjs-app-router',
  'nextjs-pages-router',
  'express',
  'remix',
  'nuxt',
  'sveltekit',
  'astro',
  'vite',
  'unknown',
]);

export const FrameworkDetectionConfidenceSchema = z.enum(['high', 'medium', 'low']);

export const TestFrameworkDetectedSchema = z.enum([
  'playwright',
  'cypress-e2e',
  'cypress-component',
  'jest',
  'vitest',
  'other',
]);

export const FrameworkDetectionSchema = z.object({
  primary: DetectedFrameworkPrimarySchema,
  confidence: FrameworkDetectionConfidenceSchema,
  evidence: z.array(z.string()),
  testFrameworks: z.array(TestFrameworkDetectedSchema),
});

export type DetectedFrameworkPrimary = z.infer<typeof DetectedFrameworkPrimarySchema>;
export type FrameworkDetectionResult = z.infer<typeof FrameworkDetectionSchema>;

export const RepoRouteSchema = z.object({
  path: z.string(),
  file: z.string(),
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'unknown']),
});

export const TestMethodEvidenceSchema = z.object({
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string(),
});

export const TestFileSchema = z.object({
  file: z.string(),
  type: z.enum(['playwright', 'cypress-e2e', 'cypress-component', 'jest', 'vitest', 'other']),
  coveredPaths: z.array(z.string()),
  /**
   * Optional (additive): HTTP requests this test source visibly makes, as method + path pairs
   * (e.g. `request(app).post('/api/orders')`, `fetch(url, { method: 'DELETE' })`). API coverage
   * fails closed on it: a write endpoint (POST/PUT/PATCH/DELETE) counts as covered only with
   * matching method evidence; path-only evidence covers GET/HEAD. Omitted when none was found.
   */
  methodEvidence: z.array(TestMethodEvidenceSchema).optional(),
});

export const CypressStructureSchema = z.object({
  detected: z.boolean(),
  e2eFolder: z.string().optional(),
  componentFolder: z.string().optional(),
  fixturesFolder: z.string().optional(),
  supportFolder: z.string().optional(),
  hasCommandsFile: z.boolean(),
  existingE2eFiles: z.array(z.string()),
  existingComponentFiles: z.array(z.string()),
});

export const CiProbeResultSchema = z.object({
  status: z.enum(['detected', 'none', 'unknown']),
  evidence: z.array(z.string()),
  truncated: z.boolean().optional(),
  reason: z.string().optional(),
});

export type CiProbeResult = z.infer<typeof CiProbeResultSchema>;

export const RepoAnalysisSchema = z.object({
  scannedAt: z.string().datetime(),
  repoPath: z.string(),
  routes: z.array(RepoRouteSchema),
  testFiles: z.array(TestFileSchema),
  missingTestIds: z.array(z.string()),
  interactiveTsxFilesScanned: z.number().int().min(0).optional(),
  cypressStructure: CypressStructureSchema,
  framework: FrameworkDetectionSchema.optional(),
  ciProbe: CiProbeResultSchema.optional(),
  automationMaturity: AutomationMaturitySchema.optional(),
  truncated: z.boolean().optional(),
  omittedCount: z.number().int().min(0).optional(),
  scanWarnings: z.array(z.string()).optional(),
});

export type RepoAnalysis = z.infer<typeof RepoAnalysisSchema>;
export type CypressStructure = z.infer<typeof CypressStructureSchema>;
