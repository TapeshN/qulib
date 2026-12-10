import type { GapAnalysis } from '../schemas/gap-analysis.schema.js';
import { safeWriteFileWithinRoot } from '../security/safe-write.js';

export async function writeJsonReport(analysis: GapAnalysis, outputDir: string): Promise<void> {
  const filePath = await safeWriteFileWithinRoot(
    outputDir,
    'report.json',
    JSON.stringify(analysis, null, 2)
  );
  console.log(`[qulib] JSON report written to ${filePath}`);
}
