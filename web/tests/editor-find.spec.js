import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function renderLinesToPngBuffer(page, lines, width = 900, height = 1200) {
  const base64 = await page.evaluate(
    ({ lines, width, height }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#111111';
      ctx.font = 'bold 44px Arial, sans-serif';
      let y = 160;
      for (const line of lines) {
        ctx.fillText(line, 80, y);
        y += 80;
      }
      return canvas.toDataURL('image/png').split(',')[1];
    },
    { lines, width, height }
  );
  return Buffer.from(base64, 'base64');
}

test('editor Find searches across pages, line wraps, accents/exact, rotated & CropBox pages, and respects Ctrl+F in text boxes', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-find-'));
  const inputPdf = path.join(tmpDir, 'find-sample.pdf');

  try {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);

    // Page 1: accented word + phrase wrapped across two lines
    const p1 = doc.addPage([595, 842]);
    p1.drawText('Welcome to Café Résumé', { x: 60, y: 740, size: 20, font });
    p1.drawText('Quarterly financial', { x: 60, y: 660, size: 18, font });
    p1.drawText('summary report for 2026', { x: 60, y: 634, size: 18, font });

    // Page 2: rotated 90 degrees
    const p2 = doc.addPage([595, 842]);
    p2.setRotation(degrees(90));
    p2.drawText('Rotated cafe target on page two', { x: 100, y: 500, size: 20, font });

    // Page 3: non-zero CropBox
    const p3 = doc.addPage([595, 842]);
    p3.setCropBox(80, 100, 420, 620);
    p3.drawText('Cropped CAFÉ target inside box', { x: 120, y: 500, size: 18, font });

    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('.editor-page-wrap').first()).toBeVisible({ timeout: 15_000 });

    // Open Find via Ctrl+F
    await page.locator('#ed-stage').click({ position: { x: 20, y: 20 } });
    await page.keyboard.press('Control+f');
    await expect(page.locator('#ed-find-bar')).toBeVisible();
    await expect(page.locator('#ed-find-input')).toBeFocused();

    // Accent- and case-insensitive search by default ("cafe" matches Café, cafe, CAFÉ)
    await page.locator('#ed-find-input').fill('cafe');
    await expect(page.locator('#ed-find-count')).toHaveText('1 / 3');
    await expect(page.locator('.editor-page-wrap[data-page="1"] .ed-find-hit.active')).toHaveCount(1);

    // Step Next to Page 2 (rotated 90°)
    await page.locator('#ed-find-next').click();
    await expect(page.locator('#ed-find-count')).toHaveText('2 / 3');
    const p2Hit = page.locator('.editor-page-wrap[data-page="2"] .ed-find-hit.active');
    await expect(p2Hit).toHaveCount(1);
    const p2Box = await p2Hit.boundingBox();
    const p2WrapBox = await page.locator('.editor-page-wrap[data-page="2"]').boundingBox();
    expect(p2Box.width).toBeGreaterThan(10);
    expect(p2Box.height).toBeGreaterThan(6);
    expect(p2Box.x).toBeGreaterThanOrEqual(p2WrapBox.x - 2);
    expect(p2Box.x + p2Box.width).toBeLessThanOrEqual(p2WrapBox.x + p2WrapBox.width + 2);

    // Step Next to Page 3 (CropBox)
    await page.locator('#ed-find-next').click();
    await expect(page.locator('#ed-find-count')).toHaveText('3 / 3');
    const p3Hit = page.locator('.editor-page-wrap[data-page="3"] .ed-find-hit.active');
    await expect(p3Hit).toHaveCount(1);
    const p3Box = await p3Hit.boundingBox();
    const p3WrapBox = await page.locator('.editor-page-wrap[data-page="3"]').boundingBox();
    expect(p3Box.width).toBeGreaterThan(10);
    expect(p3Box.x).toBeGreaterThanOrEqual(p3WrapBox.x - 2);
    expect(p3Box.x + p3Box.width).toBeLessThanOrEqual(p3WrapBox.x + p3WrapBox.width + 2);

    // Toggle Exact match: lowercase "cafe" now only matches page 2 ("cafe"), not Café / CAFÉ
    await page.locator('#ed-find-exact').check();
    await expect(page.locator('#ed-find-count')).toHaveText('1 / 1');
    await expect(page.locator('.editor-page-wrap[data-page="2"] .ed-find-hit.active')).toHaveCount(1);

    // Exact match for "Café" matches only page 1
    await page.locator('#ed-find-input').fill('Café');
    await expect(page.locator('#ed-find-count')).toHaveText('1 / 1');
    await expect(page.locator('.editor-page-wrap[data-page="1"] .ed-find-hit.active')).toHaveCount(1);

    // Uncheck Exact and test phrase wrapped across two lines on page 1
    await page.locator('#ed-find-exact').uncheck();
    await page.locator('#ed-find-input').fill('quarterly financial summary report');
    await expect(page.locator('#ed-find-count')).toHaveText('1 / 1');
    // Wrapped across 2 lines -> 2 highlight rectangles on page 1
    await expect(page.locator('.editor-page-wrap[data-page="1"] .ed-find-hit.active')).toHaveCount(2);

    // Escape closes Find bar and clears highlights
    await page.keyboard.press('Escape');
    await expect(page.locator('#ed-find-bar')).toBeHidden();
    await expect(page.locator('.ed-find-hit')).toHaveCount(0);

    // Ctrl+F must NOT hijack when focus is inside a text box (contenteditable annotation)
    await page.locator('[data-ed-tool="text"]').click();
    const p1Canvas = page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas');
    await p1Canvas.click({ position: { x: 120, y: 200 } });
    const editable = page.locator('[contenteditable="true"]').first();
    await expect(editable).toBeVisible();
    await editable.focus();
    await page.keyboard.press('Control+f');
    await expect(page.locator('#ed-find-bar')).toBeHidden();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('editor Find reports "No searchable text on this page" for a scanned PDF with no text, and finds text after OCR', async ({ page }) => {
  test.setTimeout(90_000);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-find-notext-'));
  const scannedPdf = path.join(tmpDir, 'scanned-only.pdf');

  try {
    await page.goto('/');
    const doc = await PDFDocument.create();
    const pngBuf = await renderLinesToPngBuffer(page, ['HIMALAYA TREK PERMIT', 'PERMIT CODE 9942']);
    const pngImg = await doc.embedPng(pngBuf);
    const p = doc.addPage([595, 842]);
    p.drawImage(pngImg, { x: 0, y: 0, width: 595, height: 842 });
    await fs.writeFile(scannedPdf, await doc.save());

    // 1. Open scanned PDF in Visual Editor -> Find says "No searchable text on this page"
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(scannedPdf);
    await expect(page.locator('.editor-page-wrap').first()).toBeVisible({ timeout: 15_000 });

    await page.locator('#ed-find-btn').click();
    await expect(page.locator('#ed-find-bar')).toBeVisible();
    await expect(page.locator('#ed-find-notice')).toContainText(/no searchable text on this page/i);

    await page.locator('#ed-find-input').fill('HIMALAYA');
    await expect(page.locator('#ed-find-count')).toHaveText('0 / 0');
    await expect(page.locator('#ed-find-notice')).toContainText(/no searchable text on this page/i);

    // 2. Run OCR PDF on the same scanned PDF, then chain into Visual Editor and Find the OCR text
    await page.locator('#ed-exit-btn').click();
    await page.locator('[data-tool-id="ocr"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(scannedPdf);
    await page.locator('#ocr-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 60_000 });

    await page.locator('[data-chain="edit"]').click();
    await expect(page.locator('.editor-page-wrap').first()).toBeVisible({ timeout: 15_000 });

    await page.locator('#ed-find-btn').click();
    await page.locator('#ed-find-input').fill('himalaya');
    await expect(page.locator('#ed-find-count')).toHaveText('1 / 1');
    await expect(page.locator('.editor-page-wrap[data-page="1"] .ed-find-hit.active')).toHaveCount(1);
    await expect(page.locator('#ed-find-notice')).toBeHidden();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('editor Find resets counter to 1 / 3 when typing a new query ("second line") after navigating to later matches', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-find-reset-'));
  const inputPdf = path.join(tmpDir, 'three-pages.pdf');

  try {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let i = 1; i <= 3; i++) {
      const p = doc.addPage([595, 842]);
      p.drawText(`First line of page ${i}`, { x: 50, y: 760, size: 16, font });
      p.drawText(`Second line of page ${i}`, { x: 50, y: 720, size: 16, font });
    }
    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('.editor-page-wrap[data-page="1"]')).toBeVisible({ timeout: 15_000 });

    await page.locator('#ed-find-btn').click();
    await expect(page.locator('#ed-find-bar')).toBeVisible();

    // Search "First line" and step to match 3 / 3 (on page 3)
    await page.locator('#ed-find-input').fill('First line');
    await expect(page.locator('#ed-find-count')).toHaveText('1 / 3');
    await page.locator('#ed-find-next').click();
    await expect(page.locator('#ed-find-count')).toHaveText('2 / 3');
    await page.locator('#ed-find-next').click();
    await expect(page.locator('#ed-find-count')).toHaveText('3 / 3');

    // Type a new query "second line": counter must reset to 1 / 3 (match on page 1)
    await page.locator('#ed-find-input').fill('second line');
    await expect(page.locator('#ed-find-count')).toHaveText('1 / 3');
    await expect(page.locator('.editor-page-wrap[data-page="1"] .ed-find-hit.active')).toHaveCount(1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

