import { existsSync } from 'fs';
import { join, resolve, isAbsolute } from 'path';
import { ZodError } from 'zod';
import type { ZodSchema } from 'zod';
import { readBoundedRegularFile } from '../security/bounded-read.js';
import { safeWriteFileWithinRoot } from '../security/safe-write.js';

export function resolveScanStateBaseDir(outputDir?: string): string {
  if (outputDir === undefined || outputDir === '') {
    return join(process.cwd(), '.scan-state');
  }
  return isAbsolute(outputDir) ? resolve(outputDir) : resolve(process.cwd(), outputDir);
}

/**
 * Where qulib writes `report.json` and `report.md` for non-ephemeral runs.
 *
 * When `outputDir` is set in HarnessConfig, both scan state and reports share that
 * directory (state files and report files have non-overlapping names). When unset,
 * reports default to `<cwd>/output` (the legacy default) while state defaults to
 * `<cwd>/.scan-state` — separate so a casual `git add output/` doesn't accidentally
 * commit scan state.
 */
export function resolveReportDir(outputDir?: string): string {
  if (outputDir === undefined || outputDir === '') {
    return join(process.cwd(), 'output');
  }
  return isAbsolute(outputDir) ? resolve(outputDir) : resolve(process.cwd(), outputDir);
}

export class StateManager {
  private readonly stateDir: string;

  constructor(scanStateBaseDir?: string) {
    this.stateDir = resolveScanStateBaseDir(scanStateBaseDir);
  }

  async readState<T>(filename: string, schema: ZodSchema<T>): Promise<T> {
    const filepath = join(this.stateDir, filename);
    if (!existsSync(filepath)) {
      throw new Error(`State file missing: ${filename} (${filepath})`);
    }

    let parsedJson: unknown;
    try {
      const raw = await readBoundedRegularFile(filepath, {
        maxBytes: 10 * 1024 * 1024,
        allowedRoots: [this.stateDir],
        label: `state file ${filename}`,
      });
      parsedJson = JSON.parse(raw);
    } catch (error) {
      if (error instanceof SyntaxError) {
        throw new Error(`Invalid JSON in state file ${filename}: ${error.message}`);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read state file ${filename}: ${message}`);
    }

    try {
      return schema.parse(parsedJson);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new Error(`Schema validation failed for state file ${filename}: ${JSON.stringify(error.issues)}`);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to validate state file ${filename}: ${message}`);
    }
  }

  async writeState<T>(filename: string, data: T, schema: ZodSchema<T>): Promise<void> {
    const filepath = join(this.stateDir, filename);

    let validatedData: T;
    try {
      validatedData = schema.parse(data);
    } catch (error) {
      if (error instanceof ZodError) {
        throw new Error(`Schema validation failed for state file ${filename}: ${JSON.stringify(error.issues)}`);
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to validate state data for ${filename}: ${message}`);
    }

    await safeWriteFileWithinRoot(this.stateDir, filename, JSON.stringify(validatedData, null, 2));
  }
}
