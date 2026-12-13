import { existsSync, lstatSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export const DEFAULT_STORAGE_STATE_OUT = './qulib-storage-state.json';

function pathExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function isInsideGitWorkTree(startDir: string): boolean {
  let dir = resolve(startDir);
  for (;;) {
    if (existsSync(resolve(dir, '.git'))) return true;
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/**
 * Resolves `--out` for `qulib auth init` and `qulib auth login`. Without `--out` the session lands
 * in the current directory. A checkout can plant a tracked `qulib-storage-state.json` there, and
 * the capture would fill it with live cookies for the next ordinary commit to publish, so the
 * default is refused when that file already exists inside a git work tree.
 */
export function resolveSessionOutputPath(out: string | undefined, cwd: string = process.cwd()): string {
  if (out !== undefined && out.trim() !== '') return out;
  const defaultAbs = resolve(cwd, DEFAULT_STORAGE_STATE_OUT);
  if (pathExists(defaultAbs) && isInsideGitWorkTree(dirname(defaultAbs))) {
    throw new Error(
      `Refusing to write a captured session over the existing ${DEFAULT_STORAGE_STATE_OUT} inside a git checkout ` +
        '(it may be a tracked file that a later commit would publish). Pass --out with a private path, ' +
        'for example --out ~/.qulib/sessions/<name>.json.'
    );
  }
  return DEFAULT_STORAGE_STATE_OUT;
}
