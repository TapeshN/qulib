import { z } from 'zod';

export const BlastRadiusApiItemSchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'unknown']),
  path: z.string(),
  sourceFile: z.string(),
});

export const BlastRadiusResultSchema = z.object({
  computedAt: z.string().datetime(),
  repoPath: z.string(),
  diffRef: z.string(),
  changedFiles: z.array(z.string()),
  reachedFiles: z.array(z.string()),
  affectedRoutes: z.array(z.string()),
  untestedAffectedRoutes: z.array(z.string()),
  affectedApis: z.array(BlastRadiusApiItemSchema),
  globalImpact: z.boolean(),
  globalImpactReasons: z.array(z.string()),
  /**
   * True when any source needed for the analysis (repo inventory, API surface, or the
   * reverse-import graph) was skipped by scan budgets. An incomplete result may MISS
   * affected routes/APIs: an empty or short `affectedRoutes` list is not proof of no impact.
   */
  truncated: z.boolean().optional(),
  /** Number of files/items omitted across the scans that fed this result. */
  omittedCount: z.number().int().min(0).optional(),
  /** Human-readable budget/skip warnings from those scans. */
  scanWarnings: z.array(z.string()).optional(),
});

export type BlastRadiusApiItem = z.infer<typeof BlastRadiusApiItemSchema>;
export type BlastRadiusResult = z.infer<typeof BlastRadiusResultSchema>;
