/**
 * Dependency-free, in-process per-session rate limiter and concurrency semaphore
 * shared across all cloud-capable LLM MCP tools (`qulib_analyze_app`,
 * `qulib_scaffold_tests`, `qulib_validate_spec`, `qulib_score_bug_report`,
 * `qulib_score_decisions`).
 *
 * Charges batched operations (such as 100-requirement `qulib_validate_spec`
 * requests) by projected provider call count (`cost`) BEFORE local or remote
 * execution begins, preventing paid API quota exhaustion and socket starvation.
 */

const WINDOW_MS = 60_000;
const DEFAULT_MAX_CALLS_PER_MIN = 60;
const DEFAULT_MAX_CONCURRENT = 4;
/** Env var that overrides the default per-session judge/cloud call budget. */
export const JUDGE_MAX_CALLS_ENV = 'QULIB_JUDGE_MAX_CALLS_PER_MIN';
/** Env var that overrides the maximum concurrent cloud-backed MCP requests. */
export const JUDGE_MAX_CONCURRENT_ENV = 'QULIB_JUDGE_MAX_CONCURRENT';
/** Above this many tracked keys, sweep expired windows to bound memory. */
const SWEEP_THRESHOLD = 1000;

export interface RateLimitDecision {
  /** Whether this call (or batch of `cost` calls) is permitted. */
  allowed: boolean;
  /** Configured limit (calls per window). 0 means the limiter is disabled. */
  limit: number;
  /** Calls remaining in the current window after this decision. */
  remaining: number;
  /** Milliseconds until the current window resets (0 when allowed or disabled). */
  retryAfterMs: number;
}

interface WindowState {
  windowStart: number;
  count: number;
}

export interface RateLimiterOptions {
  /** Max allowed calls per 60s window. <= 0 disables the limiter (always allow). */
  maxCallsPerMinute: number;
  /** Max concurrent in-flight cloud operations (<= 0 disables concurrency cap). */
  maxConcurrent?: number;
  /** Injectable clock for deterministic tests. Defaults to Date.now. */
  now?: () => number;
}

export class RateLimiter {
  private readonly maxCalls: number;
  private readonly maxConcurrentCount: number;
  private readonly now: () => number;
  private readonly windows = new Map<string, WindowState>();
  private inFlight = 0;

  constructor(options: RateLimiterOptions) {
    this.maxCalls = Number.isFinite(options.maxCallsPerMinute)
      ? Math.floor(options.maxCallsPerMinute)
      : DEFAULT_MAX_CALLS_PER_MIN;
    this.maxConcurrentCount =
      options.maxConcurrent !== undefined && Number.isFinite(options.maxConcurrent)
        ? Math.floor(options.maxConcurrent)
        : DEFAULT_MAX_CONCURRENT;
    this.now = options.now ?? Date.now;
  }

  /** Configured per-window call budget (0 = disabled). */
  get limit(): number {
    return this.maxCalls;
  }

  /** Configured max concurrent cloud requests (0 = disabled). */
  get maxConcurrent(): number {
    return this.maxConcurrentCount;
  }

  /**
   * Record `cost` projected provider calls against `key` and report whether permitted.
   * All-or-nothing: when a batch exceeds remaining quota, zero units are deducted.
   */
  tryConsume(key: string, cost = 1): RateLimitDecision {
    const units = Math.max(1, Math.floor(Number.isFinite(cost) ? cost : 1));

    // <= 0 disables the limiter entirely (escape hatch for trusted deployments).
    if (this.maxCalls <= 0) {
      return { allowed: true, limit: this.maxCalls, remaining: Number.POSITIVE_INFINITY, retryAfterMs: 0 };
    }

    const t = this.now();
    const state = this.windows.get(key);

    if (units > this.maxCalls) {
      const retryAfterMs = state && t - state.windowStart < WINDOW_MS ? Math.max(1, WINDOW_MS - (t - state.windowStart)) : WINDOW_MS;
      const currentUsed = state && t - state.windowStart < WINDOW_MS ? state.count : 0;
      return {
        allowed: false,
        limit: this.maxCalls,
        remaining: Math.max(0, this.maxCalls - currentUsed),
        retryAfterMs,
      };
    }

    if (!state || t - state.windowStart >= WINDOW_MS) {
      // Fresh window (first call for this key, or the prior window has elapsed).
      if (!state && this.windows.size >= SWEEP_THRESHOLD) this.sweepExpired(t);
      this.windows.set(key, { windowStart: t, count: units });
      return { allowed: true, limit: this.maxCalls, remaining: this.maxCalls - units, retryAfterMs: 0 };
    }

    if (state.count + units <= this.maxCalls) {
      state.count += units;
      return { allowed: true, limit: this.maxCalls, remaining: this.maxCalls - state.count, retryAfterMs: 0 };
    }

    // Over budget for this window.
    const retryAfterMs = Math.max(0, WINDOW_MS - (t - state.windowStart));
    return {
      allowed: false,
      limit: this.maxCalls,
      remaining: Math.max(0, this.maxCalls - state.count),
      retryAfterMs,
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

  /** Drop all per-key window and concurrency state (test/util). */
  reset(): void {
    this.windows.clear();
    this.inFlight = 0;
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

/** Parse the configured max concurrent cloud requests from the environment (default 4). */
export function resolveJudgeMaxConcurrent(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[JUDGE_MAX_CONCURRENT_ENV]?.trim();
  if (raw === undefined || raw === '') return DEFAULT_MAX_CONCURRENT;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_MAX_CONCURRENT;
  return Math.floor(parsed);
}

let singleton: RateLimiter | null = null;

/** Process-wide judge/cloud rate limiter, lazily built from env. */
export function getJudgeRateLimiter(): RateLimiter {
  if (!singleton) {
    singleton = new RateLimiter({
      maxCallsPerMinute: resolveJudgeMaxCallsPerMin(),
      maxConcurrent: resolveJudgeMaxConcurrent(),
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
