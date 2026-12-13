/**
 * Dependency-free, in-process per-session rate limiter, cost-weighted + cumulative
 * budget guard, and concurrency semaphore shared across ALL LLM-capable MCP tools
 * (`qulib_analyze_app`, `qulib_scaffold_tests`, `qulib_validate_spec`,
 * `qulib_score_bug_report`, `qulib_score_decisions`) for BOTH cloud (Anthropic)
 * and local (Ollama) providers.
 *
 * Charges batched and high-token/high-cost operations BEFORE local or remote
 * execution begins, preventing paid API quota exhaustion, cost amplification,
 * and local inference socket/CPU starvation.
 */

const WINDOW_MS = 60_000;
const DEFAULT_MAX_CALLS_PER_MIN = 60;
const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_MAX_CUMULATIVE_UNITS = 5000;
/** Env var that overrides the default per-session judge/LLM call unit budget per minute. */
export const JUDGE_MAX_CALLS_ENV = 'QULIB_JUDGE_MAX_CALLS_PER_MIN';
/** Env var that overrides the maximum concurrent LLM-backed MCP requests (shared across Anthropic + Ollama). */
export const JUDGE_MAX_CONCURRENT_ENV = 'QULIB_JUDGE_MAX_CONCURRENT';
/** Env var that overrides the process-wide cumulative LLM cost-unit ceiling (<= 0 disables). */
export const JUDGE_MAX_CUMULATIVE_UNITS_ENV = 'QULIB_JUDGE_MAX_CUMULATIVE_UNITS';
/** Above this many tracked keys, sweep expired windows to bound memory. */
const SWEEP_THRESHOLD = 1000;

export interface LlmCostEstimateInput {
  /** Projected number of LLM calls in this request (e.g. requirement count). */
  calls?: number;
  /** Maximum output tokens requested per call (default 4096). */
  maxOutputTokens?: number;
  /** Provider kind ('anthropic' | 'ollama'). */
  provider?: 'anthropic' | 'ollama';
  /** Model identifier (e.g. claude-haiku-4-5-20251001, claude-sonnet-4-6, qwen3.5:9b). */
  model?: string;
}

/**
 * Computes cost-weighted rate-limit units from projected call count, worst-case
 * max output tokens, and model tier so a 32K or expensive-model request cannot
 * masquerade as a 1-unit 4K Haiku call:
 * - Token factor: `ceil(maxOutputTokens / 4096)` (4096 → 1x, 8192 → 2x, 32768 → 8x)
 * - Model weight (Anthropic): Haiku → 1x, Sonnet → 3x, Opus → 10x, other → 3x; Ollama → 1x
 */
export function computeLlmCostUnits(input: LlmCostEstimateInput): number {
  const calls = Math.max(1, Math.floor(Number.isFinite(input.calls ?? 1) ? (input.calls ?? 1) : 1));
  const maxTokens = Math.max(
    1,
    Math.floor(Number.isFinite(input.maxOutputTokens ?? 4096) ? (input.maxOutputTokens ?? 4096) : 4096)
  );
  const tokenMultiplier = Math.max(1, Math.ceil(maxTokens / 4096));

  let modelWeight = 1;
  if (input.provider !== 'ollama') {
    const m = (input.model ?? '').toLowerCase();
    if (!m || m.includes('haiku')) {
      modelWeight = 1;
    } else if (m.includes('opus')) {
      modelWeight = 10;
    } else if (m.includes('sonnet')) {
      modelWeight = 3;
    } else {
      modelWeight = 3;
    }
  }

  return calls * tokenMultiplier * modelWeight;
}

export interface RateLimitDecision {
  /** Whether this call (or batch of `cost` units) is permitted. */
  allowed: boolean;
  /** Configured limit (units per window). 0 means the per-minute limiter is disabled. */
  limit: number;
  /** Units remaining in the current window after this decision. */
  remaining: number;
  /** Milliseconds until the current window resets (0 when allowed or disabled). */
  retryAfterMs: number;
  /** True when denied specifically by the process-wide cumulative budget ceiling. */
  cumulativeExhausted?: boolean;
  /** Remaining process-wide cumulative cost units (Infinity when disabled). */
  cumulativeRemaining?: number;
}

interface WindowState {
  windowStart: number;
  count: number;
}

export interface RateLimiterOptions {
  /** Max allowed units per 60s window. <= 0 disables the per-minute window limiter. */
  maxCallsPerMinute: number;
  /** Max concurrent in-flight LLM operations across all providers (<= 0 disables). */
  maxConcurrent?: number;
  /** Process-wide cumulative cost-unit ceiling (<= 0 disables). Default 5000. */
  maxCumulativeUnits?: number;
  /** Injectable clock for deterministic tests. Defaults to Date.now. */
  now?: () => number;
}

export class RateLimiter {
  private readonly maxCalls: number;
  private readonly maxConcurrentCount: number;
  private readonly maxCumulative: number;
  private readonly now: () => number;
  private readonly windows = new Map<string, WindowState>();
  private inFlight = 0;
  private cumulativeUsed = 0;

  constructor(options: RateLimiterOptions) {
    this.maxCalls = Number.isFinite(options.maxCallsPerMinute)
      ? Math.floor(options.maxCallsPerMinute)
      : DEFAULT_MAX_CALLS_PER_MIN;
    this.maxConcurrentCount =
      options.maxConcurrent !== undefined && Number.isFinite(options.maxConcurrent)
        ? Math.floor(options.maxConcurrent)
        : DEFAULT_MAX_CONCURRENT;
    this.maxCumulative =
      options.maxCumulativeUnits !== undefined && Number.isFinite(options.maxCumulativeUnits)
        ? Math.floor(options.maxCumulativeUnits)
        : DEFAULT_MAX_CUMULATIVE_UNITS;
    this.now = options.now ?? Date.now;
  }

  /** Configured per-window unit budget (0 = disabled). */
  get limit(): number {
    return this.maxCalls;
  }

  /** Configured max concurrent LLM requests (0 = disabled). */
  get maxConcurrent(): number {
    return this.maxConcurrentCount;
  }

  /** Configured process-wide cumulative unit ceiling (<= 0 = disabled). */
  get cumulativeLimit(): number {
    return this.maxCumulative;
  }

  /** Units consumed across all sessions in this process lifetime. */
  get cumulativeConsumed(): number {
    return this.cumulativeUsed;
  }

  /**
   * Record `cost` projected LLM cost units against `key` and the process-wide
   * cumulative budget. All-or-nothing: when a batch exceeds either budget,
   * zero units are deducted. `options.cumulativeUnits` charges the cumulative budget
   * separately from the window (0 = request throttling only).
   */
  tryConsume(key: string, cost = 1, options?: { cumulativeUnits?: number }): RateLimitDecision {
    const units = Math.max(1, Math.floor(Number.isFinite(cost) ? cost : 1));
    // Units charged to the process-wide cumulative LLM budget. Defaults to the window cost; a
    // caller that only throttles requests (no LLM call confirmed yet) passes 0.
    const rawCumulative = options?.cumulativeUnits;
    const cumulativeUnits =
      rawCumulative === undefined
        ? units
        : Math.max(0, Math.floor(Number.isFinite(rawCumulative) ? rawCumulative : units));

    // Check process-wide cumulative budget FIRST (never resets across 60s windows)
    if (
      cumulativeUnits > 0 &&
      this.maxCumulative > 0 &&
      this.cumulativeUsed + cumulativeUnits > this.maxCumulative
    ) {
      return {
        allowed: false,
        limit: this.maxCalls,
        remaining: 0,
        retryAfterMs: 0,
        cumulativeExhausted: true,
        cumulativeRemaining: Math.max(0, this.maxCumulative - this.cumulativeUsed),
      };
    }

    // <= 0 disables the per-minute window limiter (still tracks cumulative if enabled).
    if (this.maxCalls <= 0) {
      this.cumulativeUsed += cumulativeUnits;
      return {
        allowed: true,
        limit: this.maxCalls,
        remaining: Number.POSITIVE_INFINITY,
        retryAfterMs: 0,
        cumulativeRemaining:
          this.maxCumulative > 0 ? Math.max(0, this.maxCumulative - this.cumulativeUsed) : Number.POSITIVE_INFINITY,
      };
    }

    const t = this.now();
    const state = this.windows.get(key);

    if (units > this.maxCalls) {
      const retryAfterMs =
        state && t - state.windowStart < WINDOW_MS ? Math.max(1, WINDOW_MS - (t - state.windowStart)) : WINDOW_MS;
      const currentUsed = state && t - state.windowStart < WINDOW_MS ? state.count : 0;
      return {
        allowed: false,
        limit: this.maxCalls,
        remaining: Math.max(0, this.maxCalls - currentUsed),
        retryAfterMs,
        cumulativeRemaining:
          this.maxCumulative > 0 ? Math.max(0, this.maxCumulative - this.cumulativeUsed) : Number.POSITIVE_INFINITY,
      };
    }

    if (!state || t - state.windowStart >= WINDOW_MS) {
      // Fresh window (first call for this key, or the prior window has elapsed).
      if (!state && this.windows.size >= SWEEP_THRESHOLD) this.sweepExpired(t);
      this.windows.set(key, { windowStart: t, count: units });
      this.cumulativeUsed += cumulativeUnits;
      return {
        allowed: true,
        limit: this.maxCalls,
        remaining: this.maxCalls - units,
        retryAfterMs: 0,
        cumulativeRemaining:
          this.maxCumulative > 0 ? Math.max(0, this.maxCumulative - this.cumulativeUsed) : Number.POSITIVE_INFINITY,
      };
    }

    if (state.count + units <= this.maxCalls) {
      state.count += units;
      this.cumulativeUsed += cumulativeUnits;
      return {
        allowed: true,
        limit: this.maxCalls,
        remaining: this.maxCalls - state.count,
        retryAfterMs: 0,
        cumulativeRemaining:
          this.maxCumulative > 0 ? Math.max(0, this.maxCumulative - this.cumulativeUsed) : Number.POSITIVE_INFINITY,
      };
    }

    // Over budget for this window.
    const retryAfterMs = Math.max(0, WINDOW_MS - (t - state.windowStart));
    return {
      allowed: false,
      limit: this.maxCalls,
      remaining: Math.max(0, this.maxCalls - state.count),
      retryAfterMs,
      cumulativeRemaining:
        this.maxCumulative > 0 ? Math.max(0, this.maxCumulative - this.cumulativeUsed) : Number.POSITIVE_INFINITY,
    };
  }

  /**
   * Acquire an in-flight concurrency slot. Returns an idempotent release function,
   * or `null` when `maxConcurrent` slots are already active.
   */
  tryAcquireConcurrency(): (() => void) | null {
    if (this.maxConcurrentCount <= 0) {
      return () => {};
    }
    if (this.inFlight >= this.maxConcurrentCount) {
      return null;
    }
    this.inFlight += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        this.inFlight = Math.max(0, this.inFlight - 1);
      }
    };
  }

  /** Drop all per-key window, cumulative, and concurrency state (test/util). */
  reset(): void {
    this.windows.clear();
    this.inFlight = 0;
    this.cumulativeUsed = 0;
  }

  /** Evict windows whose 60s span has fully elapsed — bounds memory under key churn. */
  private sweepExpired(t: number): void {
    for (const [key, state] of this.windows) {
      if (t - state.windowStart >= WINDOW_MS) this.windows.delete(key);
    }
  }
}

/** Parse the configured per-session budget from the environment (default 60). */
export function resolveJudgeMaxCallsPerMin(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[JUDGE_MAX_CALLS_ENV]?.trim();
  if (raw === undefined || raw === '') return DEFAULT_MAX_CALLS_PER_MIN;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_CALLS_PER_MIN;
  return Math.floor(parsed);
}

/** Parse the configured max concurrent LLM requests from the environment (default 4). */
export function resolveJudgeMaxConcurrent(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[JUDGE_MAX_CONCURRENT_ENV]?.trim();
  if (raw === undefined || raw === '') return DEFAULT_MAX_CONCURRENT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_CONCURRENT;
  return Math.floor(parsed);
}

/** Parse the process-wide cumulative LLM cost-unit ceiling from the environment (default 5000). */
export function resolveJudgeMaxCumulativeUnits(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[JUDGE_MAX_CUMULATIVE_UNITS_ENV]?.trim();
  if (raw === undefined || raw === '') return DEFAULT_MAX_CUMULATIVE_UNITS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_CUMULATIVE_UNITS;
  return Math.floor(parsed);
}

let singleton: RateLimiter | null = null;

/** Process-wide LLM rate limiter, lazily built from env. */
export function getJudgeRateLimiter(): RateLimiter {
  if (!singleton) {
    singleton = new RateLimiter({
      maxCallsPerMinute: resolveJudgeMaxCallsPerMin(),
      maxConcurrent: resolveJudgeMaxConcurrent(),
      maxCumulativeUnits: resolveJudgeMaxCumulativeUnits(),
    });
  }
  return singleton;
}

/** Rebuild the singleton from the current env (tests / config reload). */
export function resetJudgeRateLimiter(): void {
  singleton = null;
}

/** Derive the rate-limit bucket key from the MCP request context. */
export function sessionKey(extra?: { sessionId?: string }): string {
  return extra?.sessionId ?? 'default';
}
