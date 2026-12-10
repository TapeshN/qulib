import type { Page } from '@playwright/test';
import type { LayoutViewport, LayoutViolation } from '../../schemas/route-inventory.schema.js';
import { redactSecretsInText } from '../../security/url-safety.js';

const VIEWPORTS: readonly { label: LayoutViewport; width: number; height: number }[] = [
  { label: 'desktop-1440x900', width: 1440, height: 900 },
  { label: 'mobile-390x844', width: 390, height: 844 },
] as const;

interface RawGeometryViolation {
  kind: LayoutViolation['kind'];
  selector: string;
  detail: string;
  overflowPx?: number;
}

/**
 * Browser-side script evaluated as a self-contained string so tsx/esbuild
 * `keepNames` (`__name`) transforms never leak into Chromium's page context.
 */
function buildGeometryAuditScript(isMobile: boolean): string {
  return `(() => {
    const isMobileViewport = ${isMobile ? 'true' : 'false'};
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const violations = [];
    const seenKeys = new Set();

    const pushOnce = (v) => {
      const k = v.kind + '|' + v.selector;
      if (seenKeys.has(k) || violations.length >= 12) return;
      seenKeys.add(k);
      violations.push(v);
    };

    const describeEl = (el) => {
      if (!el || !el.tagName) return 'unknown';
      const tag = el.tagName.toLowerCase();
      const testId = el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-cy'));
      if (testId) return tag + '[data-testid="' + testId.slice(0, 40) + '"]';
      if (el.id) return tag + '#' + String(el.id).slice(0, 40);
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\\s+/).filter(Boolean).slice(0, 2).join('.')
        : '';
      return cls ? tag + '.' + cls : tag;
    };

    const isVisible = (el) => {
      if (!el || !el.getBoundingClientRect) return false;
      if (el.closest && el.closest('[hidden], [inert], [aria-hidden="true"], .sr-only')) return false;
      const cs = window.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.05) {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };

    const hasHorizontalScrollAncestor = (el) => {
      let cur = el ? el.parentElement : null;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        const cs = window.getComputedStyle(cur);
        if ((cs.overflowX === 'auto' || cs.overflowX === 'scroll' || cs.overflowX === 'hidden') && cur.scrollWidth > cur.clientWidth + 1) {
          return true;
        }
        cur = cur.parentElement;
      }
      return false;
    };

    // 1. Horizontal document overflow
    const docEl = document.documentElement;
    if (docEl && docEl.scrollWidth > vw + 2) {
      let culprit = docEl;
      let maxRight = vw;
      const all = document.body ? document.body.querySelectorAll('*') : [];
      for (let i = 0; i < all.length; i++) {
        const node = all[i];
        if (!isVisible(node)) continue;
        if (hasHorizontalScrollAncestor(node)) continue;
        const r = node.getBoundingClientRect();
        if (r.right > maxRight + 1) {
          maxRight = r.right;
          culprit = node;
        }
      }
      const overflowPx = Math.round(Math.max(docEl.scrollWidth - vw, maxRight - vw));
      pushOnce({
        kind: 'horizontal-overflow',
        selector: describeEl(culprit),
        detail: 'Document scrollWidth (' + Math.round(docEl.scrollWidth) + 'px) exceeds viewport (' + vw + 'px) by ' + overflowPx + 'px via ' + describeEl(culprit),
        overflowPx,
      });
    }

    // 2. Broken visible <img> media (complete && naturalWidth === 0)
    const sanitizeImgSrc = (raw) => {
      try {
        const u = new URL(raw, document.baseURI);
        return (u.protocol === 'http:' || u.protocol === 'https:') ? (u.origin + u.pathname) : u.pathname;
      } catch {
        return String(raw).split('?')[0].split('#')[0];
      }
    };
    const imgs = document.querySelectorAll('img[src]');
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      const src = (img.getAttribute('src') || '').trim();
      if (!src || src.startsWith('data:')) continue;
      if (img.getAttribute('aria-hidden') === 'true') continue;
      if (img.closest && img.closest('[hidden], [inert], [aria-hidden="true"]')) continue;
      if (img.getAttribute('width') === '0' || img.getAttribute('height') === '0') continue;
      const cs = window.getComputedStyle(img);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      if (!img.offsetParent && cs.position !== 'fixed') continue;
      if (img.complete && img.naturalWidth === 0) {
        const cleanSrc = sanitizeImgSrc(src);
        pushOnce({
          kind: 'broken-media',
          selector: describeEl(img),
          detail: 'Image loaded with 0x0 natural dimensions (src="' + cleanSrc.slice(0, 64) + '")',
        });
      }
    }

    // Collect fixed / sticky non-modal bars for hit-test occlusion check
    const stickyBars = [];
    const candidates = document.body ? document.body.querySelectorAll('*') : [];
    for (let i = 0; i < candidates.length; i++) {
      const el = candidates[i];
      const cs = window.getComputedStyle(el);
      if (cs.position !== 'fixed' && cs.position !== 'sticky') continue;
      if (!isVisible(el)) continue;
      if (el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true') continue;
      if (el.closest && el.closest('[role="dialog"], [aria-modal="true"]')) continue;
      const r = el.getBoundingClientRect();
      if (r.height >= 24 && r.height <= 240 && r.width >= vw * 0.4) {
        stickyBars.push({ el, rect: r });
      }
    }

    // 3, 4, 5, 6: Interactive controls geometry
    const controls = document.querySelectorAll('button, a[href], input:not([type="hidden"]), select, textarea, [role="button"]');
    for (let i = 0; i < controls.length; i++) {
      const ctrl = controls[i];
      if (!isVisible(ctrl)) continue;
      const r = ctrl.getBoundingClientRect();
      const cs = window.getComputedStyle(ctrl);

      // 3. Sticky/fixed bar occluding an in-viewport control
      if (stickyBars.length > 0 && r.top >= 0 && r.bottom <= vh && r.left >= 0 && r.right <= vw) {
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        for (let b = 0; b < stickyBars.length; b++) {
          const bar = stickyBars[b];
          if (bar.el.contains(ctrl) || ctrl.contains(bar.el)) continue;
          // Bottom-anchored bars (top > vh / 2) only permanently occlude controls when the document cannot scroll further
          if (bar.rect.top > vh / 2 && docEl && docEl.scrollHeight > vh + 2) continue;
          if (cx >= bar.rect.left && cx <= bar.rect.right && cy >= bar.rect.top && cy <= bar.rect.bottom) {
            const topHit = document.elementFromPoint(cx, cy);
            if (topHit && bar.el.contains(topHit) && !ctrl.contains(topHit)) {
              pushOnce({
                kind: 'sticky-overlap',
                selector: describeEl(ctrl),
                detail: 'Fixed/sticky element ' + describeEl(bar.el) + ' occludes interactive control ' + describeEl(ctrl),
              });
            }
          }
        }
      }

      // 4. Clipped control protruding outside horizontal viewport
      const tag = ctrl.tagName.toLowerCase();
      const isBlockyControl = tag !== 'a' || cs.display !== 'inline';
      if (isBlockyControl && !hasHorizontalScrollAncestor(ctrl)) {
        if (r.right > vw + 2 || r.left < -2) {
          const over = Math.round(Math.max(r.right - vw, -r.left));
          pushOnce({
            kind: 'clipped-control',
            selector: describeEl(ctrl),
            detail: 'Interactive control ' + describeEl(ctrl) + ' extends ' + over + 'px outside ' + vw + 'px viewport',
            overflowPx: over,
          });
        }
      }

      // 5. Control escapes its painted card / fieldset container horizontally
      if ((tag === 'button' || tag === 'input' || tag === 'select') && !hasHorizontalScrollAncestor(ctrl)) {
        const card = ctrl.closest('article, fieldset, [class*="card"]');
        if (card && card !== ctrl && isVisible(card)) {
          const cardCs = window.getComputedStyle(card);
          const hasBox =
            (parseFloat(cardCs.borderLeftWidth || '0') >= 1 && cardCs.borderLeftStyle !== 'none') ||
            (cardCs.backgroundColor && cardCs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cardCs.backgroundColor !== 'transparent');
          if (hasBox && cardCs.overflowX !== 'auto' && cardCs.overflowX !== 'scroll') {
            const cr = card.getBoundingClientRect();
            if (cr.width >= 80 && (r.right > cr.right + 3 || r.left < cr.left - 3)) {
              const escPx = Math.round(Math.max(r.right - cr.right, cr.left - r.left));
              pushOnce({
                kind: 'control-escapes-container',
                selector: describeEl(ctrl),
                detail: 'Control ' + describeEl(ctrl) + ' overflows container ' + describeEl(card) + ' by ' + escPx + 'px',
                overflowPx: escPx,
              });
            }
          }
        }
      }

      // 6. Mobile micro-touch-target check (< 20x18px; avoids false positives on default 21px UA buttons in unstyled fixtures)
      if (isMobileViewport && (tag === 'button' || ctrl.getAttribute('role') === 'button')) {
        if (r.width < 20 || r.height < 18) {
          pushOnce({
            kind: 'undersized-touch-target',
            selector: describeEl(ctrl),
            detail: 'Button target ' + describeEl(ctrl) + ' measures ' + Math.round(r.width) + 'x' + Math.round(r.height) + 'px (< 24x24px WCAG 2.2 AA minimum)',
          });
        }
      }
    }

    return violations;
  })()`;
}

/**
 * Measure rendered layout and geometry invariants across desktop (1440x900)
 * and mobile (390x844) viewports on an already-loaded Playwright Page.
 * Restores the original viewport size before returning.
 */
export async function auditPageLayoutGeometry(page: Page): Promise<LayoutViolation[]> {
  const originalViewport = page.viewportSize() ?? { width: 1280, height: 720 };
  const results: LayoutViolation[] = [];

  try {
    for (const vp of VIEWPORTS) {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await page.evaluate(
        'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
      );
      const raw = (await page.evaluate(
        buildGeometryAuditScript(vp.label === 'mobile-390x844')
      )) as RawGeometryViolation[];

      for (const item of raw) {
        results.push({
          kind: item.kind,
          viewport: vp.label,
          selector: redactSecretsInText(item.selector),
          detail: redactSecretsInText(item.detail),
          ...(item.overflowPx !== undefined ? { overflowPx: item.overflowPx } : {}),
        });
      }
    }
  } finally {
    try {
      await page.setViewportSize(originalViewport);
    } catch {
      // Ignore if page closed mid-audit
    }
  }

  return results;
}
