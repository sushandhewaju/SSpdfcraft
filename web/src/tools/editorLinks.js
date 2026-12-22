import {
  PDFArray,
  PDFDict,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
} from 'pdf-lib';
import {
  pdfRectToViewportPxRect,
  viewportPxRectToPdfRect,
} from './editorFind.js';

const ALLOWED_URL_SCHEMES = new Set(['http', 'https', 'mailto']);

/**
 * Validates a web link URL. Only http:, https:, and mailto: are permitted.
 * Explicitly rejects javascript:, file:, data:, and any other scheme with a clear message.
 */
export function validateLinkUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    return {
      ok: false,
      error: 'Enter a link URL starting with http://, https://, or mailto:.',
    };
  }

  // Strip ASCII control chars / whitespace that browsers ignore before scheme parsing
  const schemeProbe = trimmed.replace(/[\u0000-\u0020]+/g, '');
  const schemeMatch = schemeProbe.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (!schemeMatch) {
    return {
      ok: false,
      error: 'Invalid URL: must start with http://, https://, or mailto:.',
    };
  }

  const scheme = schemeMatch[1].toLowerCase();
  if (!ALLOWED_URL_SCHEMES.has(scheme)) {
    return {
      ok: false,
      error: `Unsafe or unsupported URL scheme "${scheme}:". Only http:, https:, and mailto: links are allowed.`,
    };
  }

  try {
    const parsed = new URL(trimmed);
    const parsedScheme = parsed.protocol.replace(/:$/, '').toLowerCase();
    if (!ALLOWED_URL_SCHEMES.has(parsedScheme)) {
      return {
        ok: false,
        error: `Unsafe or unsupported URL scheme "${parsedScheme}:". Only http:, https:, and mailto: links are allowed.`,
      };
    }
    if ((parsedScheme === 'http' || parsedScheme === 'https') && !parsed.hostname) {
      return {
        ok: false,
        error: 'Enter a valid web URL with a host (e.g. https://example.com).',
      };
    }
    if (parsedScheme === 'mailto') {
      const addr = trimmed.slice('mailto:'.length).split('?')[0].trim();
      if (!addr || !addr.includes('@')) {
        return {
          ok: false,
          error: 'Enter a valid email address (e.g. mailto:user@example.com).',
        };
      }
    }
  } catch {
    return {
      ok: false,
      error: 'Enter a valid http://, https://, or mailto: URL.',
    };
  }

  return { ok: true, url: trimmed };
}

/**
 * Axis-aligned bounding-box intersection check in scale=1 viewport coordinates.
 */
export function rectsIntersect(a, b) {
  return (
    a.x < b.x + b.w &&
    a.x + a.w > b.x &&
    a.y < b.y + b.h &&
    a.y + a.h > b.y
  );
}

function decodePdfText(obj) {
  if (!obj) return '';
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    return obj.decodeText();
  }
  return '';
}

function readPdfRect(rectObj) {
  if (!(rectObj instanceof PDFArray) || rectObj.size() < 4) return null;
  const nums = [];
  for (let i = 0; i < 4; i++) {
    const n = rectObj.lookup(i);
    if (!(n instanceof PDFNumber)) return null;
    nums.push(n.asNumber());
  }
  return nums;
}

function buildPageRefMap(doc) {
  const map = new Map();
  const pages = doc.getPages();
  for (let i = 0; i < pages.length; i++) {
    if (pages[i]?.ref) {
      map.set(pages[i].ref.toString(), i + 1);
    }
  }
  return map;
}

/**
 * Reads an annotation's internal page target (1-based page number) if it is a
 * /Link with /Dest [...] or /A << /S /GoTo /D [...] >> pointing at a page in pageRefMap.
 */
function resolveInternalPageTarget(annotDict, context, pageRefMap) {
  const extractFromDestArray = (destObj) => {
    const arr = context.lookupMaybe(destObj, PDFArray);
    if (!arr || arr.size() < 1) return null;
    const first = arr.get(0);
    if (first instanceof PDFRef) {
      return pageRefMap.get(first.toString()) || null;
    }
    return null;
  };

  const directDest = annotDict.get(PDFName.of('Dest'));
  if (directDest) {
    const target = extractFromDestArray(directDest);
    if (target) return target;
  }

  const action = context.lookupMaybe(annotDict.get(PDFName.of('A')), PDFDict);
  if (action) {
    const s = action.get(PDFName.of('S'));
    if (s instanceof PDFName && s.decodeText() === 'GoTo') {
      const target = extractFromDestArray(action.get(PDFName.of('D')));
      if (target) return target;
    }
  }

  return null;
}

/**
 * Extracts editable Web (/URI) and Internal Page (/Dest, /GoTo) /Link annotations
 * from pdfLibDoc using pdfJsDoc viewports so /Rect maps accurately on rotated and
 * CropBox pages. Non-link annotations and unsupported link actions are ignored
 * so they remain untouched on save.
 */
export async function extractExistingLinks(pdfLibDoc, pdfJsDoc) {
  const pageRefMap = buildPageRefMap(pdfLibDoc);
  const pages = pdfLibDoc.getPages();
  const links = [];
  const initialLinkIndicesByPage = new Map(); // pageNum -> Set<origAnnotIndex>

  for (let p = 1; p <= pages.length; p++) {
    const pdfLibPage = pages[p - 1];
    const annots = pdfLibPage.node.Annots();
    if (!annots || annots.size() === 0) continue;

    const pdfPage = await pdfJsDoc.getPage(p);
    const viewport = pdfPage.getViewport({ scale: 1 });
    pdfPage.cleanup();

    const pageSet = new Set();

    for (let i = 0; i < annots.size(); i++) {
      const annotDict = pdfLibDoc.context.lookupMaybe(annots.get(i), PDFDict);
      if (!annotDict) continue;
      const subtype = annotDict.get(PDFName.of('Subtype'));
      if (!(subtype instanceof PDFName) || subtype.decodeText() !== 'Link') continue;

      const rect = readPdfRect(pdfLibDoc.context.lookupMaybe(annotDict.get(PDFName.of('Rect')), PDFArray));
      if (!rect) continue;

      let linkKind = null;
      let url = '';
      let targetPage = 1;

      const action = pdfLibDoc.context.lookupMaybe(annotDict.get(PDFName.of('A')), PDFDict);
      if (action) {
        const s = action.get(PDFName.of('S'));
        if (s instanceof PDFName && s.decodeText() === 'URI') {
          const uriObj = pdfLibDoc.context.lookup(action.get(PDFName.of('URI')));
          url = decodePdfText(uriObj);
          linkKind = 'web';
        }
      }

      if (!linkKind) {
        const pageTarget = resolveInternalPageTarget(annotDict, pdfLibDoc.context, pageRefMap);
        if (pageTarget) {
          linkKind = 'page';
          targetPage = pageTarget;
        }
      }

      if (!linkKind) continue;

      const pxRect = pdfRectToViewportPxRect(viewport, rect);
      if (pxRect.w < 1 || pxRect.h < 1) continue;

      let showBorder = false;
      const borderArr = pdfLibDoc.context.lookupMaybe(annotDict.get(PDFName.of('Border')), PDFArray);
      if (borderArr && borderArr.size() >= 3) {
        const bw = borderArr.lookup(2);
        if (bw instanceof PDFNumber && bw.asNumber() > 0) {
          showBorder = true;
        }
      }

      pageSet.add(i);
      links.push({
        page: p,
        origAnnotIndex: i,
        linkKind,
        url,
        targetPage,
        showBorder,
        x: pxRect.x,
        y: pxRect.y,
        w: pxRect.w,
        h: pxRect.h,
        dirty: false,
      });
    }

    if (pageSet.size > 0) {
      initialLinkIndicesByPage.set(p, pageSet);
    }
  }

  return { links, initialLinkIndicesByPage };
}

function createLinkAnnotDict(doc, { pdfRect, linkKind, url, targetPage, showBorder }) {
  const ctx = doc.context;
  const pages = doc.getPages();
  const dictObj = {
    Type: PDFName.of('Annot'),
    Subtype: PDFName.of('Link'),
    Rect: ctx.obj(pdfRect),
    Border: ctx.obj(showBorder ? [0, 0, 1] : [0, 0, 0]),
  };
  if (showBorder) {
    dictObj.C = ctx.obj([0.15, 0.39, 0.92]);
  }

  if (linkKind === 'web') {
    dictObj.A = ctx.obj({
      Type: PDFName.of('Action'),
      S: PDFName.of('URI'),
      URI: PDFString.of(url),
    });
  } else {
    const idx = Math.max(0, Math.min(pages.length - 1, (parseInt(targetPage, 10) || 1) - 1));
    dictObj.Dest = ctx.obj([pages[idx].ref, PDFName.of('Fit')]);
  }

  return ctx.obj(dictObj);
}

/**
 * Validates all active new/edited links before saving so invalid URLs are never
 * silently dropped.
 */
export function validateLinkObjects(linkObjects, numPages) {
  for (const obj of linkObjects) {
    // Only validate new links or links that were edited; untouched original links survive as-is
    if (obj.origAnnotIndex != null && !obj.dirty) continue;
    if (obj.linkKind === 'web') {
      const check = validateLinkUrl(obj.url);
      if (!check.ok) {
        return { ok: false, error: `Page ${obj.page} link: ${check.error}`, obj };
      }
    } else if (obj.linkKind === 'page') {
      const tp = parseInt(obj.targetPage, 10);
      if (isNaN(tp) || tp < 1 || tp > numPages) {
        return {
          ok: false,
          error: `Page ${obj.page} link: target page must be between 1 and ${numPages}.`,
          obj,
        };
      }
    }
  }
  return { ok: true };
}

/**
 * Writes edited and newly created link annotations onto `outDoc`, preserving
 * untouched existing links and all non-link annotations verbatim, and stripping
 * any links intersecting a redacted area.
 */
export async function applyLinksToPdfDoc({
  outDoc,
  pdfJsDoc,
  linkObjects,
  initialLinkIndicesByPage,
  redactedPages,
  redactionsByPage,
}) {
  const pages = outDoc.getPages();
  const numPages = pages.length;

  for (let p = 1; p <= numPages; p++) {
    const outPage = pages[p - 1];
    const pageRedacts = redactionsByPage.get(p) || [];
    const allPageLinks = linkObjects.filter((o) => o.page === p);

    // Strip any link that falls under a redacted area
    const survivingLinks = allPageLinks.filter(
      (link) => !pageRedacts.some((r) => rectsIntersect(link, r))
    );

    if (redactedPages.has(p)) {
      // Redacted pages were rasterized onto a brand-new unrotated [0,0,w,h] page
      if (survivingLinks.length === 0) continue;
      const { height: pageH } = outPage.getSize();
      const annotsArr = outDoc.context.obj([]);
      for (const link of survivingLinks) {
        const pdfRect = [
          link.x,
          pageH - (link.y + link.h),
          link.x + link.w,
          pageH - link.y,
        ];
        const dict = createLinkAnnotDict(outDoc, {
          pdfRect,
          linkKind: link.linkKind,
          url: link.url,
          targetPage: link.targetPage,
          showBorder: link.showBorder,
        });
        annotsArr.push(outDoc.context.register(dict));
      }
      outPage.node.set(PDFName.of('Annots'), annotsArr);
      continue;
    }

    const initialSet = initialLinkIndicesByPage.get(p) || new Set();
    const survivingByOrigIdx = new Map();
    const newLinks = [];
    for (const link of survivingLinks) {
      if (link.origAnnotIndex != null) {
        survivingByOrigIdx.set(link.origAnnotIndex, link);
      } else {
        newLinks.push(link);
      }
    }

    // Check whether anything on this page actually changed (added, edited, or deleted)
    let anyDeleted = false;
    for (const origIdx of initialSet) {
      if (!survivingByOrigIdx.has(origIdx)) {
        anyDeleted = true;
        break;
      }
    }
    const anyEdited = Array.from(survivingByOrigIdx.values()).some((l) => l.dirty);
    if (!anyDeleted && !anyEdited && newLinks.length === 0) {
      continue; // Leave page /Annots 100% untouched!
    }

    const pdfPage = await pdfJsDoc.getPage(p);
    const viewport = pdfPage.getViewport({ scale: 1 });
    pdfPage.cleanup();

    const existingAnnots = outPage.node.Annots();
    const nextAnnots = outDoc.context.obj([]);

    if (existingAnnots) {
      for (let i = 0; i < existingAnnots.size(); i++) {
        const refOrObj = existingAnnots.get(i);
        if (!initialSet.has(i)) {
          // Non-link annotation or unsupported link action -> keep verbatim untouched
          nextAnnots.push(refOrObj);
          continue;
        }
        const link = survivingByOrigIdx.get(i);
        if (!link) {
          // Deleted (or removed due to redaction) -> omit
          continue;
        }
        if (!link.dirty) {
          // Unedited existing link -> keep verbatim untouched
          nextAnnots.push(refOrObj);
          continue;
        }
        // Edited existing link -> replace with updated annotation dict
        const pdfRect = viewportPxRectToPdfRect(viewport, link);
        const dict = createLinkAnnotDict(outDoc, {
          pdfRect,
          linkKind: link.linkKind,
          url: link.url,
          targetPage: link.targetPage,
          showBorder: link.showBorder,
        });
        nextAnnots.push(outDoc.context.register(dict));
      }
    }

    for (const link of newLinks) {
      const pdfRect = viewportPxRectToPdfRect(viewport, link);
      const dict = createLinkAnnotDict(outDoc, {
        pdfRect,
        linkKind: link.linkKind,
        url: link.url,
        targetPage: link.targetPage,
        showBorder: link.showBorder,
      });
      nextAnnots.push(outDoc.context.register(dict));
    }

    if (nextAnnots.size() > 0) {
      outPage.node.set(PDFName.of('Annots'), nextAnnots);
    } else {
      outPage.node.delete(PDFName.of('Annots'));
    }
  }
}

/**
 * Remaps internal page /Link annotations (/Dest and /A /GoTo) in `outDoc` after
 * pages have been copied, reordered, deleted, or merged from one or more source
 * PDFDocuments. Links pointing to a deleted/omitted page are removed and counted
 * so the caller can warn the user.
 *
 * @param {import('pdf-lib').PDFDocument} outDoc
 * @param {Array<{ srcDoc: import('pdf-lib').PDFDocument, srcPageIndex: number, outPageIndex: number }>} pageMapEntries
 * @returns {{ remappedCount: number, droppedCount: number }}
 */
export function remapInternalLinksAfterPageCopy(outDoc, pageMapEntries) {
  // Build lookup: srcDoc -> Map<srcPageIndex, outPageIndex> (first occurrence wins)
  const srcToOutPage = new Map();
  const srcPageRefMaps = new Map();

  for (const entry of pageMapEntries) {
    if (!entry.srcDoc) continue;
    if (!srcToOutPage.has(entry.srcDoc)) {
      srcToOutPage.set(entry.srcDoc, new Map());
      srcPageRefMaps.set(entry.srcDoc, buildPageRefMap(entry.srcDoc));
    }
    const docMap = srcToOutPage.get(entry.srcDoc);
    if (!docMap.has(entry.srcPageIndex)) {
      docMap.set(entry.srcPageIndex, entry.outPageIndex);
    }
  }

  const outPages = outDoc.getPages();
  let remappedCount = 0;
  let droppedCount = 0;

  for (const entry of pageMapEntries) {
    const { srcDoc, srcPageIndex, outPageIndex } = entry;
    if (!srcDoc) continue;
    const srcPage = srcDoc.getPages()[srcPageIndex];
    const outPage = outPages[outPageIndex];
    if (!srcPage || !outPage) continue;

    const srcAnnots = srcPage.node.Annots();
    const outAnnots = outPage.node.Annots();
    if (!srcAnnots || !outAnnots || srcAnnots.size() === 0) continue;

    const srcRefMap = srcPageRefMaps.get(srcDoc);
    const docMap = srcToOutPage.get(srcDoc);
    const nextAnnots = outDoc.context.obj([]);
    let pageModified = false;

    const count = Math.min(srcAnnots.size(), outAnnots.size());
    for (let i = 0; i < count; i++) {
      const srcDict = srcDoc.context.lookupMaybe(srcAnnots.get(i), PDFDict);
      const outRefOrObj = outAnnots.get(i);
      const outDict = outDoc.context.lookupMaybe(outRefOrObj, PDFDict);

      if (!srcDict || !outDict) {
        nextAnnots.push(outRefOrObj);
        continue;
      }

      const subtype = srcDict.get(PDFName.of('Subtype'));
      if (!(subtype instanceof PDFName) || subtype.decodeText() !== 'Link') {
        nextAnnots.push(outRefOrObj);
        continue;
      }

      const srcTargetPageNum = resolveInternalPageTarget(srcDict, srcDoc.context, srcRefMap);
      if (!srcTargetPageNum) {
        // Web link or non-page link -> preserve untouched
        nextAnnots.push(outRefOrObj);
        continue;
      }

      const newOutTargetIdx = docMap.get(srcTargetPageNum - 1);
      if (newOutTargetIdx == null || !outPages[newOutTargetIdx]) {
        // Target page was deleted / omitted -> remove broken link & report
        droppedCount++;
        pageModified = true;
        continue;
      }

      const newTargetRef = outPages[newOutTargetIdx].ref;
      // Rewrite /Dest or /A /D to point at the exact new page ref in outDoc
      const outDirectDest = outDoc.context.lookupMaybe(outDict.get(PDFName.of('Dest')), PDFArray);
      if (outDirectDest && outDirectDest.size() >= 1) {
        outDirectDest.set(0, newTargetRef);
        remappedCount++;
        pageModified = true;
      } else {
        const outAction = outDoc.context.lookupMaybe(outDict.get(PDFName.of('A')), PDFDict);
        if (outAction) {
          const outD = outDoc.context.lookupMaybe(outAction.get(PDFName.of('D')), PDFArray);
          if (outD && outD.size() >= 1) {
            outD.set(0, newTargetRef);
            remappedCount++;
            pageModified = true;
          }
        }
      }
      nextAnnots.push(outRefOrObj);
    }

    // Preserve any trailing annotations beyond srcAnnots.size()
    for (let i = count; i < outAnnots.size(); i++) {
      nextAnnots.push(outAnnots.get(i));
    }

    if (pageModified) {
      if (nextAnnots.size() > 0) {
        outPage.node.set(PDFName.of('Annots'), nextAnnots);
      } else {
        outPage.node.delete(PDFName.of('Annots'));
      }
    }
  }

  return { remappedCount, droppedCount };
}
