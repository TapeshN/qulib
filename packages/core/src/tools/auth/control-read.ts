import type { Locator } from '@playwright/test';

/** How long one already-counted control may take to answer before it is skipped. */
export const CONTROL_READ_TIMEOUT_MS = 500;

/**
 * Read a control's text on a live page. The page may remove the control between `count()` and
 * this read (menus, carousels, hydration). Without its own limit the read waits 30 seconds and
 * then ends the whole scan. A control that is gone reads as an empty label, so callers skip it.
 */
export async function readControlLabel(control: Pick<Locator, 'textContent'>): Promise<string> {
  const text = await control.textContent({ timeout: CONTROL_READ_TIMEOUT_MS }).catch(() => null);
  return (text ?? '').trim();
}

export interface ControlTraits {
  role: string | null;
  tag: string;
  tabIndex: string | null;
  aria: string | null;
}

/** Accessibility traits of a control, read in one step, or null when the control is gone. */
export async function readControlTraits(control: Pick<Locator, 'evaluate'>): Promise<ControlTraits | null> {
  return control
    .evaluate(
      (node: Element) => ({
        role: node.getAttribute('role'),
        tag: node.tagName.toLowerCase(),
        tabIndex: node.getAttribute('tabindex'),
        aria: node.getAttribute('aria-label'),
      }),
      undefined,
      { timeout: CONTROL_READ_TIMEOUT_MS }
    )
    .catch(() => null);
}
