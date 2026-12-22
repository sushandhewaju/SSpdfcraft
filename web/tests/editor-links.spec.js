import { test, expect } from '@playwright/test';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  StandardFonts,
  degrees,
} from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

function addWebLink(doc, page, rect, url) {
  const annotRef = doc.context.register(
    doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Link'),
      Rect: rect,
      Border: [0, 0, 0],
      A: {
        Type: PDFName.of('Action'),
        S: PDFName.of('URI'),
        URI: PDFString.of(url),
      },
    })
  );
  const existing = page.node.Annots();
  if (existing) {
    existing.push(annotRef);
  } else {
    page.node.set(PDFName.of('Annots'), doc.context.obj([annotRef]));
  }
}

function addPageLink(doc, page, rect, targetPage) {
  const annotRef = doc.context.register(
    doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Link'),
      Rect: rect,
      Border: [0, 0, 0],
      Dest: [targetPage.ref, PDFName.of('Fit')],
    })
  );
  const existing = page.node.Annots();
  if (existing) {
    existing.push(annotRef);
  } else {
    page.node.set(PDFName.of('Annots'), doc.context.obj([annotRef]));
  }
}

function addTextNoteAnnot(doc, page, rect, contents) {
  const annotRef = doc.context.register(
    doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Text'),
      Rect: rect,
      Contents: PDFString.of(contents),
    })
  );
  const existing = page.node.Annots();
  if (existing) {
    existing.push(annotRef);
  } else {
    page.node.set(PDFName.of('Annots'), doc.context.obj([annotRef]));
  }
}

function readPdfLibLinks(doc, pageIndex) {
  const pages = doc.getPages();
  const pageRefMap = new Map(pages.map((p, idx) => [p.ref.toString(), idx + 1]));
  const page = pages[pageIndex];
  const annots = page.node.Annots();
  if (!annots) return { links: [], nonLinks: [] };

  const links = [];
  const nonLinks = [];
  for (let i = 0; i < annots.size(); i++) {
    const dict = doc.context.lookupMaybe(annots.get(i), PDFDict);
    if (!dict) continue;
    const subtype = dict.get(PDFName.of('Subtype'))?.decodeText();
    if (subtype !== 'Link') {
      nonLinks.push({
        subtype,
        contents: dict.get(PDFName.of('Contents'))?.decodeText?.() || '',
      });
      continue;
    }
    const rectArr = doc.context.lookupMaybe(dict.get(PDFName.of('Rect')), PDFArray);
    const rect = [];
    for (let k = 0; k < 4; k++) {
      const n = rectArr.lookup(k);
      rect.push(n instanceof PDFNumber ? n.asNumber() : 0);
    }
    let url = null;
    let targetPage = null;
    const action = doc.context.lookupMaybe(dict.get(PDFName.of('A')), PDFDict);
    if (action && action.get(PDFName.of('S'))?.decodeText() === 'URI') {
      url = doc.context.lookup(action.get(PDFName.of('URI')))?.decodeText?.() || null;
    }
    const dest = doc.context.lookupMaybe(dict.get(PDFName.of('Dest')), PDFArray);
    if (dest && dest.size() >= 1) {
      const first = dest.get(0);
      if (first instanceof PDFRef) {
        targetPage = pageRefMap.get(first.toString()) || null;
      }
    }
    links.push({ rect, url, targetPage });
  }
  return { links, nonLinks };
}

async function readPdfJsAnnotations(bytes, pageNum) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
  try {
    const page = await pdf.getPage(pageNum);
    const annots = await page.getAnnotations();
    const resolved = [];
    for (const a of annots) {
      let targetPage = null;
      if (Array.isArray(a.dest) && a.dest[0]) {
        const idx = await pdf.getPageIndex(a.dest[0]);
        targetPage = idx + 1;
      }
      resolved.push({
        subtype: a.subtype,
        url: a.url || null,
        targetPage,
        rect: a.rect,
      });
    }
    return resolved;
  } finally {
    await pdf.destroy();
  }
}

test('editor adds/edits web & page links, rejects unsafe schemes, maps rotated & CropBox rects, preserves untouched annotations, and supports undo/delete/nudge', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-links-'));
  const inputPdf = path.join(tmpDir, 'links-input.pdf');
  const outputPdf = path.join(tmpDir, 'links-output.pdf');

  try {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);

    // Page 1: existing untouched web link + existing non-link Text annotation
    const p1 = doc.addPage([595, 842]);
    p1.drawText('Page 1 — Existing Link & Note', { x: 50, y: 780, size: 18, font });
    addWebLink(doc, p1, [50, 700, 220, 730], 'https://untouched.example.com');
    addTextNoteAnnot(doc, p1, [400, 700, 430, 730], 'Keep this sticky note');

    // Page 2: rotated 90 degrees
    const p2 = doc.addPage([595, 842]);
    p2.setRotation(degrees(90));
    p2.drawText('Page 2 — Rotated 90 deg', { x: 80, y: 400, size: 18, font });

    // Page 3: non-zero CropBox
    const p3 = doc.addPage([595, 842]);
    p3.setCropBox(80, 100, 420, 620);
    p3.drawText('Page 3 — Cropped Box', { x: 120, y: 500, size: 18, font });

    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('.editor-page-wrap[data-page="1"]')).toBeVisible({ timeout: 15_000 });

    // Existing link on Page 1 is loaded as an editable overlay
    const p1ExistingLink = page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]');
    await expect(p1ExistingLink).toHaveCount(1);

    // Switch to Link tool
    await page.locator('[data-ed-tool="link"]').click();

    // Verify unsafe schemes (javascript:, file:, data:) are rejected with a clear message
    for (const badUrl of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<h1>x</h1>']) {
      await page.locator('#p-link-url').fill(badUrl);
      await expect(page.locator('#p-link-error')).toBeVisible();
      await expect(page.locator('#p-link-error')).toContainText(/only http:, https:, and mailto:/i);
    }

    // Draw a new mailto: link on Page 1, test nudge + Undo + Redo + Delete on a throwaway link
    await page.locator('#p-link-url').fill('mailto:support@example.com');
    await expect(page.locator('#p-link-error')).toBeHidden();

    const p1Canvas = page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas');
    const p1Box = await p1Canvas.boundingBox();
    await page.mouse.move(p1Box.x + 60, p1Box.y + 220);
    await page.mouse.down();
    await page.mouse.move(p1Box.x + 240, p1Box.y + 260, { steps: 4 });
    await page.mouse.up();
    await expect(page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]')).toHaveCount(2);

    // Test Arrow-key nudge on the new link (blur input first so keydown nudges)
    await page.locator('#p-link-url').evaluate((el) => el.blur());
    const newLinkEl = page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]').nth(1);
    const beforeNudgeLeft = parseFloat(await newLinkEl.evaluate((el) => el.style.left));
    await page.keyboard.press('ArrowRight');
    const afterNudgeLeft = parseFloat(await newLinkEl.evaluate((el) => el.style.left));
    expect(afterNudgeLeft).toBeGreaterThan(beforeNudgeLeft);

    // Draw a throwaway link and verify Undo removes it, Redo restores it, Delete removes it
    await page.mouse.move(p1Box.x + 60, p1Box.y + 300);
    await page.mouse.down();
    await page.mouse.move(p1Box.x + 180, p1Box.y + 340, { steps: 4 });
    await page.mouse.up();
    await expect(page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]')).toHaveCount(3);
    await page.locator('#ed-undo-btn').click();
    await expect(page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]')).toHaveCount(2);
    await page.locator('#ed-redo-btn').click();
    await expect(page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]')).toHaveCount(3);
    await page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]').nth(2).click();
    await page.keyboard.press('Delete');
    await expect(page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]')).toHaveCount(2);

    // Verify invalid URL on a link blocks Save with a clear message instead of silently dropping
    await newLinkEl.click();
    await page.locator('#p-link-url').fill('javascript:evil()');
    await page.locator('#ed-apply-btn').click();
    await expect(page.locator('#p-link-error')).toContainText(/only http:, https:, and mailto:/i);
    // Restore valid mailto URL
    await page.locator('#p-link-url').fill('mailto:support@example.com');

    // Add an internal Page Link to Page 3 on rotated Page 2
    await page.locator('[data-ed-tool="link"]').click();
    await page.locator('#p-link-kind').selectOption('page');
    await page.locator('#p-link-page').fill('3');
    await page.locator('#p-link-page').dispatchEvent('change');

    const p2Wrap = page.locator('.editor-page-wrap[data-page="2"]');
    await page.evaluate(() => {
      const stage = document.getElementById('ed-stage');
      const wrap = document.querySelector('.editor-page-wrap[data-page="2"]');
      stage.scrollTop = Math.max(0, wrap.offsetTop - 20);
    });
    const p2Canvas = p2Wrap.locator('.editor-overlay-canvas');
    const p2Box = await p2Canvas.boundingBox();
    await page.mouse.move(p2Box.x + 120, p2Box.y + 120);
    await page.mouse.down();
    await page.mouse.move(p2Box.x + 280, p2Box.y + 170, { steps: 4 });
    await page.mouse.up();
    await expect(p2Wrap.locator('[data-obj-type="link"]')).toHaveCount(1);

    // Add a web link on CropBox Page 3
    await page.locator('[data-ed-tool="link"]').click();
    await page.locator('#p-link-kind').selectOption('web');
    await page.locator('#p-link-url').fill('https://cropped.example.com/docs');
    const p3Wrap = page.locator('.editor-page-wrap[data-page="3"]');
    await page.evaluate(() => {
      const stage = document.getElementById('ed-stage');
      const wrap = document.querySelector('.editor-page-wrap[data-page="3"]');
      stage.scrollTop = Math.max(0, wrap.offsetTop - 20);
    });
    const p3Canvas = p3Wrap.locator('.editor-overlay-canvas');
    const p3Box = await p3Canvas.boundingBox();
    await page.mouse.move(p3Box.x + 80, p3Box.y + 100);
    await page.mouse.down();
    await page.mouse.move(p3Box.x + 240, p3Box.y + 150, { steps: 4 });
    await page.mouse.up();
    await expect(p3Wrap.locator('[data-obj-type="link"]')).toHaveCount(1);

    // Save & download
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await download.saveAs(outputPdf);
    const outBytes = await fs.readFile(outputPdf);

    // Reopen with pdf-lib and assert URIs, target pages, Rects, untouched link, and untouched non-link Text note
    const outDoc = await PDFDocument.load(outBytes);
    const p1Lib = readPdfLibLinks(outDoc, 0);
    expect(p1Lib.nonLinks).toEqual([{ subtype: 'Text', contents: 'Keep this sticky note' }]);
    expect(p1Lib.links.map((l) => l.url).sort()).toEqual([
      'https://untouched.example.com',
      'mailto:support@example.com',
    ]);
    // Untouched link kept its exact original /Rect
    const untouched = p1Lib.links.find((l) => l.url === 'https://untouched.example.com');
    expect(untouched.rect).toEqual([50, 700, 220, 730]);

    // Page 2 (rotated 90°): link points to Page 3 and /Rect is inside [0..595, 0..842]
    const p2Lib = readPdfLibLinks(outDoc, 1);
    expect(p2Lib.links).toHaveLength(1);
    expect(p2Lib.links[0].targetPage).toBe(3);
    expect(p2Lib.links[0].rect[0]).toBeGreaterThan(0);
    expect(p2Lib.links[0].rect[2]).toBeLessThan(595);
    expect(p2Lib.links[0].rect[1]).toBeGreaterThan(0);
    expect(p2Lib.links[0].rect[3]).toBeLessThan(842);

    // Page 3 (CropBox [80, 100, 500, 720]): /Rect must land inside the CropBox!
    const p3Lib = readPdfLibLinks(outDoc, 2);
    expect(p3Lib.links).toHaveLength(1);
    expect(p3Lib.links[0].url).toBe('https://cropped.example.com/docs');
    expect(p3Lib.links[0].rect[0]).toBeGreaterThanOrEqual(80);
    expect(p3Lib.links[0].rect[2]).toBeLessThanOrEqual(500);
    expect(p3Lib.links[0].rect[1]).toBeGreaterThanOrEqual(100);
    expect(p3Lib.links[0].rect[3]).toBeLessThanOrEqual(720);

    // Also reopen with pdfjs getAnnotations() and assert URI, target page, and Rect
    const p1Js = await readPdfJsAnnotations(outBytes, 1);
    expect(p1Js.some((a) => a.subtype === 'Link' && a.url === 'https://untouched.example.com/')).toBe(true);
    expect(p1Js.some((a) => a.subtype === 'Link' && a.url === 'mailto:support@example.com')).toBe(true);
    expect(p1Js.some((a) => a.subtype === 'Text')).toBe(true);

    const p2Js = await readPdfJsAnnotations(outBytes, 2);
    const p2LinkJs = p2Js.find((a) => a.subtype === 'Link');
    expect(p2LinkJs).toBeTruthy();
    expect(p2LinkJs.targetPage).toBe(3);
    expect(p2LinkJs.rect[2] - p2LinkJs.rect[0]).toBeGreaterThan(10);

    const p3Js = await readPdfJsAnnotations(outBytes, 3);
    const p3LinkJs = p3Js.find((a) => a.subtype === 'Link');
    expect(p3LinkJs).toBeTruthy();
    expect(p3LinkJs.url).toBe('https://cropped.example.com/docs');
    expect(p3LinkJs.rect[0]).toBeGreaterThanOrEqual(80);
    expect(p3LinkJs.rect[1]).toBeGreaterThanOrEqual(100);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('page links stay valid after Merge and warn/clean up when Organize deletes the target page', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-links-org-'));
  const pdfA = path.join(tmpDir, 'docA.pdf');
  const pdfB = path.join(tmpDir, 'docB.pdf');
  const mergedPdf = path.join(tmpDir, 'merged.pdf');
  const organizedPdf = path.join(tmpDir, 'organized.pdf');

  try {
    // Doc A: 2 pages, Page 1 links to Page 2
    const docA = await PDFDocument.create();
    const fontA = await docA.embedFont(StandardFonts.Helvetica);
    const a1 = docA.addPage([500, 700]);
    a1.drawText('Doc A Page 1', { x: 40, y: 640, size: 18, font: fontA });
    const a2 = docA.addPage([500, 700]);
    a2.drawText('Doc A Page 2', { x: 40, y: 640, size: 18, font: fontA });
    addPageLink(docA, a1, [40, 600, 200, 630], a2);
    await fs.writeFile(pdfA, await docA.save());

    // Doc B: 1 cover page
    const docB = await PDFDocument.create();
    const fontB = await docB.embedFont(StandardFonts.Helvetica);
    const b1 = docB.addPage([500, 700]);
    b1.drawText('Doc B Cover', { x: 40, y: 640, size: 18, font: fontB });
    await fs.writeFile(pdfB, await docB.save());

    // 1. Merge [Doc B, Doc A] -> Doc A's Page 1 becomes Page 2, linking to Page 3!
    await page.goto('/');
    await page.locator('[data-tool-id="merge"]').click();
    await page.locator('#merge-drop-area input[type="file"]').setInputFiles([pdfB, pdfA]);
    await expect(page.locator('#merge-run-btn')).toBeVisible();
    await page.locator('#merge-run-btn').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.result-stats')).toContainText(/updated 1 internal page link/i);

    const [dlMerge] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dlMerge.saveAs(mergedPdf);
    const mergedBytes = await fs.readFile(mergedPdf);

    const mergedDoc = await PDFDocument.load(mergedBytes);
    expect(mergedDoc.getPageCount()).toBe(3);
    const mergedP2Lib = readPdfLibLinks(mergedDoc, 1);
    expect(mergedP2Lib.links).toHaveLength(1);
    expect(mergedP2Lib.links[0].targetPage).toBe(3);

    const mergedP2Js = await readPdfJsAnnotations(mergedBytes, 2);
    expect(mergedP2Js.find((a) => a.subtype === 'Link')?.targetPage).toBe(3);

    // 2. Organize Doc A and delete Page 2 -> broken link is removed with warning
    await page.locator('#ws-back-btn').click();
    await page.locator('[data-tool-id="organize"]').click();
    await page.locator('#org-drop input[type="file"]').setInputFiles(pdfA);
    await expect(page.locator('.thumb-card')).toHaveCount(2, { timeout: 15_000 });

    // Click Delete button on Page 2 thumbnail card
    await page.locator('.thumb-card').nth(1).locator('[data-act="del"]').click();
    await page.locator('#org-save-btn').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.result-stats')).toContainText(/removed 1 broken page link/i);

    const [dlOrg] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dlOrg.saveAs(organizedPdf);
    const orgBytes = await fs.readFile(organizedPdf);
    const orgDoc = await PDFDocument.load(orgBytes);
    expect(orgDoc.getPageCount()).toBe(1);
    expect(readPdfLibLinks(orgDoc, 0).links).toHaveLength(0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('editor loads existing links from a locked PDF via the shared password loader', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-links-lock-'));
  const plainPdf = path.join(tmpDir, 'plain.pdf');
  const lockedPdf = path.join(tmpDir, 'locked.pdf');

  try {
    const doc = await PDFDocument.create();
    const p1 = doc.addPage([500, 700]);
    addWebLink(doc, p1, [50, 600, 220, 630], 'https://locked.example.com');
    await fs.writeFile(plainPdf, await doc.save());

    const fd = new FormData();
    fd.append('file', new Blob([await fs.readFile(plainPdf)], { type: 'application/pdf' }), 'plain.pdf');
    fd.append('userPassword', 'linkpass');
    fd.append('ownerPassword', 'ownerpass');
    const resp = await fetch('http://127.0.0.1:8787/api/encrypt', { method: 'POST', body: fd });
    expect(resp.ok).toBe(true);
    await fs.writeFile(lockedPdf, Buffer.from(await resp.arrayBuffer()));

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(lockedPdf);

    await expect(page.locator('#pdf-pw-input')).toBeVisible({ timeout: 10_000 });
    await page.locator('#pdf-pw-input').fill('linkpass');
    await page.locator('#pdf-pw-submit').click();

    await expect(page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="link"]')).toHaveCount(1, { timeout: 15_000 });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
