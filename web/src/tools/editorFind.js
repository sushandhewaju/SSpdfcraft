/**
 * Cross-page PDF text search and highlight geometry helper for the Visual PDF Editor.
 *
 * - Extracts per-page text items from pdf.js (`getTextContent()`), including OCR text layers.
 * - Maps matched character spans through `viewport.convertToViewportPoint()` so rotated
 *   pages (/Rotate 90/180/270) and non-zero /CropBox offsets produce accurate normalized
 *   [0..1] highlight rectangles.
 * - Supports matches wrapping across line breaks, and defaults to accent- and
 *   case-insensitive matching with an Exact Match toggle.
 */

const COMBINING_LATIN_MARKS_RE = /[\u0300-\u036f]/g;

/**
 * Normalizes a query string using the same rules applied to indexed page text.
 */
export function normalizeQuery(query, { exact = false } = {}) {
  if (!query) return '';
  const collapsed = String(query).replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (exact) return collapsed;
  return collapsed.normalize('NFD').replace(COMBINING_LATIN_MARKS_RE, '').toLowerCase();
}

/**
 * Builds a normalized search index (string + source char map) from raw page characters.
 * Consecutive whitespace/line breaks are collapsed into a single space so phrases
 * that wrap across lines still match in both default and exact modes.
 */
function buildNormalizedIndex(rawChars, { exact }) {
  let text = '';
  const map = [];
  let prevWasSpace = true; // trim leading whitespace

  for (let i = 0; i < rawChars.length; i++) {
    const entry = rawChars[i];
    const ch = entry.ch;

    if (/\s/.test(ch)) {
      if (!prevWasSpace) {
        text += ' ';
        map.push(null);
        prevWasSpace = true;
      }
      continue;
    }

    prevWasSpace = false;
    const folded = exact
      ? ch
      : ch.normalize('NFD').replace(COMBINING_LATIN_MARKS_RE, '').toLowerCase();

    for (let k = 0; k < folded.length; k++) {
      text += folded[k];
      map.push(entry);
    }
  }

  // Trim trailing space
  if (text.endsWith(' ')) {
    text = text.slice(0, -1);
    map.pop();
  }

  return { text, map };
}

/**
 * Extracts and caches searchable text and viewport geometry for a single pdf.js page.
 */
export async function extractPageTextIndex(pdfPage, pageNum) {
  const viewport = pdfPage.getViewport({ scale: 1 });
  const textContent = await pdfPage.getTextContent();
  const rawItems = textContent.items || [];

  const items = [];
  const rawChars = [];
  let nonWhitespaceCount = 0;
  let prevItem = null;

  for (const item of rawItems) {
    if (typeof item.str !== 'string') continue;
    const str = item.str;
    const tr = item.transform || [1, 0, 0, 1, 0, 0];
    const [a, b, c, d, e, f] = tr;
    const horizLen = Math.hypot(a, b) || 1;
    const vertLen = Math.hypot(c, d) || horizLen;
    const ux = a / horizLen;
    const uy = b / horizLen;
    const vx = c / vertLen;
    const vy = d / vertLen;
    const hPdf = item.height && item.height > 0 ? item.height : vertLen;
    const wPdf = typeof item.width === 'number' && item.width >= 0 ? item.width : 0;

    const itemIdx = items.length;
    const meta = {
      str,
      e,
      f,
      ux,
      uy,
      vx,
      vy,
      wPdf,
      hPdf,
      hasEOL: Boolean(item.hasEOL),
    };
    items.push(meta);

    // Insert a virtual space between items when the previous item ended a line or
    // when there is a noticeable spatial gap (new line / word gap) so wrapped
    // phrases match naturally without gluing words together.
    if (prevItem && str.length > 0) {
      const prevEndsSpace = rawChars.length > 0 && /\s/.test(rawChars[rawChars.length - 1].ch);
      const curStartsSpace = /^\s/.test(str);
      if (!prevEndsSpace && !curStartsSpace) {
        let needsSpace = prevItem.hasEOL;
        if (!needsSpace) {
          const prevEndX = prevItem.e + prevItem.ux * prevItem.wPdf;
          const prevEndY = prevItem.f + prevItem.uy * prevItem.wPdf;
          const dx = e - prevEndX;
          const dy = f - prevEndY;
          // Project delta onto previous item's baseline and perpendicular axes
          const along = dx * prevItem.ux + dy * prevItem.uy;
          const perp = Math.abs(dx * prevItem.vx + dy * prevItem.vy);
          const refH = Math.max(prevItem.hPdf, hPdf, 4);
          if (perp > refH * 0.45 || along > refH * 0.18 || along < -refH * 0.25) {
            needsSpace = true;
          }
        }
        if (needsSpace) {
          rawChars.push({ ch: ' ', itemIdx: -1, charIdx: -1, itemLen: 0 });
        }
      }
    }

    for (let ci = 0; ci < str.length; ci++) {
      const ch = str[ci];
      if (!/\s/.test(ch)) nonWhitespaceCount++;
      rawChars.push({ ch, itemIdx, charIdx: ci, itemLen: str.length });
    }

    if (item.hasEOL && str.length > 0) {
      rawChars.push({ ch: '\n', itemIdx: -1, charIdx: -1, itemLen: 0 });
    }

    if (str.length > 0) {
      prevItem = meta;
    }
  }

  return {
    page: pageNum,
    viewport,
    items,
    hasSearchableText: nonWhitespaceCount > 0,
    foldIndex: buildNormalizedIndex(rawChars, { exact: false }),
    exactIndex: buildNormalizedIndex(rawChars, { exact: true }),
  };
}

/**
 * Projects PDF user-space points through a pdf.js viewport (which already accounts for
 * /Rotate and /CropBox) and returns the axis-aligned bounding box in viewport coordinates.
 */
export function pdfPointsToViewportPxRect(viewport, pdfPoints) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [px, py] of pdfPoints) {
    const [vx, vy] = viewport.convertToViewportPoint(px, py);
    if (vx < minX) minX = vx;
    if (vx > maxX) maxX = vx;
    if (vy < minY) minY = vy;
    if (vy > maxY) maxY = vy;
  }
  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const x0 = Math.max(0, Math.min(vw, minX));
  const y0 = Math.max(0, Math.min(vh, minY));
  const x1 = Math.max(0, Math.min(vw, maxX));
  const y1 = Math.max(0, Math.min(vh, maxY));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/**
 * Converts a PDF /Rect [x1, y1, x2, y2] into scale=1 viewport coordinates { x, y, w, h },
 * handling /Rotate (0/90/180/270) and non-zero /CropBox offsets accurately.
 */
export function pdfRectToViewportPxRect(viewport, pdfRect) {
  const [x1, y1, x2, y2] = pdfRect;
  return pdfPointsToViewportPxRect(viewport, [
    [x1, y1],
    [x2, y1],
    [x2, y2],
    [x1, y2],
  ]);
}

/**
 * Converts a scale=1 viewport rect { x, y, w, h } back into a PDF /Rect [x1, y1, x2, y2],
 * handling /Rotate (0/90/180/270) and non-zero /CropBox offsets accurately.
 */
export function viewportPxRectToPdfRect(viewport, pxRect) {
  const { x, y, w, h } = pxRect;
  const corners = [
    viewport.convertToPdfPoint(x, y),
    viewport.convertToPdfPoint(x + w, y),
    viewport.convertToPdfPoint(x + w, y + h),
    viewport.convertToPdfPoint(x, y + h),
  ];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [px, py] of corners) {
    if (px < minX) minX = px;
    if (px > maxX) maxX = px;
    if (py < minY) minY = py;
    if (py > maxY) maxY = py;
  }
  return [minX, minY, maxX, maxY];
}

/**
 * Computes a normalized [0..1] viewport-space bounding box for a character slice
 * [startChar, endChar] (inclusive) within a single text item.
 */
function itemSliceToNormRect(viewport, item, startChar, endChar) {
  const len = Math.max(1, item.str.length);
  const fracStart = Math.max(0, Math.min(1, startChar / len));
  const fracEnd = Math.max(fracStart, Math.min(1, (endChar + 1) / len));

  const s0 = fracStart * item.wPdf;
  const s1 = fracEnd * item.wPdf;
  const desc = item.hPdf * 0.2;
  const asc = item.hPdf * 0.95;

  const pxRect = pdfPointsToViewportPxRect(viewport, [
    [item.e + item.ux * s0 - item.vx * desc, item.f + item.uy * s0 - item.vy * desc],
    [item.e + item.ux * s1 - item.vx * desc, item.f + item.uy * s1 - item.vy * desc],
    [item.e + item.ux * s1 + item.vx * asc, item.f + item.uy * s1 + item.vy * asc],
    [item.e + item.ux * s0 + item.vx * asc, item.f + item.uy * s0 + item.vy * asc],
  ]);

  const vw = Math.max(1, viewport.width);
  const vh = Math.max(1, viewport.height);
  const x = pxRect.x / vw;
  const y = pxRect.y / vh;
  const w = pxRect.w / vw;
  const h = pxRect.h / vh;

  if (w <= 0.0005 || h <= 0.0005) return null;
  return { x, y, w, h };
}

/**
 * Merges consecutive highlight rectangles that sit on the same visual line
 * (e.g. adjacent spans on one line), while keeping separate rects for wrapped lines.
 */
function mergeLineRects(rects) {
  if (rects.length <= 1) return rects;
  const merged = [rects[0]];
  for (let i = 1; i < rects.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = rects[i];
    const prevMidY = prev.y + prev.h / 2;
    const curMidY = cur.y + cur.h / 2;
    const sameLine = Math.abs(prevMidY - curMidY) < Math.max(prev.h, cur.h) * 0.5;
    const horizGap = cur.x - (prev.x + prev.w);
    if (sameLine && horizGap >= -0.02 && horizGap <= 0.04) {
      const nx = Math.min(prev.x, cur.x);
      const ny = Math.min(prev.y, cur.y);
      const nx2 = Math.max(prev.x + prev.w, cur.x + cur.w);
      const ny2 = Math.max(prev.y + prev.h, cur.y + cur.h);
      merged[merged.length - 1] = { x: nx, y: ny, w: nx2 - nx, h: ny2 - ny };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

/**
 * Finds all matches of `query` on a single indexed page, returning normalized highlight rects.
 */
export function findMatchesInPage(pageData, query, { exact = false } = {}) {
  const normQ = normalizeQuery(query, { exact });
  if (!normQ || !pageData.hasSearchableText) return [];

  const idxObj = exact ? pageData.exactIndex : pageData.foldIndex;
  const hay = idxObj.text;
  const map = idxObj.map;
  if (!hay) return [];

  const matches = [];
  let pos = 0;
  while (pos <= hay.length - normQ.length) {
    const found = hay.indexOf(normQ, pos);
    if (found === -1) break;
    const end = found + normQ.length;

    // Collect contiguous per-item character ranges for this match
    const spansByItem = new Map();
    for (let i = found; i < end; i++) {
      const entry = map[i];
      if (!entry || entry.itemIdx < 0) continue;
      const existing = spansByItem.get(entry.itemIdx);
      if (!existing) {
        spansByItem.set(entry.itemIdx, { start: entry.charIdx, end: entry.charIdx });
      } else {
        if (entry.charIdx < existing.start) existing.start = entry.charIdx;
        if (entry.charIdx > existing.end) existing.end = entry.charIdx;
      }
    }

    const rawRects = [];
    for (const [itemIdx, range] of spansByItem.entries()) {
      const rect = itemSliceToNormRect(
        pageData.viewport,
        pageData.items[itemIdx],
        range.start,
        range.end
      );
      if (rect) rawRects.push(rect);
    }

    if (rawRects.length > 0) {
      matches.push({
        page: pageData.page,
        rects: mergeLineRects(rawRects),
      });
    }

    pos = found + Math.max(1, normQ.length);
  }

  return matches;
}
