import type { Route } from '@playwright/test';

/**
 * Refuse a request after an attempt to answer it failed. The page can cancel a request, or close,
 * while Qulib is answering it; Playwright then reports the route as already handled, and an
 * uncaught error here would end the whole program. A settled route cannot reach the network
 * any more, so there is nothing left to refuse. Every other error is still thrown.
 */
export async function abortUnlessSettled(
  route: Pick<Route, 'abort'>,
  errorCode: 'accessdenied' | 'failed'
): Promise<void> {
  try {
    await route.abort(errorCode);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/Route is already handled|(?:page|context|browser|Target).* closed/i.test(message)) return;
    throw err;
  }
}
