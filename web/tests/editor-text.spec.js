import { test, expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PAGE_W = 500;
const PAGE_H = 700;
const TEXT_PAD_X = 2;
const TEXT_PAD_Y = 2;
const TEXT_LINE_HEIGHT = 1.25;
// Matches getBaselineOffset('Helvetica', fontSize) in editorText.js
const HELVETICA_BASELINE_RATIO = (TEXT_LINE_HEIGHT - 1) / 2 + 0.88;

async function createBlankPdf(filePath) {
  const doc = await PDFDocument.create();
  doc.addPage([PAGE_W, PAGE_H]);
  await fs.writeFile(filePath, await doc.save());
}

async function extractTextItems(bytes) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
  const page = await pdf.getPage(1);
  const content = await page.getTextContent();
  const items = content.items
    .filter((it) => it.str && it.str.trim() !== '')
    .map((it) => ({
      str: it.str,
      size: Math.hypot(it.transform[0], it.transform[1]),
      x: it.transform[4],
      y: it.transform[5],
    }));
  await pdf.destroy();
  return items;
}

test('text tool: edit/drag lifecycle, in-place size change, two lines export with exact text & position', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-text-'));
  const inputPdf = path.join(tmpDir, 'blank.pdf');
  const outputPdf = path.join(tmpDir, 'text-output.pdf');

  try {
    await createBlankPdf(inputPdf);

    await page.goto('/');
    await page.locator('.quick-nav [data-tool="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

    const pageWrap = page.locator('.editor-page-wrap[data-page="1"]');
    const overlayCanvas = pageWrap.locator('.editor-overlay-canvas');
    await expect(overlayCanvas).toBeVisible();

    const pageBox = await pageWrap.boundingBox();
    expect(pageBox).not.toBeNull();
    const scale = pageBox.width / PAGE_W;

    // 1. New box starts in edit mode with CSS placeholder (empty textContent) and removes itself if left empty
    await page.locator('[data-ed-tool="text"]').click();
    await page.mouse.click(pageBox.x + 100, pageBox.y + 100);

    const firstWrap = pageWrap.locator('.ed-obj-text-wrap');
    const firstEditor = firstWrap.locator('.ed-obj-text-editor');
    await expect(firstEditor).toBeVisible();
    await expect(firstEditor).toHaveAttribute('contenteditable', 'true');
    expect(await firstEditor.textContent()).toBe('');
    // Delete button must be outside the contenteditable element
    expect(await firstEditor.locator('.ed-obj-del').count()).toBe(0);
    expect(await firstWrap.locator('> .ed-obj-del').count()).toBe(1);

    await page.keyboard.press('Escape');
    await expect(firstWrap).toHaveCount(0);

    // 2. Place a new text box, type two lines, change font size in place, and save
    await page.locator('[data-ed-tool="text"]').click();
    await page.mouse.click(pageBox.x + 120 * scale, pageBox.y + 160 * scale);

    const textWrap = pageWrap.locator('.ed-obj-text-wrap');
    const textEditor = textWrap.locator('.ed-obj-text-editor');
    await expect(textEditor).toHaveAttribute('contenteditable', 'true');

    await page.keyboard.type('First line');
    await page.keyboard.press('Enter');
    await page.keyboard.type('Second line');

    // Mark the exact DOM node to verify changing size updates it IN PLACE (no re-creation)
    await textEditor.evaluate((el) => { el.__sameNodeToken = 'preserved'; });

    const sizeInput = page.locator('#p-size');
    await sizeInput.fill('24');
    await sizeInput.dispatchEvent('change');

    const preserved = await textEditor.evaluate((el) => el.__sameNodeToken === 'preserved');
    expect(preserved).toBe(true);
    const previewFontSizePx = await textEditor.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(Math.abs(previewFontSizePx - 24 * scale)).toBeLessThan(0.5);

    // Press Escape to finish editing (should stay in place and become non-editable)
    await page.keyboard.press('Escape');
    await expect(textEditor).toHaveAttribute('contenteditable', 'false');
    await expect(textWrap).toHaveCount(1);

    // Measure the preview box top-left in PDF points before saving
    const wrapBox = await textWrap.boundingBox();
    expect(wrapBox).not.toBeNull();
    const previewLeftPt = (wrapBox.x - pageBox.x) / scale;
    const previewTopPt = (wrapBox.y - pageBox.y) / scale;

    // Save & download the PDF
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    // Reopen saved PDF and assert exact text, font size, and coordinates
    const outBytes = await fs.readFile(outputPdf);
    const items = await extractTextItems(outBytes);

    expect(items.map((i) => i.str)).toEqual(['First line', 'Second line']);
    for (const item of items) {
      expect(item.str).not.toContain('×');
      expect(item.str).not.toContain('Type here');
      expect(Math.abs(item.size - 24)).toBeLessThan(0.5);
    }

    const expectedX = previewLeftPt + TEXT_PAD_X;
    const expectedLine1Y = PAGE_H - (previewTopPt + TEXT_PAD_Y) - HELVETICA_BASELINE_RATIO * 24;
    const expectedLine2Y = expectedLine1Y - 24 * TEXT_LINE_HEIGHT;

    expect(Math.abs(items[0].x - expectedX)).toBeLessThan(2);
    expect(Math.abs(items[1].x - expectedX)).toBeLessThan(2);
    expect(Math.abs(items[0].y - expectedLine1Y)).toBeLessThan(2);
    expect(Math.abs(items[1].y - expectedLine2Y)).toBeLessThan(2);
    expect(Math.abs((items[0].y - items[1].y) - 24 * TEXT_LINE_HEIGHT)).toBeLessThan(0.5);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
