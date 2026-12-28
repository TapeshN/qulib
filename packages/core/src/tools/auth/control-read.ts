import type { Locator } from '@playwright/test';

/** How long one already-counted control may take before we ask whether it still exists. */
export const CONTROL_READ_TIMEOUT_MS = 500;

/**
 * Read from a control on a live page. The page may remove it between `count()` and this read
 * (menus, carousels, hydration); without a check the read waits 30 seconds and then ends the
 * whole scan. Only a control that is really gone is skipped (null). One that is present but slow
 * is read again with the normal timeout, and an error there still ends the scan, so a finding is
 * never dropped silently.
 */
async function readUnlessGone<T>(
  control: Pick<Locator, 'count'>,
  read: (options?: { timeout: number }) => Promise<T>
): Promise<T | null> {
  try {
    return await read({ timeout: CONTROL_READ_TIMEOUT_MS });
  } catch {
    if ((await control.count()) === 0) return null;
    return read();
  }
}

/** Visible text of a control; empty when the control is gone. */
export async function readControlLabel(control: Pick<Locator, 'count' | 'textContent'>): Promise<string> {
  return ((await readUnlessGone(control, (options) => control.textContent(options))) ?? '').trim();
}

export interface ControlTraits {
  role: string | null;
  tag: string;
  tabIndex: string | null;
  aria: string | null;
}

/** Accessibility traits of a control, read in one step, or null when the control is gone. */
export async function readControlTraits(
  control: Pick<Locator, 'count' | 'evaluate'>
): Promise<ControlTraits | null> {
  return readUnlessGone(control, (options) =>
    control.evaluate(
      (node: Element) => ({
        role: node.getAttribute('role'),
        tag: node.tagName.toLowerCase(),
        tabIndex: node.getAttribute('tabindex'),
        aria: node.getAttribute('aria-label'),
      }),
      undefined,
      options
    )
  );
}
