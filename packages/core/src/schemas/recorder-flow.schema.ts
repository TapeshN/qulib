/**
 * Chrome DevTools Recorder export shape — the JSON produced by Chrome's
 * built-in "Recorder" panel (Export as JSON) or Puppeteer's `PuppeteerReplay`
 * format. A flow is `{ title, steps: [...] }`; each step has a `type`
 * (navigate, click, change, keyDown, keyUp, doubleClick, hover, scroll,
 * waitForElement, waitForExpression, setViewport, …) plus type-specific
 * fields (`url`, `value`, `key`, `selectors`, `assertedEvents`, …).
 *
 * These schemas validate STRUCTURE only, deliberately loosely:
 *   - every step must be an object with a string `type` — nothing else is
 *     required, so a step from a Recorder version we have not seen yet still
 *     parses (the converter in `tools/journeys/recorder-import.ts` decides
 *     step-by-step whether it knows how to map a given `type`, and skips
 *     with a warning rather than throwing when it does not).
 *   - explicit bounded optional metadata fields (`offsetX`/`offsetY`,
 *     `duration`, `frame`, viewport metadata) accept real Chrome Recorder and
 *     Puppeteer Replay exports while stripping unknown unbounded payload keys.
 *
 * `selectors` is Recorder's fallback-chain shape: an array of "selector
 * groups", where each group is itself an array of equivalent selector
 * strings prefixed by engine (`aria/`, `text/`, `xpath/` — note the second
 * slash of an XPath expression makes this `xpath//…`, `pierce/`, or a bare
 * CSS selector with no prefix). The converter flattens + ranks these to
 * pick the most resilient one — see `pickResilientSelector`.
 */
import { z } from 'zod';

export const MAX_RECORDER_STEPS_PER_FLOW = 250;
export const MAX_RECORDER_SELECTOR_GROUPS = 20;
export const MAX_RECORDER_SELECTORS_PER_GROUP = 12;
export const MAX_RECORDER_STRING_CHARS = 4096;

export const RecorderAssertedEventSchema = z.object({
  type: z.string().max(120),
  url: z.string().max(MAX_RECORDER_STRING_CHARS).optional(),
  title: z.string().max(500).optional(),
});

export const RecorderStepSchema = z.object({
  type: z.string().min(1).max(120),
  /** Frame/target the step runs against (usually "main"). Not a selector. */
  target: z.string().max(500).optional(),
  /** Fallback-chain selector groups — see module doc. */
  selectors: z
    .array(z.array(z.string().max(1000)).max(MAX_RECORDER_SELECTORS_PER_GROUP))
    .max(MAX_RECORDER_SELECTOR_GROUPS)
    .optional(),
  /** navigate: the destination URL. */
  url: z.string().max(MAX_RECORDER_STRING_CHARS).optional(),
  /** change: the value typed into the field. */
  value: z.string().max(MAX_RECORDER_STRING_CHARS).optional(),
  /** keyDown/keyUp: the key name (e.g. "Enter", "Tab"). */
  key: z.string().max(120).optional(),
  /** waitForElement: false = wait for the element to become hidden/absent. */
  visible: z.boolean().optional(),
  /**
   * waitForElement: an element-COUNT assertion instead of a single-element
   * visibility check — e.g. "wait until >= 3 matching elements exist".
   * When present, the converter emits an `assert-count` TestStep instead
   * of `assert-visible`/`assert-hidden` (see recorder-import.ts).
   */
  count: z.number().int().min(0).max(10000).optional(),
  /**
   * waitForElement: the comparison Recorder recorded for `count` (">=",
   * "==", "<=", …). Only ">=" has a faithful Cypress adapter rendering
   * today (`should('have.length.gte', …)`) — any other operator is
   * converted with a warning rather than silently mis-rendered.
   */
  operator: z.string().max(16).optional(),
  /** waitForExpression: the JS expression Recorder waited on. */
  expression: z.string().max(MAX_RECORDER_STRING_CHARS).optional(),
  /** Expected side effects Recorder observed after this step (e.g. a navigation). */
  assertedEvents: z.array(RecorderAssertedEventSchema).max(25).optional(),
  /** Common optional Chrome DevTools Recorder step metadata (bounded, non-passthrough). */
  offsetX: z.number().optional(),
  offsetY: z.number().optional(),
  duration: z.number().optional(),
  timeout: z.number().optional(),
  button: z.string().max(32).optional(),
  frame: z.array(z.number().int().min(0).max(100)).max(16).optional(),
  width: z.number().int().min(1).max(16384).optional(),
  height: z.number().int().min(1).max(16384).optional(),
  deviceScaleFactor: z.number().min(0).max(16).optional(),
  isMobile: z.boolean().optional(),
  hasTouch: z.boolean().optional(),
  isLandscape: z.boolean().optional(),
});

export const RecorderFlowSchema = z.object({
  title: z.string().max(500),
  steps: z.array(RecorderStepSchema).max(MAX_RECORDER_STEPS_PER_FLOW),
  /**
   * Optional journey metadata tags (e.g. "smoke", "regression").
   * Consumed by the Cypress suite generator for describe-title annotations
   * (`@smoke`, `@regression`). Additive — older Recorder exports omit this.
   */
  tags: z.array(z.string().max(120)).max(30).optional(),
  timeout: z.number().optional(),
});

export type RecorderAssertedEvent = z.infer<typeof RecorderAssertedEventSchema>;
export type RecorderStep = z.infer<typeof RecorderStepSchema>;
export type RecorderFlow = z.infer<typeof RecorderFlowSchema>;
