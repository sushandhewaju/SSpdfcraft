import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function createSamplePdf(filePath, pagesSpec) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  for (const spec of pagesSpec) {
    const page = doc.addPage([spec.width, spec.height]);
    page.drawText(spec.text, { x: 40, y: spec.height - 60, size: 18, font });
  }

  const bytes = await doc.save();
  await fs.writeFile(filePath, bytes);
}

async function extractPdfTextByPage(bytes) {
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
  const pdf = await loadingTask.promise;
  const pageTexts = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    pageTexts.push(content.items.map((item) => item.str).join(' '));
  }
  await pdf.destroy();
  return pageTexts;
}

test('merge two PDFs and verify reopened output contents', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-merge-'));
  const firstPdf = path.join(tmpDir, 'first.pdf');
  const secondPdf = path.join(tmpDir, 'second.pdf');
  const outputPdf = path.join(tmpDir, 'merged-output.pdf');

  try {
    await createSamplePdf(firstPdf, [
      { width: 400, height: 600, text: 'First PDF Page One' },
    ]);
    await createSamplePdf(secondPdf, [
      { width: 500, height: 700, text: 'Second PDF Page One' },
      { width: 500, height: 700, text: 'Second PDF Page Two' },
    ]);

    await page.goto('/');
    await page.locator('.quick-nav [data-tool="merge"]').click();

    await expect(page.locator('h1')).toHaveText('Merge PDF');

    const fileInput = page.locator('#merge-drop-area input[type="file"]');
    await fileInput.setInputFiles([firstPdf, secondPdf]);

    await expect(page.locator('#merge-list .file-item')).toHaveCount(2);
    await expect(page.locator('#merge-list')).toContainText('first.pdf');
    await expect(page.locator('#merge-list')).toContainText('second.pdf');

    await page.locator('#merge-run-btn').click();

    const downloadBtn = page.locator('#res-download-btn');
    await expect(downloadBtn).toBeVisible();

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      downloadBtn.click(),
    ]);
    await download.saveAs(outputPdf);

    // Reopen the downloaded output PDF and verify both structure and text content
    const outBytes = await fs.readFile(outputPdf);
    expect(outBytes.subarray(0, 5).toString('ascii')).toBe('%PDF-');

    const mergedDoc = await PDFDocument.load(outBytes);
    expect(mergedDoc.getPageCount()).toBe(3);

    const p1 = mergedDoc.getPage(0).getSize();
    const p2 = mergedDoc.getPage(1).getSize();
    const p3 = mergedDoc.getPage(2).getSize();
    expect(Math.round(p1.width)).toBe(400);
    expect(Math.round(p1.height)).toBe(600);
    expect(Math.round(p2.width)).toBe(500);
    expect(Math.round(p2.height)).toBe(700);
    expect(Math.round(p3.width)).toBe(500);
    expect(Math.round(p3.height)).toBe(700);

    const pageTexts = await extractPdfTextByPage(outBytes);
    expect(pageTexts).toHaveLength(3);
    expect(pageTexts[0]).toContain('First PDF Page One');
    expect(pageTexts[1]).toContain('Second PDF Page One');
    expect(pageTexts[2]).toContain('Second PDF Page Two');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
