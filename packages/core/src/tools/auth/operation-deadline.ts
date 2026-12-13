/**
 * Whole-operation wall-clock deadline for the auth tools (`detect_auth`, `explore_auth`). A scanned
 * page controls how much DOM those tools walk; per-call Playwright timeouts only bound navigation
 * and clicks, so the whole operation also races a deadline that closes the browser on expiry
 * (which rejects every pending Playwright call) and fails closed.
 */

/** Upper bound for any auth-tool operation, whatever navigation timeout the caller passes. */
export const MAX_AUTH_OPERATION_MS = 300_000;

/** Overall budget for one auth-tool call derived from its navigation timeout. */
export function authOperationBudgetMs(timeoutMs: number): number {
  const nav = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;
  return Math.min(nav * 4 + 30_000, MAX_AUTH_OPERATION_MS);
}

export async function withBrowserDeadline<T>(
  browser: { close(): Promise<void> },
  budgetMs: number,
  label: string,
  fn: (deadline: number) => Promise<T>
): Promise<T> {
  const deadline = Date.now() + budgetMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} exceeded its overall ${budgetMs}ms deadline; the browser was closed.`));
      void browser.close().catch(() => {});
    }, budgetMs);
  });
  const work = fn(deadline);
  // After expiry the work promise rejects once the browser closes; nothing awaits it any more.
  work.catch(() => {});
  try {
    return await Promise.race([work, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
