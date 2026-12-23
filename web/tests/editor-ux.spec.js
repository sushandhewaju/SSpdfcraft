import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

async function createMultiPagePdf(filePath, pageCount = 12) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i++) {
    const page = doc.addPage([500, 700]);
    page.drawText(`Document Page ${i}`, { x: 40, y: 650, size: 16, font });
  }
  await fs.writeFile(filePath, await doc.save());
}

test('editor lazy-renders only visible pages, supports fit-to-width and Ctrl+scroll zoom', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ed-lazy-'));
  const inputPdf = path.join(tmpDir, 'twelve-pages.pdf');

  try {
    await createMultiPagePdf(inputPdf, 12);

    await page.goto('/');
    await page.locator('.quick-nav [data-tool="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

    const page1 = page.locator('.editor-page-wrap[data-page="1"]');
    const page10 = page.locator('.editor-page-wrap[data-page="10"]');
    const page12 = page.locator('.editor-page-wrap[data-page="12"]');

    await expect(page1).toHaveAttribute('data-rendered', 'true');
    const p1CanvasWidth = await page1.locator('.editor-pdf-canvas').evaluate((c) => c.width);
    expect(p1CanvasWidth).toBeGreaterThan(0);

    // Offscreen pages far down the document must NOT be rasterized initially
    await expect(page10).toHaveAttribute('data-rendered', 'false');
    await expect(page12).toHaveAttribute('data-rendered', 'false');
    const p10InitialWidth = await page10.locator('.editor-pdf-canvas').evaluate((c) => c.width);
    expect(p10InitialWidth).toBe(0);

    // Fit to Width button adjusts scale to stage width and marks active state
    const fitBtn = page.locator('#ed-fit-width');
    await fitBtn.click();
    await expect(fitBtn).toHaveClass(/active/);

    const fitMetrics = await page.evaluate(() => {
      const stage = document.getElementById('ed-stage');
      const wrap = document.querySelector('.editor-page-wrap[data-page="1"]');
      return {
        stageClientW: stage.clientWidth,
        wrapClientW: wrap.clientWidth,
        zoomText: document.getElementById('ed-zoom-label').textContent,
      };
    });
    expect(Math.abs(fitMetrics.stageClientW - 48 - 8 - fitMetrics.wrapClientW)).toBeLessThan(12);

    // Ctrl+Scroll wheel zooms smoothly and clears fitMode
    const beforeZoomPct = parseInt(fitMetrics.zoomText, 10);
    await page.locator('#ed-stage').dispatchEvent('wheel', {
      deltaY: -100,
      ctrlKey: true,
      clientX: 500,
      clientY: 400,
      bubbles: true,
      cancelable: true,
    });
    await expect(fitBtn).not.toHaveClass(/active/);
    const afterZoomPct = await page.locator('#ed-zoom-label').evaluate((el) => parseInt(el.textContent, 10));
    expect(afterZoomPct).toBeGreaterThan(beforeZoomPct);

    // Scrolling down to page 10 triggers on-demand rendering of page 10
    await page10.evaluate((el) => el.scrollIntoView({ block: 'center' }));
    await expect(page10).toHaveAttribute('data-rendered', 'true', { timeout: 10000 });
    const p10RenderedWidth = await page10.locator('.editor-pdf-canvas').evaluate((c) => c.width);
    expect(p10RenderedWidth).toBeGreaterThan(0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('editor floating toolbar, duplicate, copy/paste, rotate, nudge, alignment guides, and touch/pen Pointer Events persist to saved PDF', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ed-ux-'));
  const inputPdf = path.join(tmpDir, 'two-pages.pdf');
  const outputPdf = path.join(tmpDir, 'edited-ux.pdf');

  try {
    await createMultiPagePdf(inputPdf, 2);

    await page.goto('/');
    await page.locator('.quick-nav [data-tool="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

    const page1 = page.locator('.editor-page-wrap[data-page="1"]');
    await expect(page1).toHaveAttribute('data-rendered', 'true');
    const p1Box = await page1.boundingBox();
    expect(p1Box).not.toBeNull();
    const scale = p1Box.width / 500;

    // 1. Place text object and verify floating toolbar appears beside it
    await page.locator('[data-ed-tool="text"]').click();
    await page.mouse.click(p1Box.x + 90 * scale, p1Box.y + 120 * scale);

    const textEditor = page1.locator('.ed-obj-text-editor').first();
    await expect(textEditor).toHaveAttribute('contenteditable', 'true');
    await page.keyboard.insertText('UX_OBJECT_ONE');
    await page.keyboard.press('Escape');

    const floatingToolbar = page1.locator('#ed-floating-toolbar');
    await expect(floatingToolbar).toBeVisible();

    // 2. Arrow-key nudge (1pt normal, 10pt with Shift)
    const textWrap = page1.locator('.ed-obj-text-wrap').first();
    const posBefore = await textWrap.evaluate((el) => ({
      left: parseFloat(el.style.left),
      top: parseFloat(el.style.top),
    }));

    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('Shift+ArrowDown');

    const posAfter = await textWrap.evaluate((el) => ({
      left: parseFloat(el.style.left),
      top: parseFloat(el.style.top),
    }));
    expect(Math.abs((posAfter.left - posBefore.left) - 1 * scale)).toBeLessThan(0.5);
    expect(Math.abs((posAfter.top - posBefore.top) - 10 * scale)).toBeLessThan(0.5);

    // 3. Rotate via floating toolbar (+15° twice -> 30°)
    await floatingToolbar.locator('[data-ft-action="rot-cw"]').click();
    await floatingToolbar.locator('[data-ft-action="rot-cw"]').click();
    await expect(floatingToolbar.locator('[data-ft-action="rot-reset"]')).toHaveText('30°');
    const transformCss = await textWrap.evaluate((el) => el.style.transform);
    expect(transformCss).toContain('rotate(30deg)');

    // 4. Alignment guides: drag object near horizontal page center (250pt) using touch PointerEvents
    await page.evaluate(() => {
      const wrap = document.querySelector('.editor-page-wrap[data-page="1"]');
      const objEl = wrap.querySelector('.ed-obj-text-wrap');
      const wrapRect = wrap.getBoundingClientRect();
      const objRect = objEl.getBoundingClientRect();
      const startX = objRect.left + objRect.width / 2;
      const startY = objRect.top + objRect.height / 2;
      // Move center within 3px of page horizontal center so it snaps to center guide
      const targetCenterX = wrapRect.left + wrapRect.width / 2 + 2;

      objEl.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        pointerId: 41,
        pointerType: 'touch',
        isPrimary: true,
        clientX: startX,
        clientY: startY,
      }));
      window.dispatchEvent(new PointerEvent('pointermove', {
        bubbles: true,
        cancelable: true,
        pointerId: 41,
        pointerType: 'touch',
        isPrimary: true,
        clientX: targetCenterX,
        clientY: startY + 20,
      }));
    });

    // While mid-drag, the vertical center alignment guide must be visible!
    await expect(page1.locator('.ed-align-guide-v.is-center')).toHaveCount(1);

    await page.evaluate(() => {
      window.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        pointerId: 41,
        pointerType: 'touch',
        isPrimary: true,
      }));
    });
    await expect(page1.locator('.ed-align-guide-v')).toHaveCount(0);

    // Verify snapped object center matches page center within 1px
    const snappedDeltaPx = await page.evaluate(() => {
      const wrap = document.querySelector('.editor-page-wrap[data-page="1"]');
      const objEl = wrap.querySelector('.ed-obj-text-wrap');
      const centerObj = parseFloat(objEl.style.left) + objEl.offsetWidth / 2;
      const centerPage = wrap.clientWidth / 2;
      return Math.abs(centerObj - centerPage);
    });
    expect(snappedDeltaPx).toBeLessThan(1.5);

    // 5. Duplicate via floating toolbar button (creates 2nd text object on page 1)
    await floatingToolbar.locator('[data-ft-action="duplicate"]').click();
    await expect(page1.locator('.ed-obj-text-wrap')).toHaveCount(2);

    // 6. Copy & Paste onto Page 2 via keyboard shortcuts (Ctrl+C, exit Text tool, scroll to Page 2, Ctrl+V)
    await page.keyboard.press('Control+c');
    await page.keyboard.press('Escape');
    const page2 = page.locator('.editor-page-wrap[data-page="2"]');
    await page2.evaluate((el) => el.scrollIntoView({ block: 'start' }));
    await expect(page2).toHaveAttribute('data-rendered', 'true');
    await expect(page.locator('.editor-side-thumb[data-page="2"]')).toHaveClass(/active/);
    const p2Box = await page2.boundingBox();
    await page.mouse.click(p2Box.x + 30, p2Box.y + 30);
    await page.keyboard.press('Control+v');
    await expect(page2.locator('.ed-obj-text-wrap')).toHaveCount(1);

    // 7. Draw a freehand stroke on Page 2 using stylus PEN PointerEvents
    await page.locator('[data-ed-tool="draw"]').click();
    await page.evaluate(() => {
      const canvas = document.querySelector('.editor-page-wrap[data-page="2"] .editor-overlay-canvas');
      const r = canvas.getBoundingClientRect();
      const pts = [
        [r.left + 80, r.top + 320],
        [r.left + 130, r.top + 345],
        [r.left + 190, r.top + 330],
      ];
      canvas.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true,
        cancelable: true,
        pointerId: 77,
        pointerType: 'pen',
        button: 0,
        clientX: pts[0][0],
        clientY: pts[0][1],
      }));
      for (const [cx, cy] of pts.slice(1)) {
        canvas.dispatchEvent(new PointerEvent('pointermove', {
          bubbles: true,
          cancelable: true,
          pointerId: 77,
          pointerType: 'pen',
          clientX: cx,
          clientY: cy,
        }));
      }
      canvas.dispatchEvent(new PointerEvent('pointerup', {
        bubbles: true,
        cancelable: true,
        pointerId: 77,
        pointerType: 'pen',
        clientX: pts[2][0],
        clientY: pts[2][1],
      }));
    });
    await expect(page2.locator('.ed-obj[data-obj-type="image"]')).toHaveCount(1);

    // 8. Save PDF, reopen output file, and verify all edits persisted accurately
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    const outBytes = await fs.readFile(outputPdf);
    const loadedOut = await PDFDocument.load(outBytes);
    expect(loadedOut.getPageCount()).toBe(2);

    // Verify pdftotext finds duplicated UX_OBJECT_ONE twice on page 1 and pasted once on page 2
    const { stdout: p1Text } = await execFileAsync('pdftotext', ['-f', '1', '-l', '1', outputPdf, '-']);
    const { stdout: p2Text } = await execFileAsync('pdftotext', ['-f', '2', '-l', '2', outputPdf, '-']);
    expect((p1Text.match(/UX_OBJECT_ONE/g) || []).length).toBe(2);
    expect((p2Text.match(/UX_OBJECT_ONE/g) || []).length).toBe(1);

    // Verify rotated text matrix in page 1 via pdf.js (30° clockwise -> -30° PDF transform)
    const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(outBytes) }).promise;
    const pdfPage1 = await pdf.getPage(1);
    const tc1 = await pdfPage1.getTextContent();
    const rotatedItem = tc1.items.find((it) => it.str.includes('UX_OBJECT_ONE'));
    expect(rotatedItem).toBeTruthy();
    const angleRad = Math.atan2(rotatedItem.transform[1], rotatedItem.transform[0]);
    const angleDeg = (angleRad * 180) / Math.PI;
    expect(Math.abs(angleDeg - (-30))).toBeLessThan(1.5);
    await pdf.destroy();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('narrow windows (390x844 and 820x1100): auto Fit Width, collapsed sidebar behind toggle, wrapped toolbars, no horizontal overflow, page visible', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ed-narrow-'));
  const inputPdf = path.join(tmpDir, 'narrow.pdf');

  try {
    await createMultiPagePdf(inputPdf, 2);

    for (const vp of [
      { width: 390, height: 844 },
      { width: 820, height: 1100 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto('/');
      await page.locator('[data-tool-id="edit"]').click();
      await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

      const page1 = page.locator('.editor-page-wrap[data-page="1"]');
      await expect(page1).toHaveAttribute('data-rendered', 'true', { timeout: 15_000 });
      await expect(page1).toBeVisible();

      // Fit Width must be auto-applied below 900px
      await expect(page.locator('#ed-fit-width')).toHaveClass(/active/);

      // Sidebar must be collapsed by default behind the Pages toggle
      const sidebar = page.locator('#ed-sidebar');
      const toggleBtn = page.locator('#ed-sidebar-toggle');
      await expect(toggleBtn).toBeVisible();
      await expect(sidebar).toBeHidden();

      // Toggling Pages button opens and closes the sidebar overlay
      await toggleBtn.click();
      await expect(sidebar).toBeVisible();
      await toggleBtn.click();
      await expect(sidebar).toBeHidden();

      // Zero horizontal overflow on document AND editor stage, and page 1 fits inside viewport
      const metrics = await page.evaluate(() => {
        const docOverflow = document.documentElement.scrollWidth - window.innerWidth;
        const stage = document.getElementById('ed-stage');
        const stageOverflow = stage ? stage.scrollWidth - stage.clientWidth : 0;
        const wrap = document.querySelector('.editor-page-wrap[data-page="1"]');
        const r = wrap ? wrap.getBoundingClientRect() : null;
        return {
          docOverflow,
          stageOverflow,
          pageRect: r ? { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height } : null,
          innerW: window.innerWidth,
          innerH: window.innerHeight,
        };
      });

      expect(metrics.docOverflow, `${vp.width}x${vp.height} document horizontal overflow`).toBeLessThanOrEqual(1);
      expect(metrics.stageOverflow, `${vp.width}x${vp.height} stage horizontal overflow`).toBeLessThanOrEqual(1);
      expect(metrics.pageRect).not.toBeNull();
      expect(metrics.pageRect.width).toBeGreaterThan(100);
      expect(metrics.pageRect.right).toBeLessThanOrEqual(vp.width + 1);
      expect(metrics.pageRect.top).toBeLessThan(vp.height);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

