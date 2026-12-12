import { z } from 'zod';

export const A11yViolationSchema = z.object({
  id: z.string(),
  impact: z.string(),
  helpUrl: z.string(),
  nodeCount: z.number().int(),
});

export const BrokenLinkSchema = z.object({
  url: z.string(),
  status: z.number().nullable(),
  reason: z.string().optional(),
});

export const LayoutViolationKindSchema = z.enum([
  'horizontal-overflow',
  'broken-media',
  'sticky-overlap',
  'clipped-control',
  'control-escapes-container',
  'undersized-touch-target',
]);

export const LayoutViewportSchema = z.enum(['desktop-1440x900', 'mobile-390x844']);

export const LayoutViolationSchema = z.object({
  kind: LayoutViolationKindSchema,
  viewport: LayoutViewportSchema,
  selector: z.string(),
  detail: z.string(),
  overflowPx: z.number().optional(),
});

export const NoOpControlSchema = z.object({
  selector: z.string(),
  label: z.string(),
  triggerKind: z.enum(['tab', 'disclosure', 'dialog', 'details']),
});

export const SemanticElementNodeSchema = z.object({
  role: z.string(),
  name: z.string(),
  tag: z.string(),
  landmark: z.string(),
  testId: z.string().optional(),
  elemId: z.string().optional(),
  hrefPath: z.string().optional(),
});

export const RouteSemanticSnapshotSchema = z.object({
  path: z.string(),
  elements: z.array(SemanticElementNodeSchema),
});

export const RouteUiSignalsSchema = z.object({
  fileAccepts: z.array(z.string()).default([]),
  canvasCount: z.number().int().min(0).default(0),
  imgCount: z.number().int().min(0).default(0),
  hasThumbnails: z.boolean().default(false),
  hasZoomControls: z.boolean().default(false),
  hasAnnotationTools: z.boolean().default(false),
  hasStampModal: z.boolean().default(false),
  hasSearchInput: z.boolean().default(false),
  hasSortControl: z.boolean().default(false),
  hasFilterDrawer: z.boolean().default(false),
  mediaStreamsDetected: z.boolean().default(false),
  hasDownloadAll: z.boolean().default(false),
  apiEndpoints: z.array(z.string()).default([]),
  roleHints: z.array(z.string()).default([]),
});

export const RouteSchema = z.object({
  path: z.string(),
  pageTitle: z.string(),
  links: z.array(z.string()),
  formCount: z.number().int(),
  buttonLabels: z.array(z.string()),
  consoleErrors: z.array(z.string()),
  brokenLinks: z.array(BrokenLinkSchema),
  a11yViolations: z.array(A11yViolationSchema),
  statusCode: z.number().int().optional(),
  /** Optional: response headers from the page fetch (populated by explorers that capture them). */
  headers: z.record(z.string(), z.string()).optional(),
  /** Optional: first ~8000 chars of the raw HTML body (populated by explorers that capture it). */
  bodySnippet: z.string().max(8000).optional(),
  /** Optional: dual-viewport (1440x900 + 390x844) rendered layout & geometry violations. */
  layoutViolations: z.array(LayoutViolationSchema).optional(),
  /** Optional: number of safe in-page UI state transitions (tabs/disclosures/dialogs) exercised. */
  interactionsExercised: z.number().int().min(0).optional(),
  /** Optional: visible interactive controls that produced zero DOM, ARIA, or network change when clicked. */
  noOpControls: z.array(NoOpControlSchema).optional(),
  /** Optional: bounded accessibility-tree semantic element fingerprints for drift attribution. */
  semanticElements: z.array(SemanticElementNodeSchema).optional(),
  /** Optional: structured UI-archetype, same-origin XHR/fetch API, and role signals captured from the live DOM. */
  uiSignals: RouteUiSignalsSchema.optional(),
});

export const RouteInventorySchema = z.object({
  scannedAt: z.string().datetime(),
  baseUrl: z.string().url(),
  routes: z.array(RouteSchema),
  pagesSkipped: z.number().int(),
  budgetExceeded: z.boolean(),
});

export type LayoutViolationKind = z.infer<typeof LayoutViolationKindSchema>;
export type LayoutViewport = z.infer<typeof LayoutViewportSchema>;
export type LayoutViolation = z.infer<typeof LayoutViolationSchema>;
export type NoOpControl = z.infer<typeof NoOpControlSchema>;
export type SemanticElementNode = z.infer<typeof SemanticElementNodeSchema>;
export type RouteSemanticSnapshot = z.infer<typeof RouteSemanticSnapshotSchema>;
export type RouteUiSignals = z.infer<typeof RouteUiSignalsSchema>;
export type RouteInventory = z.infer<typeof RouteInventorySchema>;
export type Route = z.infer<typeof RouteSchema>;
