import type { NeutralScenario, TestStep } from '../schemas/gap-analysis.schema.js';

/**
 * Validates whether a `navigate` or `api-call` step target is safe to emit into
 * executable Playwright/Cypress test code:
 * - Single-slash app-relative paths (`/checkout`, `/api/health`) are safe (resolved against baseUrl).
 * - Scheme-relative (`//evil.example`), backslash-prefixed (`/\evil`), control chars,
 *   userinfo (`user:pass@`), non-HTTP schemes, and unapproved absolute origins are REJECTED.
 */
export function isSafeScenarioNetworkTarget(
  rawTarget: string | undefined,
  approvedOrigins?: ReadonlySet<string>
): boolean {
  if (!rawTarget) return true;
  const trimmed = rawTarget.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;

  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return false;
    }
    return true;
  }

  // Reject any scheme-bearing or absolute URL unless its origin is explicitly approved
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    if (approvedOrigins && approvedOrigins.has(parsed.origin)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Sanitizes an untrusted (e.g. LLM-generated) `NeutralScenario` so `navigate` and
 * `api-call` steps cannot target arbitrary external, private, or metadata URLs.
 * Disallowed steps are dropped from executable output; if every step in a scenario
 * is dropped, returns `null` so the caller falls back to deterministic templates.
 */
export function sanitizeGeneratedScenario(
  scenario: NeutralScenario,
  approvedOrigins?: ReadonlySet<string>
): NeutralScenario | null {
  const safeSteps: TestStep[] = [];
  for (const step of scenario.steps) {
    if (step.action === 'navigate' || step.action === 'api-call') {
      const candidate = step.target ?? step.value ?? '/';
      if (!isSafeScenarioNetworkTarget(candidate, approvedOrigins)) {
        continue;
      }
    }
    safeSteps.push(step);
  }
  if (safeSteps.length === 0) {
    return null;
  }
  const safeTargetPath = isSafeScenarioNetworkTarget(scenario.targetPath, approvedOrigins)
    ? scenario.targetPath
    : '/';
  return {
    ...scenario,
    targetPath: safeTargetPath,
    steps: safeSteps,
  };
}
