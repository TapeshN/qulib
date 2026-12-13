import type { RouteInventory } from '../../schemas/route-inventory.schema.js';
import type { PriorityLevel, SpecLayer } from '../../schemas/product-manifest.schema.js';

export const UI_ARCHETYPE_IDS = [
  'file_upload_and_conversion_etl',
  'document_viewport_renderer',
  'canvas_annotation_and_stamping',
  'search_sort_filter_list',
  'webrtc_prejoin_and_post_session_portal',
] as const;

export type UiArchetypeId = (typeof UI_ARCHETYPE_IDS)[number];

export interface CrawledUiSnapshot {
  path: string;
  title?: string;
  bodyText?: string;
  htmlSnippet?: string;
  buttons?: string[];
  inputs?: string[];
  fileAccepts?: string[];
  canvasCount?: number;
  imgCount?: number;
  hasThumbnails?: boolean;
  hasZoomControls?: boolean;
  hasAnnotationTools?: boolean;
  hasStampModal?: boolean;
  hasSearchInput?: boolean;
  hasSortControl?: boolean;
  hasFilterDrawer?: boolean;
  mediaStreamsDetected?: boolean;
  hasDownloadAll?: boolean;
  apiEndpoints?: string[];
  roleHints?: string[];
}

export interface ArchetypeRecommendedScenario {
  id: string;
  layer: SpecLayer;
  domain: string;
  featureFileName: string;
  title: string;
  priority: PriorityLevel;
  slice?: 'smoke' | 'sanity';
  traceabilityTag: string;
  gherkin: string;
  pitfallGuarded: string;
}

export interface DetectedUiArchetype {
  archetype: UiArchetypeId;
  confidence: 'high' | 'medium';
  matchedPaths: string[];
  evidence: string[];
  pitfalls: string[];
  recommendedScenarios: ArchetypeRecommendedScenario[];
}

export interface UiArchetypeDetectionResult {
  detected: DetectedUiArchetype[];
  snapshotsAnalyzed: number;
}

function isRouteInventory(input: RouteInventory | readonly CrawledUiSnapshot[]): input is RouteInventory {
  return (
    typeof input === 'object' &&
    input !== null &&
    !Array.isArray(input) &&
    'routes' in input &&
    Array.isArray((input as RouteInventory).routes)
  );
}

export function routeInventoryToUiSnapshots(routeInventory: RouteInventory): CrawledUiSnapshot[] {
  return routeInventory.routes.map((route) => {
    const html = route.bodySnippet ?? '';
    const sig = route.uiSignals;
    const semanticNames = (route.semanticElements ?? [])
      .map((el) => `${el.role ?? ''} ${el.name ?? ''}`.trim())
      .filter(Boolean);
    const buttons = [...(route.buttonLabels ?? []), ...semanticNames];
    const canvasMatches = html.match(/<canvas\b/gi) ?? [];
    const imgMatches = html.match(/<img\b/gi) ?? [];
    const acceptMatches = [...html.matchAll(/accept\s*=\s*["']([^"']+)["']/gi)].map((m) => m[1]!);

    return {
      path: route.path,
      title: route.pageTitle,
      bodyText: html.replace(/<[^>]+>/g, ' ').slice(0, 8000),
      htmlSnippet: html.slice(0, 8000),
      buttons,
      fileAccepts:
        sig && sig.fileAccepts.length > 0 ? [...sig.fileAccepts] : acceptMatches,
      canvasCount: sig ? Math.max(sig.canvasCount, canvasMatches.length) : canvasMatches.length,
      imgCount: sig ? Math.max(sig.imgCount, imgMatches.length) : imgMatches.length,
      hasThumbnails: Boolean(sig?.hasThumbnails) || /thumbnail/i.test(html),
      hasZoomControls:
        Boolean(sig?.hasZoomControls) || /\bzoom\s*(?:in|out)\b|\b1\s*\/\s*\d+\b/i.test(html),
      hasAnnotationTools:
        Boolean(sig?.hasAnnotationTools) ||
        /\b(?:annotate|annotation|freehand|pen\s+tool|highlighter)\b/i.test(
          `${html} ${buttons.join(' ')}`
        ),
      hasStampModal:
        Boolean(sig?.hasStampModal) || /\b(?:stamp|sticker)\b/i.test(`${html} ${buttons.join(' ')}`),
      hasSearchInput:
        Boolean(sig?.hasSearchInput) ||
        /type\s*=\s*["']search["']|placeholder\s*=\s*["'][^"']*search/i.test(html),
      hasSortControl:
        Boolean(sig?.hasSortControl) ||
        /\bsort\s+by\b|aria-label\s*=\s*["'][^"']*sort/i.test(`${html} ${buttons.join(' ')}`),
      hasFilterDrawer:
        Boolean(sig?.hasFilterDrawer) || /\bfilter/i.test(buttons.join(' ')),
      mediaStreamsDetected:
        Boolean(sig?.mediaStreamsDetected) ||
        /ready\s+to\s+join|pre-?join|<video\b/i.test(`${html} ${buttons.join(' ')}`),
      hasDownloadAll:
        Boolean(sig?.hasDownloadAll) ||
        /download\s+all/i.test(`${html} ${buttons.join(' ')}`),
      apiEndpoints: sig?.apiEndpoints ? [...sig.apiEndpoints] : [],
      roleHints: sig?.roleHints ? [...sig.roleHints] : [],
    };
  });
}

function normalizeSnapshots(
  crawledRoutesOrSnapshots: RouteInventory | readonly CrawledUiSnapshot[]
): CrawledUiSnapshot[] {
  if (!isRouteInventory(crawledRoutesOrSnapshots)) {
    return [...crawledRoutesOrSnapshots];
  }
  return routeInventoryToUiSnapshots(crawledRoutesOrSnapshots);
}

function combinedTextFor(snap: CrawledUiSnapshot): string {
  return [
    snap.path,
    snap.title ?? '',
    snap.bodyText ?? '',
    snap.htmlSnippet ?? '',
    (snap.buttons ?? []).join(' '),
    (snap.inputs ?? []).join(' '),
    (snap.fileAccepts ?? []).join(' '),
    (snap.apiEndpoints ?? []).join(' '),
  ]
    .join(' ')
    .toLowerCase();
}

function buildUploadConversionScenarios(): ArchetypeRecommendedScenario[] {
  return [
    {
      id: 'ac-UPLOAD-001',
      layer: 'fe',
      domain: 'documents',
      featureFileName: 'document-upload-and-viewport.feature',
      title: 'Multi-format uploaded document converts and renders non-blank in the viewport',
      priority: 'p0',
      slice: 'smoke',
      traceabilityTag: '@ac-UPLOAD-001',
      pitfallGuarded:
        'Never stop at "+1 row" or green upload toast — assert the converted derivative renders non-blank pixels in the viewport.',
      gherkin: [
        '  @p0 @smoke @ac-UPLOAD-001',
        '  Scenario Outline: Multi-format uploaded file converts and renders non-blank',
        '    Given an authenticated workspace member opens the documents library',
        '    When the member uploads fixture "<fixture_file>" of type "<mime_type>"',
        '    Then the upload completes without error notifications',
        '    And opening the converted document displays a non-blank base viewport canvas',
        '    And the page thumbnail strip renders visible non-blank previews',
        '',
        '    Examples:',
        '      | fixture_file      | mime_type       |',
        '      | sample-brief.pdf  | application/pdf |',
        '      | scan-page.png     | image/png       |',
        '      | receipt-photo.jpg | image/jpeg      |',
        '      | draft-memo.docx   | application/vnd.openxmlformats-officedocument.wordprocessingml.document |',
      ].join('\n'),
    },
    {
      id: 'ac-UPLOAD-002',
      layer: 'be',
      domain: 'documents',
      featureFileName: 'document-conversion-contract.feature',
      title: 'Server-side document conversion returns valid non-empty derivative bytes and page metadata',
      priority: 'p0',
      slice: 'smoke',
      traceabilityTag: '@ac-UPLOAD-002',
      pitfallGuarded:
        'Asserts converted derivative Content-Type, magic bytes (%PDF-), positive byte length, and pageCount >= 1 at the API layer.',
      gherkin: [
        '  @p0 @smoke @ac-UPLOAD-002',
        '  Scenario Outline: Uploaded source file produces valid converted PDF derivative bytes',
        '    Given an authenticated API client for the document service',
        '    When the client uploads "<fixture_file>" for server-side conversion',
        '    Then the conversion API responds with status 200 and schema-valid metadata',
        '    And downloading the converted derivative returns non-empty valid PDF bytes',
        '    And the reported page count is at least 1',
        '',
        '    Examples:',
        '      | fixture_file      |',
        '      | scan-page.png     |',
        '      | receipt-photo.jpg |',
        '      | draft-memo.docx   |',
      ].join('\n'),
    },
    {
      id: 'ac-UPLOAD-003',
      layer: 'etl',
      domain: 'conversion',
      featureFileName: 'document-conversion-worker.feature',
      title: 'Async conversion worker preserves source raster fidelity and handles corrupt inputs cleanly',
      priority: 'p1',
      traceabilityTag: '@ac-UPLOAD-003',
      pitfallGuarded:
        'Verifies async conversion pipeline worker produces non-blank rasterized pages and dead-letters corrupt payloads without silent blank output.',
      gherkin: [
        '  @p1 @ac-UPLOAD-003',
        '  Scenario: Async conversion worker converts multi-format inputs with non-blank raster output',
        '    Given the document conversion worker queue is active with test inputs:',
        '      | source_format | expected_status | expected_min_bytes |',
        '      | png           | completed       | 1024               |',
        '      | jpg           | completed       | 1024               |',
        '      | docx          | completed       | 1024               |',
        '    When each queued conversion job finishes processing',
        '    Then every completed derivative passes byte-integrity and non-blank page verification',
      ].join('\n'),
    },
  ];
}

function buildViewportRendererScenarios(): ArchetypeRecommendedScenario[] {
  return [
    {
      id: 'ac-VIEWPORT-001',
      layer: 'fe',
      domain: 'documents',
      featureFileName: 'document-viewport-renderer.feature',
      title: 'Document viewer renders non-blank main canvas, thumbnails, page switcher, and zoom controls',
      priority: 'p0',
      slice: 'smoke',
      traceabilityTag: '@ac-VIEWPORT-001',
      pitfallGuarded:
        'Asserts non-blank pixel luminance variance on both thumbnail strip and main viewport canvas across page navigation and zoom.',
      gherkin: [
        '  @p0 @smoke @ac-VIEWPORT-001',
        '  Scenario: Document viewport renders non-blank pixels across pages and zoom levels',
        '    Given an authenticated user opens a multi-page document in the viewer',
        '    Then the main viewport canvas has non-blank pixel variance above render threshold',
        '    And every visible page thumbnail renders non-blank content with positive natural dimensions',
        '    When the user navigates to page 2 and zooms to 150 percent',
        '    Then the page indicator updates and the main viewport remains non-blank',
      ].join('\n'),
    },
  ];
}

function buildAnnotationStampingScenarios(): ArchetypeRecommendedScenario[] {
  return [
    {
      id: 'ac-ANNOT-001',
      layer: 'fe',
      domain: 'documents',
      featureFileName: 'canvas-annotation-and-stamping.feature',
      title: 'Freehand annotations and stamps render over a visible non-blank base document and save a valid versioned derivative',
      priority: 'p0',
      slice: 'smoke',
      traceabilityTag: '@ac-ANNOT-001',
      pitfallGuarded:
        'Catches silent bugs where pen ink/stamps draw onto an annotation overlay on top of a 100% blank white base document canvas.',
      gherkin: [
        '  @p0 @smoke @ac-ANNOT-001',
        '  Scenario: Base document and annotation overlay render together and save as a versioned derivative',
        '    Given an authenticated reviewer opens a document in annotation mode',
        '    Then the base document canvas renders non-blank content before any strokes are drawn',
        '    When the reviewer applies a stamp and draws a freehand highlight stroke',
        '    And saves the annotated copy as a new versioned derivative',
        '    Then both the base document layer and annotation overlay are visible together',
        '    And reloading the saved versioned derivative preserves both base pixels and annotations',
      ].join('\n'),
    },
    {
      id: 'ac-ANNOT-002',
      layer: 'be',
      domain: 'documents',
      featureFileName: 'versioned-derivative-persistence.feature',
      title: 'Saving an annotated document persists a valid incremented derivative artifact',
      priority: 'p1',
      traceabilityTag: '@ac-ANNOT-002',
      pitfallGuarded:
        'Confirms saved versioned derivative (_V1.pdf) is non-empty, distinct from blank template bytes, and downloadable via API.',
      gherkin: [
        '  @p1 @ac-ANNOT-002',
        '  Scenario: Annotated document save endpoint produces a valid versioned derivative',
        '    Given an authenticated API client with an existing document identifier',
        '    When the client commits stamp and ink annotations to produce a new derivative version',
        '    Then the API returns the incremented derivative metadata with valid byte length',
        '    And fetching the saved derivative returns a valid PDF payload',
      ].join('\n'),
    },
  ];
}

function buildSearchSortFilterScenarios(): ArchetypeRecommendedScenario[] {
  return [
    {
      id: 'ac-LIST-001',
      layer: 'fe',
      domain: 'search',
      featureFileName: 'search-sort-filter-list.feature',
      title: 'Search, sort, filter drawer, empty state, and reset restore complete list cleanly',
      priority: 'p1',
      traceabilityTag: '@ac-LIST-001',
      pitfallGuarded:
        'Validates search debounce/query match, zero-result empty state, deterministic sort order, and full list restoration after filter reset.',
      gherkin: [
        '  @p1 @ac-LIST-001',
        '  Scenario: Search query, sort order, filter drawer, and empty state reset cleanly',
        '    Given an authenticated user views the searchable workspace list',
        '    When the user searches for an existing record title',
        '    Then only matching rows are displayed in the list',
        '    When the user searches for a non-existent query token',
        '    Then an explicit empty-state message is shown with zero rows',
        '    When the user clears filters and applies descending sort order',
        '    Then the full list is restored in the requested sort order',
      ].join('\n'),
    },
  ];
}

function buildWebRtcSessionScenarios(): ArchetypeRecommendedScenario[] {
  return [
    {
      id: 'ac-SESSION-001',
      layer: 'fe',
      domain: 'sessions',
      featureFileName: 'webrtc-prejoin-and-summary-portal.feature',
      title: 'Pre-join media lobby transitions into live session and post-session portal displays downloadable artifacts',
      priority: 'p0',
      slice: 'smoke',
      traceabilityTag: '@ac-SESSION-001',
      pitfallGuarded:
        'Exercises headless fake-media pre-join lobby ("Ready to join?") into live session and validates post-session Download All consistency.',
      gherkin: [
        '  @p0 @smoke @ac-SESSION-001',
        '  Scenario: Participant completes pre-join device lobby and verifies post-session summary downloads',
        '    Given a participant opens the pre-join session lobby with simulated media devices',
        '    When the participant confirms device readiness and joins the live session',
        '    Then the live session room loads without media permission deadlocks',
        '    When the session concludes and the participant opens the post-session summary portal',
        '    Then the Download All archive matches the listed artifact count and non-zero byte size',
      ].join('\n'),
    },
    {
      id: 'ac-SESSION-002',
      layer: 'be',
      domain: 'sessions',
      featureFileName: 'post-session-archive-contract.feature',
      title: 'Post-session Download All endpoint returns an archive whose entry count and byte sizes match session artifacts',
      priority: 'p1',
      traceabilityTag: '@ac-SESSION-002',
      pitfallGuarded:
        'Prevents empty or truncated ZIP/bundle responses on post-session Download All endpoints.',
      gherkin: [
        '  @p1 @ac-SESSION-002',
        '  Scenario: Post-session Download All bundle matches recorded artifact manifest',
        '    Given an authenticated API client for a completed session with stored artifacts',
        '    When the client requests the Download All archive bundle',
        '    Then the response succeeds with non-empty archive bytes matching all session artifacts',
      ].join('\n'),
    },
  ];
}

/**
 * Deterministically detects common high-pitfall SaaS UI archetypes from crawled routes
 * or UI snapshots and generates pitfall-aware companion scenarios across `FE/`, `BE/`,
 * and `ETL/`.
 */
export function detectUiArchetypesAndPitfalls(
  crawledRoutesOrSnapshots: RouteInventory | readonly CrawledUiSnapshot[]
): UiArchetypeDetectionResult {
  const snapshots = normalizeSnapshots(crawledRoutesOrSnapshots);
  const detected: DetectedUiArchetype[] = [];

  // 1. file_upload_and_conversion_etl
  {
    const matchedPaths: string[] = [];
    const evidence: string[] = [];
    for (const snap of snapshots) {
      const text = combinedTextFor(snap);
      const accepts = (snap.fileAccepts ?? []).join(',').toLowerCase();
      const hasMultiFormatAccept =
        /\.(?:pdf|png|jpe?g|docx)/i.test(accepts) ||
        /(?:pdf|png|jpg|jpeg|docx).*(?:upload|convert|drop|drag)/i.test(text) ||
        /(?:upload|import).*(?:document|file|exhibit|pdf|png|docx)/i.test(text);
      const hasFileInput =
        (snap.fileAccepts?.length ?? 0) > 0 ||
        /type\s*=\s*["']file["']|input\[type=file\]|upload\s+(?:file|document)/i.test(text);

      if (hasMultiFormatAccept || (hasFileInput && /(?:convert|pdf|png|docx|derivative|ingest)/i.test(text))) {
        matchedPaths.push(snap.path);
        evidence.push(
          `${snap.path}: multi-format file upload/conversion UI detected${accepts ? ` (accept="${accepts}")` : ''}`
        );
      }
    }
    if (matchedPaths.length > 0) {
      detected.push({
        archetype: 'file_upload_and_conversion_etl',
        confidence: evidence.some((e) => e.includes('accept=')) ? 'high' : 'medium',
        matchedPaths: [...new Set(matchedPaths)],
        evidence,
        pitfalls: [
          'Never stop at "+1 row" or a green upload toast — assert converted PDF/derivative byte & page validity (BE/), async conversion worker integrity (ETL/), and non-blank visual viewport rendering (FE/).',
        ],
        recommendedScenarios: buildUploadConversionScenarios(),
      });
    }
  }

  // 2. document_viewport_renderer
  {
    const matchedPaths: string[] = [];
    const evidence: string[] = [];
    for (const snap of snapshots) {
      const text = combinedTextFor(snap);
      const hasCanvasOrPdf =
        (snap.canvasCount ?? 0) > 0 ||
        /pdf\.js|pdfjs|react-pdf|document-viewer|page-viewport|<canvas/i.test(text);
      const hasViewerControls =
        Boolean(snap.hasThumbnails) ||
        Boolean(snap.hasZoomControls) ||
        /\b\d+\s*\/\s*\d+\b|thumbnail|zoom\s*(?:in|out)|fit\s+width/i.test(text);

      if (hasCanvasOrPdf && (hasViewerControls || /(?:viewer|document|page|pdf)/i.test(text))) {
        matchedPaths.push(snap.path);
        evidence.push(
          `${snap.path}: document viewport renderer detected (canvases=${snap.canvasCount ?? 0}, thumbnails=${Boolean(snap.hasThumbnails)}, zoom=${Boolean(snap.hasZoomControls)})`
        );
      }
    }
    if (matchedPaths.length > 0) {
      detected.push({
        archetype: 'document_viewport_renderer',
        confidence: snapshots.some((s) => (s.canvasCount ?? 0) > 0 && (s.hasThumbnails || s.hasZoomControls))
          ? 'high'
          : 'medium',
        matchedPaths: [...new Set(matchedPaths)],
        evidence,
        pitfalls: [
          'Assert non-blank pixel luminance variance on both thumbnail previews and the main viewport canvas (HTTP 200 can still paint a 100% blank white canvas).',
        ],
        recommendedScenarios: buildViewportRendererScenarios(),
      });
    }
  }

  // 3. canvas_annotation_and_stamping
  {
    const matchedPaths: string[] = [];
    const evidence: string[] = [];
    for (const snap of snapshots) {
      const text = combinedTextFor(snap);
      const hasAnnotSignals =
        Boolean(snap.hasAnnotationTools) ||
        Boolean(snap.hasStampModal) ||
        /(?:annotate|annotation|freehand|highlighter|pen\s+tool|stamp|sticker|_v\d+\.pdf|overlay\s+canvas)/i.test(
          text
        );
      if (hasAnnotSignals) {
        matchedPaths.push(snap.path);
        evidence.push(`${snap.path}: canvas annotation/stamping tools detected`);
      }
    }
    if (matchedPaths.length > 0) {
      detected.push({
        archetype: 'canvas_annotation_and_stamping',
        confidence: snapshots.some((s) => s.hasAnnotationTools || s.hasStampModal) ? 'high' : 'medium',
        matchedPaths: [...new Set(matchedPaths)],
        evidence,
        pitfalls: [
          'Assert BOTH the base document canvas AND the annotation overlay render together — catches silent regressions where pen ink draws on top of a 100% blank white base canvas, plus validates saved versioned derivatives (_V1.pdf).',
        ],
        recommendedScenarios: buildAnnotationStampingScenarios(),
      });
    }
  }

  // 4. search_sort_filter_list
  {
    const matchedPaths: string[] = [];
    const evidence: string[] = [];
    for (const snap of snapshots) {
      const text = combinedTextFor(snap);
      const signalCount =
        (snap.hasSearchInput || /\bsearch\b|type="search"/i.test(text) ? 1 : 0) +
        (snap.hasSortControl || /\bsort\b|order\s+by/i.test(text) ? 1 : 0) +
        (snap.hasFilterDrawer || /\bfilter/i.test(text) ? 1 : 0);
      if (signalCount >= 2) {
        matchedPaths.push(snap.path);
        evidence.push(`${snap.path}: search/sort/filter list surface detected (${signalCount}/3 controls)`);
      }
    }
    if (matchedPaths.length > 0) {
      detected.push({
        archetype: 'search_sort_filter_list',
        confidence: 'high',
        matchedPaths: [...new Set(matchedPaths)],
        evidence,
        pitfalls: [
          'Verify query match, zero-results empty state, deterministic sort stability, and debounce/filter reset restoration.',
        ],
        recommendedScenarios: buildSearchSortFilterScenarios(),
      });
    }
  }

  // 5. webrtc_prejoin_and_post_session_portal
  {
    const matchedPaths: string[] = [];
    const evidence: string[] = [];
    for (const snap of snapshots) {
      const text = combinedTextFor(snap);
      const hasLobby =
        Boolean(snap.mediaStreamsDetected) ||
        /ready\s+to\s+join|pre-?join|join\s+(?:session|meeting|room)|microphone|camera\s+preview|webrtc/i.test(
          text
        );
      const hasPostSession =
        Boolean(snap.hasDownloadAll) ||
        /download\s+all|post-?session|session\s+summary|recording\s+portal/i.test(text);
      if (hasLobby || hasPostSession) {
        matchedPaths.push(snap.path);
        evidence.push(
          `${snap.path}: session media/summary portal detected (lobby=${hasLobby}, postSession=${hasPostSession})`
        );
      }
    }
    if (matchedPaths.length > 0) {
      detected.push({
        archetype: 'webrtc_prejoin_and_post_session_portal',
        confidence: snapshots.some((s) => s.mediaStreamsDetected || s.hasDownloadAll)
          ? 'high'
          : 'medium',
        matchedPaths: [...new Set(matchedPaths)],
        evidence,
        pitfalls: [
          'Use headless fake-media Chromium flags (--use-fake-ui-for-media-stream, --use-fake-device-for-media-stream) to traverse pre-join lobbies cleanly, and verify Download All archive byte & file count consistency.',
        ],
        recommendedScenarios: buildWebRtcSessionScenarios(),
      });
    }
  }

  return {
    detected,
    snapshotsAnalyzed: snapshots.length,
  };
}
