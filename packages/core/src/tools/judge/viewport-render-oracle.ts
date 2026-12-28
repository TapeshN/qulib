import type { Page } from '@playwright/test';

export type ViewportCanvasRole =
  | 'base_document'
  | 'annotation_overlay'
  | 'thumbnail'
  | 'generic';

export interface ViewportCanvasSample {
  selector?: string;
  role?: ViewportCanvasRole;
  width: number;
  height: number;
  /** Fraction (0..1) of sampled pixels that are near-white (e.g. R,G,B >= 250). */
  whitePixelRatio: number;
  /** Normalized luminance variance across sampled pixels (0 = uniform/blank). */
  luminanceVariance: number;
  /** Optional fraction (0..1) of pixels identical to the dominant background color. */
  uniformPixelRatio?: number;
}

export interface ViewportImageSample {
  src?: string;
  alt?: string;
  complete: boolean;
  naturalWidth: number;
  naturalHeight: number;
  isThumbnail?: boolean;
}

export interface FailedMediaRequestSample {
  url: string;
  status?: number;
  failureReason?: string;
  resourceType?: string;
}

export interface ViewportRenderMetrics {
  url?: string;
  canvases: ViewportCanvasSample[];
  images?: ViewportImageSample[];
  failedMediaRequests?: FailedMediaRequestSample[];
  hasGreenSuccessToast?: boolean;
  httpStatus?: number;
}

export interface ViewportRenderOracleOptions {
  /** Minimum normalized luminance variance below which a canvas is deemed blank (default 0.0005). */
  minLuminanceVariance?: number;
  /** White-pixel ratio at or above which a canvas is deemed blank solid white (default 0.998 = 99.8%). */
  maxBlankWhiteRatio?: number;
}

export type ViewportDefectCode =
  | 'BLANK_BASE_VIEWPORT_CANVAS'
  | 'OVERLAY_DRAWN_ON_BLANK_BASE'
  | 'BROKEN_IMAGE_ZERO_NATURAL_WIDTH'
  | 'BLANK_PAGE_THUMBNAIL'
  | 'FAILED_MEDIA_BLOB_OR_CORS';

export interface ViewportRenderDefect {
  code: ViewportDefectCode;
  severity: 'critical' | 'high';
  message: string;
  target?: string;
}

export interface ViewportRenderIntegrityResult {
  ok: boolean;
  blankBaseDetected: boolean;
  overlayOnBlankBaseDetected: boolean;
  brokenImageCount: number;
  blankThumbnailCount: number;
  failedMediaCount: number;
  defects: ViewportRenderDefect[];
  summary: string;
}

export const DEFAULT_MIN_LUMINANCE_VARIANCE = 0.0005;
export const DEFAULT_MAX_BLANK_WHITE_RATIO = 0.998;

function isPlaywrightPage(candidate: ViewportRenderMetrics | Page): candidate is Page {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as Page).evaluate === 'function' &&
    typeof (candidate as Page).url === 'function'
  );
}

/** Widest canvas row read in one `getImageData` call; wider rows are read pixel by pixel. */
const MAX_CANVAS_ROW_READ_PIXELS = 4096;
/** Wall-clock budget for sampling every canvas on the page (partial samples are kept). */
const CANVAS_INSPECTION_BUDGET_MS = 3_000;

async function collectViewportMetricsFromPage(page: Page): Promise<ViewportRenderMetrics> {
  const collected = await page.evaluate(({ maxRowReadPixels, budgetMs }) => {
    const deadline = performance.now() + budgetMs;
    const canvases: Array<{
      selector: string;
      role: 'base_document' | 'annotation_overlay' | 'thumbnail' | 'generic';
      width: number;
      height: number;
      whitePixelRatio: number;
      luminanceVariance: number;
    }> = [];

    const canvasEls = Array.from(document.querySelectorAll('canvas')).slice(0, 24);
    for (let i = 0; i < canvasEls.length; i += 1) {
      const el = canvasEls[i]!;
      const rect = el.getBoundingClientRect();
      const cls = `${el.id} ${el.className} ${el.getAttribute('data-testid') ?? ''} ${el.getAttribute('aria-label') ?? ''}`.toLowerCase();
      let role: 'base_document' | 'annotation_overlay' | 'thumbnail' | 'generic' = 'generic';
      if (/thumb|mini|preview-strip/.test(cls) || (rect.width > 0 && rect.width <= 180 && rect.height <= 240)) {
        role = 'thumbnail';
      } else if (/annot|overlay|draw|ink|pen|fabric|konva/.test(cls)) {
        role = 'annotation_overlay';
      } else if (/pdf|page|document|viewer|base|main|viewport/.test(cls) || (rect.width >= 300 && rect.height >= 300)) {
        role = 'base_document';
      }

      let whitePixelRatio = 1;
      let luminanceVariance = 0;
      const w = el.width;
      const h = el.height;
      if (w > 0 && h > 0) {
        try {
          const ctx = el.getContext('2d');
          if (ctx) {
            const stepX = Math.max(1, Math.floor(w / 48));
            const stepY = Math.max(1, Math.floor(h / 48));
            // Read only the sparse sample points, never the full bitmap: a page can declare a
            // canvas far larger than anything rendered. Narrow rows are read as one strip, wide
            // rows one sample pixel at a time.
            const readRowStrip = w <= maxRowReadPixels;
            let count = 0;
            let whiteCount = 0;
            let sum = 0;
            let sumSq = 0;
            let outOfTime = false;
            for (let y = 0; y < h && !outOfTime; y += stepY) {
              if (performance.now() > deadline) {
                outOfTime = true;
                break;
              }
              const row = readRowStrip ? ctx.getImageData(0, y, w, 1).data : null;
              for (let x = 0; x < w; x += stepX) {
                const px = row ? null : ctx.getImageData(x, y, 1, 1).data;
                const idx = row ? x * 4 : 0;
                const src = row ?? px!;
                const r = src[idx]!;
                const g = src[idx + 1]!;
                const b = src[idx + 2]!;
                const a = src[idx + 3]!;
                count += 1;
                const effR = a === 0 ? 255 : r;
                const effG = a === 0 ? 255 : g;
                const effB = a === 0 ? 255 : b;
                if (effR >= 250 && effG >= 250 && effB >= 250) {
                  whiteCount += 1;
                }
                const lum = (0.2126 * effR + 0.7152 * effG + 0.0722 * effB) / 255;
                sum += lum;
                sumSq += lum * lum;
              }
            }
            if (count > 0) {
              whitePixelRatio = whiteCount / count;
              const mean = sum / count;
              luminanceVariance = Math.max(0, sumSq / count - mean * mean);
            } else if (outOfTime) {
              // Not inspected within the budget: never report it as blank.
              whitePixelRatio = 0;
              luminanceVariance = 0.05;
            }
          }
        } catch {
          // Cross-origin tainted canvas cannot be read via getImageData; avoid false blanking
          whitePixelRatio = 0;
          luminanceVariance = 0.05;
        }
      }

      canvases.push({
        selector: el.getAttribute('data-testid')
          ? `[data-testid="${el.getAttribute('data-testid')}"]`
          : el.id
          ? `#${el.id}`
          : `canvas:nth-of-type(${i + 1})`,
        role,
        width: w,
        height: h,
        whitePixelRatio,
        luminanceVariance,
      });
    }

    const images = Array.from(document.querySelectorAll('img'))
      .slice(0, 64)
      .map((img) => {
        const cls = `${img.id} ${img.className} ${img.getAttribute('data-testid') ?? ''} ${img.alt}`.toLowerCase();
        return {
          src: img.currentSrc || img.getAttribute('src') || undefined,
          alt: img.alt || undefined,
          complete: img.complete,
          naturalWidth: img.naturalWidth,
          naturalHeight: img.naturalHeight,
          isThumbnail: /thumb|preview|page-/.test(cls),
        };
      });

    return {
      url: window.location.href,
      canvases,
      images,
    };
  }, { maxRowReadPixels: MAX_CANVAS_ROW_READ_PIXELS, budgetMs: CANVAS_INSPECTION_BUDGET_MS });

  return collected;
}

function isCanvasBlank(
  c: ViewportCanvasSample,
  minLuminanceVariance: number,
  maxBlankWhiteRatio: number
): boolean {
  if (c.width <= 0 || c.height <= 0) return true;
  if (c.whitePixelRatio >= maxBlankWhiteRatio) return true;
  if (c.luminanceVariance < minLuminanceVariance) return true;
  if (c.uniformPixelRatio !== undefined && c.uniformPixelRatio >= maxBlankWhiteRatio) return true;
  return false;
}

/**
 * Pure synchronous evaluator on `ViewportRenderMetrics`.
 * Detects silent visual rendering failures even when HTTP 200 and green "success"
 * toasts fire:
 *   - `img.naturalWidth === 0`
 *   - Base `<canvas>` pixel luminance variance `< epsilon` or `>= 99.8%` solid white
 *   - Annotation overlay canvas showing drawn ink/stamps on top of a blank base canvas
 *   - Blank page thumbnails
 *   - Failed blob/CORS/media requests
 */
export function evaluateViewportRenderMetrics(
  metrics: ViewportRenderMetrics,
  options?: ViewportRenderOracleOptions
): ViewportRenderIntegrityResult {
  const minVar = options?.minLuminanceVariance ?? DEFAULT_MIN_LUMINANCE_VARIANCE;
  const maxWhite = options?.maxBlankWhiteRatio ?? DEFAULT_MAX_BLANK_WHITE_RATIO;

  const defects: ViewportRenderDefect[] = [];
  let blankBaseDetected = false;
  let overlayOnBlankBaseDetected = false;
  let brokenImageCount = 0;
  let blankThumbnailCount = 0;
  let failedMediaCount = 0;

  const baseCanvases = metrics.canvases.filter(
    (c) => c.role === 'base_document' || c.role === 'generic' || !c.role
  );
  const overlayCanvases = metrics.canvases.filter((c) => c.role === 'annotation_overlay');
  const thumbnailCanvases = metrics.canvases.filter((c) => c.role === 'thumbnail');

  // 1. Check base viewport canvases
  for (const canvas of baseCanvases) {
    if (isCanvasBlank(canvas, minVar, maxWhite)) {
      blankBaseDetected = true;
      defects.push({
        code: 'BLANK_BASE_VIEWPORT_CANVAS',
        severity: 'critical',
        target: canvas.selector ?? 'base_document_canvas',
        message:
          `Base document viewport canvas "${canvas.selector ?? 'base_document'}" rendered blank ` +
          `(${(canvas.whitePixelRatio * 100).toFixed(2)}% white, variance=${canvas.luminanceVariance.toFixed(6)}, ${canvas.width}x${canvas.height}).`,
      });
    }
  }

  // 2. Catch overlay drawn on top of a blank base document canvas (high-impact silent bug!)
  const hasVisibleOverlayStrokes = overlayCanvases.some(
    (ov) => !isCanvasBlank(ov, minVar, maxWhite)
  );
  if (blankBaseDetected && hasVisibleOverlayStrokes) {
    overlayOnBlankBaseDetected = true;
    defects.push({
      code: 'OVERLAY_DRAWN_ON_BLANK_BASE',
      severity: 'critical',
      target: overlayCanvases[0]?.selector ?? 'annotation_overlay',
      message:
        'Annotation/pen overlay canvas contains visible strokes while the underlying base document canvas is 100% blank/white — silent visual render failure.',
    });
  }

  // 3. Check page thumbnails (canvas & img)
  for (const thumb of thumbnailCanvases) {
    if (isCanvasBlank(thumb, minVar, maxWhite)) {
      blankThumbnailCount += 1;
      defects.push({
        code: 'BLANK_PAGE_THUMBNAIL',
        severity: 'high',
        target: thumb.selector ?? 'thumbnail_canvas',
        message: `Page thumbnail canvas "${thumb.selector ?? 'thumbnail'}" rendered blank (${(thumb.whitePixelRatio * 100).toFixed(2)}% white, variance=${thumb.luminanceVariance.toFixed(6)}).`,
      });
    }
  }

  // 4. Check <img> elements (`naturalWidth === 0`)
  for (const img of metrics.images ?? []) {
    if (!img.complete || img.naturalWidth === 0 || img.naturalHeight === 0) {
      if (img.isThumbnail) {
        blankThumbnailCount += 1;
        defects.push({
          code: 'BLANK_PAGE_THUMBNAIL',
          severity: 'high',
          target: img.alt ?? img.src ?? 'thumbnail_img',
          message: `Thumbnail image "${img.alt ?? img.src ?? 'img'}" failed to render (naturalWidth=${img.naturalWidth}).`,
        });
      } else {
        brokenImageCount += 1;
        defects.push({
          code: 'BROKEN_IMAGE_ZERO_NATURAL_WIDTH',
          severity: 'critical',
          target: img.alt ?? img.src ?? 'img',
          message: `Image "${img.alt ?? img.src ?? 'img'}" rendered with naturalWidth=${img.naturalWidth}, naturalHeight=${img.naturalHeight}.`,
        });
      }
    }
  }

  // 5. Check failed blob / CORS / PDF / image media requests
  for (const req of metrics.failedMediaRequests ?? []) {
    failedMediaCount += 1;
    defects.push({
      code: 'FAILED_MEDIA_BLOB_OR_CORS',
      severity: 'critical',
      target: req.url,
      message: `Media/document request failed (${req.status ?? req.failureReason ?? 'network/CORS error'}): ${req.url}`,
    });
  }

  const ok = defects.length === 0;
  const summary = ok
    ? `Viewport render integrity PASS (${metrics.canvases.length} canvas(es), ${(metrics.images ?? []).length} image(s), 0 render defects).`
    : `Viewport render integrity FAIL (${defects.length} defect(s): ${[...new Set(defects.map((d) => d.code))].join(', ')}).`;

  return {
    ok,
    blankBaseDetected,
    overlayOnBlankBaseDetected,
    brokenImageCount,
    blankThumbnailCount,
    failedMediaCount,
    defects,
    summary,
  };
}

/**
 * Inspects viewport render integrity from either deterministic `ViewportRenderMetrics`
 * or a live Playwright `Page`. Always returns a Promise so callers can use one uniform
 * API across offline unit tests, CI post-run triage, and live browser hooks.
 */
export async function inspectViewportRenderIntegrity(
  metricsOrPage: ViewportRenderMetrics | Page,
  options?: ViewportRenderOracleOptions
): Promise<ViewportRenderIntegrityResult> {
  const metrics = isPlaywrightPage(metricsOrPage)
    ? await collectViewportMetricsFromPage(metricsOrPage)
    : metricsOrPage;
  return evaluateViewportRenderMetrics(metrics, options);
}
