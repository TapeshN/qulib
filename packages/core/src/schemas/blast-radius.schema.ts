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
});

export type BlastRadiusApiItem = z.infer<typeof BlastRadiusApiItemSchema>;
export type BlastRadiusResult = z.infer<typeof BlastRadiusResultSchema>;
