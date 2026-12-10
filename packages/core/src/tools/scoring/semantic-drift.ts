import type { Page } from '@playwright/test';
import type {
  RouteSemanticSnapshot,
  SemanticElementNode,
} from '../../schemas/route-inventory.schema.js';
import type {
  SemanticDriftItem,
  SemanticDriftSummary,
} from '../../baseline/baseline.schema.js';
import { redactSecretsInText, sanitizeUrlPathname } from '../../security/url-safety.js';

const CAPTURE_SEMANTIC_ELEMENTS_SCRIPT = `((maxNodes) => {
  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    if (el.closest && el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0.05) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };

  const inferRole = (el) => {
    const explicit = (el.getAttribute('role') || '').trim().toLowerCase();
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === 'button') return 'button';
    if (tag === 'a' && el.hasAttribute('href')) return 'link';
    if (tag === 'main') return 'main';
    if (tag === 'nav') return 'navigation';
    if (tag === 'header') return 'banner';
    if (tag === 'form') return 'form';
    if (tag === 'select') return 'combobox';
    if (tag === 'textarea') return 'textbox';
    if (tag === 'input') {
      const t = (el.getAttribute('type') || 'text').toLowerCase();
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'submit' || t === 'button') return 'button';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    return tag;
  };

  const inferLandmark = (el) => {
    const lm = el.closest && el.closest('main, [role="main"], nav, [role="navigation"], header, footer, aside, [role="dialog"], form');
    if (!lm) return 'document';
    const r = (lm.getAttribute('role') || '').toLowerCase();
    if (r) return r;
    return lm.tagName.toLowerCase();
  };

  const inferAccessibleName = (el) => {
    const ariaLabel = (el.getAttribute('aria-label') || '').trim();
    if (ariaLabel) return ariaLabel.slice(0, 80);
    const labelledBy = (el.getAttribute('aria-labelledby') || '').trim();
    if (labelledBy) {
      const target = document.getElementById(labelledBy.split(/\\s+/)[0]);
      if (target && target.textContent) return target.textContent.replace(/\\s+/g, ' ').trim().slice(0, 80);
    }
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      if (lbl && lbl.textContent) return lbl.textContent.replace(/\\s+/g, ' ').trim().slice(0, 80);
    }
    const tag = el.tagName.toLowerCase();
    const role = inferRole(el);
    // WAI-ARIA name-from-author rule: container landmarks (main, nav, form, header/banner)
    // must NOT fall back to innerText when aria-label / aria-labelledby are absent.
    if (
      tag === 'main' ||
      tag === 'nav' ||
      tag === 'form' ||
      tag === 'header' ||
      role === 'main' ||
      role === 'navigation' ||
      role === 'form' ||
      role === 'banner'
    ) {
      return '';
    }
    if (tag === 'input' || tag === 'textarea') {
      return ((el.getAttribute('placeholder') || el.getAttribute('name') || '')).trim().slice(0, 80);
    }
    return ((el.innerText || el.textContent || '')).replace(/\\s+/g, ' ').trim().slice(0, 80);
  };

  const query = 'main, [role="main"], nav, [role="navigation"], form, button, a[href], input:not([type="hidden"]), select, textarea, [role="button"], [role="tab"]';
  const nodes = Array.from(document.querySelectorAll(query));
  const out = [];
  const seen = new Set();

  for (let i = 0; i < nodes.length && out.length < maxNodes; i++) {
    const el = nodes[i];
    if (!isVisible(el)) continue;
    const tag = el.tagName.toLowerCase();
    const role = inferRole(el);
    const landmark = inferLandmark(el);
    const name = inferAccessibleName(el);
    const testId = (el.getAttribute('data-testid') || el.getAttribute('data-cy') || el.getAttribute('data-test') || '').trim();
    const elemId = (el.id || '').trim();

    // Skip unnamed generic links/containers with no selector anchor
    if (!name && !testId && !elemId && role !== 'main' && role !== 'navigation' && role !== 'form') {
      continue;
    }

    let hrefPath = '';
    if (tag === 'a' && el.href) {
      try {
        const u = new URL(el.href, window.location.origin);
        if (u.origin === window.location.origin) hrefPath = u.pathname;
      } catch {}
    }

    const dedupKey = [role, landmark, name.toLowerCase(), testId, elemId, hrefPath].join('|');
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const entry = { role, name, tag, landmark };
    if (testId) entry.testId = testId;
    if (elemId) entry.elemId = elemId;
    if (hrefPath) entry.hrefPath = hrefPath;
    out.push(entry);
  }

  return out;
})`;

export async function capturePageSemanticElements(
  page: Page,
  maxNodes = 60
): Promise<SemanticElementNode[]> {
  try {
    const raw = (await page.evaluate(
      `${CAPTURE_SEMANTIC_ELEMENTS_SCRIPT}(${maxNodes})`
    )) as SemanticElementNode[];
    return raw.map((node) => ({
      role: node.role,
      name: node.name ? redactSecretsInText(node.name) : '',
      tag: node.tag,
      landmark: node.landmark,
      ...(node.testId ? { testId: redactSecretsInText(node.testId) } : {}),
      ...(node.elemId ? { elemId: redactSecretsInText(node.elemId) } : {}),
      ...(node.hrefPath ? { hrefPath: sanitizeUrlPathname(node.hrefPath) } : {}),
    }));
  } catch {
    return [];
  }
}

function normalizeName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, ' ').trim();
}

function primarySelectorOf(node: SemanticElementNode): string | undefined {
  if (node.testId) return `[data-testid="${node.testId}"]`;
  if (node.elemId) return `#${node.elemId}`;
  return undefined;
}

function buildFallbackRoleSelector(node: SemanticElementNode): string {
  const safeName = node.name.replace(/'/g, "\\'");
  if (node.name) {
    return `getByRole('${node.role}', { name: '${safeName}' })`;
  }
  return `getByRole('${node.role}')`;
}

const MAX_DRIFT_SNAPSHOTS = 250;
const MAX_DRIFT_ELEMENTS_PER_ROUTE = 250;
const MAX_TOTAL_DRIFT_ELEMENTS = 10_000;

interface IndexedQueue {
  indices: number[];
  cursor: number;
}

function pushToQueueMap(map: Map<string, IndexedQueue>, key: string, idx: number): void {
  let q = map.get(key);
  if (!q) {
    q = { indices: [], cursor: 0 };
    map.set(key, q);
  }
  q.indices.push(idx);
}

function popNextUnmatched(
  map: Map<string, IndexedQueue>,
  key: string,
  matched: Set<number>
): number {
  const q = map.get(key);
  if (!q) return -1;
  while (q.cursor < q.indices.length) {
    const idx = q.indices[q.cursor++]!;
    if (!matched.has(idx)) {
      return idx;
    }
  }
  return -1;
}

/**
 * Attribute differences between two sets of per-route semantic snapshots in O(N) time
 * using pre-indexed queues (bounded by hard cardinality caps to resist DoS):
 *   - `selector-drift`     : same semantic role + accessible name in landmark, selector changed
 *   - `copy-drift`         : same selector + role in landmark, accessible name changed
 *   - `structural-removal` : landmark or named interactive element removed with no counterpart
 */
export function attributeSemanticDrift(
  priorSnapshots: RouteSemanticSnapshot[] | undefined,
  currentSnapshots: RouteSemanticSnapshot[] | undefined
): SemanticDriftSummary | undefined {
  if (!priorSnapshots || !currentSnapshots || priorSnapshots.length === 0 || currentSnapshots.length === 0) {
    return undefined;
  }

  const boundedCurrent = currentSnapshots.slice(0, MAX_DRIFT_SNAPSHOTS);
  const boundedPrior = priorSnapshots.slice(0, MAX_DRIFT_SNAPSHOTS);

  const currentByPath = new Map<string, SemanticElementNode[]>();
  for (const snap of boundedCurrent) {
    currentByPath.set(snap.path, snap.elements.slice(0, MAX_DRIFT_ELEMENTS_PER_ROUTE));
  }

  let routesCompared = 0;
  let selectorDriftCount = 0;
  let copyDriftCount = 0;
  let structuralRemovalCount = 0;
  let totalElementsProcessed = 0;
  const items: SemanticDriftItem[] = [];

  for (const priorSnap of boundedPrior) {
    if (totalElementsProcessed >= MAX_TOTAL_DRIFT_ELEMENTS) break;
    const currElements = currentByPath.get(priorSnap.path);
    if (!currElements) continue;
    routesCompared += 1;

    // Pre-index current route elements once in O(M) for O(1)-amortized matching
    const exactMap = new Map<string, IndexedQueue>();
    const semanticMap = new Map<string, IndexedQueue>();
    const selectorMap = new Map<string, IndexedQueue>();
    for (let idx = 0; idx < currElements.length; idx++) {
      const c = currElements[idx]!;
      const cSel = primarySelectorOf(c) ?? '';
      const cNormName = normalizeName(c.name);
      pushToQueueMap(exactMap, `${c.role}\0${c.landmark}\0${cNormName}\0${cSel}`, idx);
      if (cNormName) {
        pushToQueueMap(semanticMap, `${c.role}\0${c.landmark}\0${cNormName}`, idx);
      }
      if (cSel) {
        pushToQueueMap(selectorMap, `${c.role}\0${cSel}`, idx);
      }
    }

    const matchedCurrentIndices = new Set<number>();
    const priorElements = priorSnap.elements.slice(0, MAX_DRIFT_ELEMENTS_PER_ROUTE);

    for (const pNode of priorElements) {
      if (totalElementsProcessed >= MAX_TOTAL_DRIFT_ELEMENTS) break;
      totalElementsProcessed += 1;

      const pSel = primarySelectorOf(pNode);
      const pNormName = normalizeName(pNode.name);

      // 1. Exact identity match (both selector and semantic name unchanged)
      const exactIdx = popNextUnmatched(
        exactMap,
        `${pNode.role}\0${pNode.landmark}\0${pNormName}\0${pSel ?? ''}`,
        matchedCurrentIndices
      );
      if (exactIdx >= 0) {
        matchedCurrentIndices.add(exactIdx);
        continue;
      }

      // 2. Selector-drift: same role + landmark + accessible name (non-empty), but testId / id changed!
      if (pNormName) {
        const semanticIdx = popNextUnmatched(
          semanticMap,
          `${pNode.role}\0${pNode.landmark}\0${pNormName}`,
          matchedCurrentIndices
        );
        if (semanticIdx >= 0) {
          matchedCurrentIndices.add(semanticIdx);
          const cNode = currElements[semanticIdx]!;
          const cSel = primarySelectorOf(cNode);
          if (pSel && cSel && pSel !== cSel) {
            selectorDriftCount += 1;
            items.push({
              path: priorSnap.path,
              kind: 'selector-drift',
              role: pNode.role,
              landmark: pNode.landmark,
              priorName: pNode.name,
              currentName: cNode.name,
              priorSelector: pSel,
              currentSelector: cSel,
              suggestedSelectorPatch: {
                fromSelector: pSel,
                toSelector: cSel,
                fallbackRoleSelector: buildFallbackRoleSelector(cNode),
              },
              summary: `Selector drift on ${priorSnap.path}: ${pNode.role} "${pNode.name}" moved from ${pSel} to ${cSel} (behavior intact)`,
            });
          } else if (pSel && !cSel) {
            selectorDriftCount += 1;
            const roleSel = buildFallbackRoleSelector(cNode);
            items.push({
              path: priorSnap.path,
              kind: 'selector-drift',
              role: pNode.role,
              landmark: pNode.landmark,
              priorName: pNode.name,
              currentName: cNode.name,
              priorSelector: pSel,
              suggestedSelectorPatch: {
                fromSelector: pSel,
                toSelector: roleSel,
                fallbackRoleSelector: roleSel,
              },
              summary: `Selector drift on ${priorSnap.path}: ${pSel} attribute dropped on ${pNode.role} "${pNode.name}" — migrate to ${roleSel}`,
            });
          }
          continue;
        }
      }

      // 3. Copy-drift: same selector + role, accessible name changed
      if (pSel) {
        const selectorIdx = popNextUnmatched(
          selectorMap,
          `${pNode.role}\0${pSel}`,
          matchedCurrentIndices
        );
        if (selectorIdx >= 0) {
          matchedCurrentIndices.add(selectorIdx);
          const cNode = currElements[selectorIdx]!;
          if (normalizeName(cNode.name) !== pNormName) {
            copyDriftCount += 1;
            items.push({
              path: priorSnap.path,
              kind: 'copy-drift',
              role: pNode.role,
              landmark: pNode.landmark,
              priorName: pNode.name,
              currentName: cNode.name,
              priorSelector: pSel,
              currentSelector: pSel,
              summary: `Copy drift on ${priorSnap.path}: ${pSel} (${pNode.role}) label changed from "${pNode.name}" to "${cNode.name}"`,
            });
          }
          continue;
        }
      }

      // 4. Structural removal: landmark or interactive element disappeared completely
      if (pNode.role === 'main' || pNode.role === 'navigation' || pNode.role === 'form' || pNormName || pSel) {
        structuralRemovalCount += 1;
        const targetDesc = pNode.name ? `${pNode.role} "${pNode.name}"` : `${pNode.role}${pSel ? ` (${pSel})` : ''}`;
        items.push({
          path: priorSnap.path,
          kind: 'structural-removal',
          role: pNode.role,
          landmark: pNode.landmark,
          priorName: pNode.name,
          ...(pSel ? { priorSelector: pSel } : {}),
          summary: `Structural removal on ${priorSnap.path}: ${targetDesc} in <${pNode.landmark}> is no longer present`,
        });
      }
    }
  }

  if (routesCompared === 0) return undefined;

  return {
    routesCompared,
    selectorDriftCount,
    copyDriftCount,
    structuralRemovalCount,
    items,
  };
}
