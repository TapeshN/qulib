/**
 * `qulib manifest` — infer, validate, compile, and lint against the canonical
 * secret-free Qulib Product & FE/BE Engineering Standards Manifest (`qulib.manifest.json`).
 *
 * Subcommands:
 *   manifest init           — infer a secret-free manifest from a repo and write it safely within the repo root
 *   manifest validate       — validate a manifest JSON file against QulibProductManifestSchema
 *   manifest capsule        — compile a <=4 KB deterministic Markdown Standards Capsule
 *   manifest check-artifact — deterministically lint a feature, test, patch, commit, branch, or bug ticket
 */
import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, normalize, relative, resolve } from 'node:path';
import type { Command } from 'commander';
import {
  QulibProductManifestSchema,
  type QulibProductManifest,
} from '../schemas/product-manifest.schema.js';
import {
  ARTIFACT_KINDS,
  DEFAULT_STANDARDS_CAPSULE_MAX_BYTES,
  MIN_STANDARDS_CAPSULE_MAX_BYTES,
  compileStandardsCapsule,
  inferProductManifestFromRepo,
  validateArtifactAgainstStandards,
  type ArtifactConformanceResult,
  type ArtifactKind,
  type StandardsCapsuleResult,
} from '../tools/manifest/index.js';
import { readBoundedRegularFile } from '../security/bounded-read.js';
import { safeWriteFileWithinRoot } from '../security/safe-write.js';
import { assertCredentialFreeCliUrl } from '../security/url-safety.js';

const MAX_MANIFEST_FILE_BYTES = 1024 * 1024; // 1 MiB
const MAX_ARTIFACT_INPUT_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface ManifestInitOptions {
  repo?: string;
  name?: string;
  stagingUrl?: string;
  productionUrl?: string;
  out?: string;
  json?: boolean;
  cwd?: string;
}

export interface ManifestInitResult {
  outPath: string;
  manifest: QulibProductManifest;
}

export interface ManifestValidateOptions {
  file: string;
  json?: boolean;
  cwd?: string;
}

export interface ManifestValidateResult {
  valid: boolean;
  file: string;
  productName?: string;
  schemaVersion?: string;
  issues: Array<{ path: string; message: string }>;
}

export interface ManifestCapsuleOptions {
  file: string;
  maxBytes?: number;
  json?: boolean;
  cwd?: string;
}

export interface ManifestCheckArtifactOptions {
  manifest: string;
  kind: string;
  input: string;
  json?: boolean;
  cwd?: string;
}

async function loadManifestFromFile(filePath: string, cwd: string): Promise<{
  absPath: string;
  rawParsed?: unknown;
  parseError?: string;
}> {
  const absPath = isAbsolute(filePath) ? resolve(filePath) : resolve(cwd, filePath);
  const raw = await readBoundedRegularFile(absPath, {
    maxBytes: MAX_MANIFEST_FILE_BYTES,
    label: 'manifest file',
  });
  try {
    return { absPath, rawParsed: JSON.parse(raw) as unknown };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { absPath, parseError: `Invalid JSON in manifest file: ${msg}` };
  }
}

async function resolveContainedRelativeOutputPath(
  canonicalRepoRoot: string,
  outOption: string
): Promise<string> {
  const trimmed = outOption.trim();
  if (!trimmed) {
    throw new Error('Security violation: --out must be a non-empty file path inside the repository root.');
  }

  // Reject explicit traversal or absolute paths outside the repository root before writing
  const candidateAbs = isAbsolute(trimmed)
    ? resolve(trimmed)
    : resolve(canonicalRepoRoot, trimmed);
  const rel = relative(canonicalRepoRoot, candidateAbs);
  const normRel = normalize(rel);

  if (
    !normRel ||
    normRel === '.' ||
    normRel.startsWith('..') ||
    isAbsolute(normRel) ||
    normRel.split(/[\\/]+/).includes('..')
  ) {
    throw new Error(
      `Security violation: --out path "${outOption}" escapes repository root "${canonicalRepoRoot}".`
    );
  }
  return normRel;
}

export async function runManifestInit(
  options: ManifestInitOptions,
  out: (line: string) => void = (line) => console.log(line)
): Promise<ManifestInitResult> {
  const cwd = options.cwd ?? process.cwd();
  const rawRepo = options.repo?.trim()
    ? isAbsolute(options.repo.trim())
      ? resolve(options.repo.trim())
      : resolve(cwd, options.repo.trim())
    : resolve(cwd);
  const canonicalRepoRoot = await realpath(rawRepo);

  const stagingUrl = options.stagingUrl?.trim()
    ? assertCredentialFreeCliUrl(options.stagingUrl.trim(), '--staging-url').toString()
    : undefined;
  const productionUrl = options.productionUrl?.trim()
    ? assertCredentialFreeCliUrl(options.productionUrl.trim(), '--production-url').toString()
    : undefined;

  const outArg = options.out?.trim() || '.qulib/qulib.manifest.json';
  const relOut = await resolveContainedRelativeOutputPath(canonicalRepoRoot, outArg);

  const manifest = await inferProductManifestFromRepo({
    repoPath: canonicalRepoRoot,
    ...(options.name?.trim() ? { productName: options.name.trim() } : {}),
    ...(stagingUrl ? { stagingUrl } : {}),
    ...(productionUrl ? { productionUrl } : {}),
  });

  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
  // A local client manifest (staging URL, roles, workflows) is owner-only, like other host state.
  const writtenPath = await safeWriteFileWithinRoot(canonicalRepoRoot, relOut, serialized, {
    mode: 0o600,
    dirMode: 0o700,
    trustedBaseDir: canonicalRepoRoot,
  });

  if (options.json) {
    out(JSON.stringify({ outPath: writtenPath, manifest }, null, 2));
  } else {
    out(
      `[qulib] Wrote secret-free product manifest to ${writtenPath}\n` +
        `  product:   ${manifest.product.name}\n` +
        `  surfaces:  ${manifest.product.surfaces.join(', ')}\n` +
        `  fe runner: ${manifest.standards.fe.runner} (${manifest.standards.spec.format})\n` +
        `  be client: ${manifest.standards.be.clientPattern}`
    );
  }

  return { outPath: writtenPath, manifest };
}

export async function runManifestValidate(
  options: ManifestValidateOptions,
  out: (line: string) => void = (line) => console.log(line)
): Promise<ManifestValidateResult> {
  const cwd = options.cwd ?? process.cwd();
  const loaded = await loadManifestFromFile(options.file, cwd);
  if (loaded.parseError) {
    const res: ManifestValidateResult = {
      valid: false,
      file: loaded.absPath,
      issues: [{ path: '', message: loaded.parseError }],
    };
    if (options.json) {
      out(JSON.stringify(res, null, 2));
    } else {
      out(`[qulib] Manifest INVALID: ${loaded.absPath}\n  • ${loaded.parseError}`);
    }
    return res;
  }

  const parsed = QulibProductManifestSchema.safeParse(loaded.rawParsed);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => ({
      path: i.path.join('.'),
      message: i.message,
    }));
    const res: ManifestValidateResult = {
      valid: false,
      file: loaded.absPath,
      issues,
    };
    if (options.json) {
      out(JSON.stringify(res, null, 2));
    } else {
      out(
        `[qulib] Manifest INVALID (${issues.length} issue(s)): ${loaded.absPath}\n` +
          issues.map((i) => `  • ${i.path || '(root)'}: ${i.message}`).join('\n')
      );
    }
    return res;
  }

  const res: ManifestValidateResult = {
    valid: true,
    file: loaded.absPath,
    productName: parsed.data.product.name,
    schemaVersion: parsed.data.schemaVersion,
    issues: [],
  };
  if (options.json) {
    out(JSON.stringify(res, null, 2));
  } else {
    out(
      `[qulib] Manifest VALID: ${loaded.absPath}\n` +
        `  schemaVersion: ${parsed.data.schemaVersion}\n` +
        `  product:       ${parsed.data.product.name}`
    );
  }
  return res;
}

export async function runManifestCapsule(
  options: ManifestCapsuleOptions,
  out: (line: string) => void = (line) => console.log(line)
): Promise<StandardsCapsuleResult> {
  const cwd = options.cwd ?? process.cwd();
  const loaded = await loadManifestFromFile(options.file, cwd);
  if (loaded.parseError) {
    throw new Error(loaded.parseError);
  }
  const manifest = QulibProductManifestSchema.parse(loaded.rawParsed);
  const maxBytes = options.maxBytes ?? DEFAULT_STANDARDS_CAPSULE_MAX_BYTES;
  const capsule = compileStandardsCapsule(manifest, { maxBytes });

  if (options.json) {
    out(JSON.stringify(capsule, null, 2));
  } else {
    out(capsule.markdown);
  }
  return capsule;
}

function assertArtifactKind(raw: string): ArtifactKind {
  if ((ARTIFACT_KINDS as readonly string[]).includes(raw)) {
    return raw as ArtifactKind;
  }
  throw new Error(
    `Invalid --kind "${raw}". Expected one of: ${ARTIFACT_KINDS.join(', ')}.`
  );
}

export async function runManifestCheckArtifact(
  options: ManifestCheckArtifactOptions,
  out: (line: string) => void = (line) => console.log(line)
): Promise<ArtifactConformanceResult> {
  const cwd = options.cwd ?? process.cwd();
  const kind = assertArtifactKind(options.kind.trim());
  const loaded = await loadManifestFromFile(options.manifest, cwd);
  if (loaded.parseError) {
    throw new Error(loaded.parseError);
  }
  const manifest = QulibProductManifestSchema.parse(loaded.rawParsed);

  const inputAbs = isAbsolute(options.input)
    ? resolve(options.input)
    : resolve(cwd, options.input);
  const content = await readBoundedRegularFile(inputAbs, {
    maxBytes: MAX_ARTIFACT_INPUT_BYTES,
    label: 'artifact input file',
  });

  const result = validateArtifactAgainstStandards(manifest, {
    kind,
    content,
    fileName: basename(inputAbs),
  });

  if (options.json) {
    out(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    out(`[qulib] Conformance PASS (${kind}): ${inputAbs} (0 violations)`);
  } else {
    out(
      `[qulib] Conformance FAIL (${kind}): ${inputAbs} (${result.violations.length} violation(s))\n` +
        result.violations
          .map((v) => `  • [${v.code}]${v.line !== undefined ? ` (line ${v.line})` : ''}: ${v.message}`)
          .join('\n')
    );
  }

  return result;
}

export function registerManifestCommand(program: Command): void {
  const manifest = program
    .command('manifest')
    .description(
      'Manage the secret-free Qulib Product & FE/BE Engineering Standards Manifest (stored locally in gitignored .qulib/ or ~/.qulib/ — do not commit client manifests to public repositories): infer from a repo, validate, compile a <=4 KB Standards Capsule, or lint artifacts.'
    );

  manifest
    .command('init')
    .description('Infer a secret-free manifest from a repository into a local private workspace path (deterministic, zero-LLM)')
    .option('--repo <dir>', 'Repository directory to inspect (default: cwd)')
    .option('--name <product>', 'Override inferred product name')
    .option('--staging-url <url>', 'Optional credential-free staging HTTP(S) URL')
    .option('--production-url <url>', 'Optional credential-free production HTTP(S) URL')
    .option(
      '--out <path>',
      'Output manifest path inside --repo/cwd (default: .qulib/qulib.manifest.json — keep client manifests local/gitignored)',
      '.qulib/qulib.manifest.json'
    )
    .option('--json', 'Emit JSON output to stdout', false)
    .action(
      async (options: {
        repo?: string;
        name?: string;
        stagingUrl?: string;
        productionUrl?: string;
        out?: string;
        json?: boolean;
      }) => {
        await runManifestInit({
          repo: options.repo,
          name: options.name,
          stagingUrl: options.stagingUrl,
          productionUrl: options.productionUrl,
          out: options.out,
          json: Boolean(options.json),
        });
      }
    );

  manifest
    .command('validate <file>')
    .description('Validate a qulib.manifest.json file against QulibProductManifestSchema')
    .option('--json', 'Emit JSON validation report to stdout', false)
    .action(async (file: string, options: { json?: boolean }) => {
      const res = await runManifestValidate({ file, json: Boolean(options.json) });
      if (!res.valid) {
        process.exitCode = 1;
      }
    });

  manifest
    .command('capsule <file>')
    .description('Compile a compact <=4 KB Markdown Standards Capsule from a validated manifest')
    .option(
      '--max-bytes <n>',
      `Maximum UTF-8 byte length (min ${MIN_STANDARDS_CAPSULE_MAX_BYTES}, default ${DEFAULT_STANDARDS_CAPSULE_MAX_BYTES})`,
      String(DEFAULT_STANDARDS_CAPSULE_MAX_BYTES)
    )
    .option('--json', 'Emit { markdown, byteLength, sha256 } JSON to stdout', false)
    .action(async (file: string, options: { maxBytes?: string; json?: boolean }) => {
      const parsedMax = Number(options.maxBytes ?? DEFAULT_STANDARDS_CAPSULE_MAX_BYTES);
      if (!Number.isInteger(parsedMax) || parsedMax < MIN_STANDARDS_CAPSULE_MAX_BYTES) {
        throw new Error(
          `--max-bytes must be an integer >= ${MIN_STANDARDS_CAPSULE_MAX_BYTES} (got "${String(options.maxBytes)}").`
        );
      }
      await runManifestCapsule({
        file,
        maxBytes: parsedMax,
        json: Boolean(options.json),
      });
    });

  manifest
    .command('check-artifact')
    .description('Deterministically validate an artifact against a manifest (exits non-zero on violations)')
    .requiredOption('--manifest <file>', 'Path to qulib.manifest.json')
    .requiredOption(
      '--kind <kind>',
      `Artifact kind (${ARTIFACT_KINDS.join(' | ')})`
    )
    .requiredOption('--input <file>', 'Path to the artifact file to check')
    .option('--json', 'Emit { ok, violations } JSON to stdout', false)
    .action(
      async (options: {
        manifest: string;
        kind: string;
        input: string;
        json?: boolean;
      }) => {
        const result = await runManifestCheckArtifact({
          manifest: options.manifest,
          kind: options.kind,
          input: options.input,
          json: Boolean(options.json),
        });
        if (!result.ok) {
          process.exitCode = 1;
        }
      }
    );
}
