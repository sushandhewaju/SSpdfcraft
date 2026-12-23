import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const TEXT_MARKER = 'COMPRESS_VECTOR_TEXT_KEEP_9912';

async function createTinyVectorPdf(filePath) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  page.drawText(TEXT_MARKER, { x: 40, y: 640, size: 18, font });
  const bytes = await doc.save({ useObjectStreams: true });
  await fs.writeFile(filePath, bytes);
  return bytes;
}

async function createBloatedPdf(filePath) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  page.drawText(TEXT_MARKER, { x: 40, y: 640, size: 18, font });
  const baseBytes = await doc.save({ useObjectStreams: false });
  // Append harmless PDF comment padding before EOF so lossless optimization shrinks it
  const padding = Buffer.from('\n%' + 'X'.repeat(24_000) + '\n');
  const bloated = Buffer.concat([Buffer.from(baseBytes), padding]);
  await fs.writeFile(filePath, bloated);
  return bloated;
}

async function extractText(bytes) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
  const page = await pdf.getPage(1);
  const content = await page.getTextContent();
  const text = content.items.map((it) => it.str).join(' ');
  await pdf.destroy();
  return text;
}

test('compress defaults to lossless and never returns a file bigger than the input', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-compress-'));
  const tinyPdf = path.join(tmpDir, 'tiny.pdf');
  const bloatedPdf = path.join(tmpDir, 'bloated.pdf');
  const outLosslessTiny = path.join(tmpDir, 'out-lossless-tiny.pdf');
  const outRasterTiny = path.join(tmpDir, 'out-raster-tiny.pdf');
  const outLosslessBloated = path.join(tmpDir, 'out-lossless-bloated.pdf');

  try {
    const tinyBytes = await createTinyVectorPdf(tinyPdf);
    const bloatedBytes = await createBloatedPdf(bloatedPdf);

    // 1. Open Compress tool on tiny vector PDF and verify default mode is 'lossless'
    await page.goto('/');
    await page.locator('.quick-nav [data-tool="compress"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(tinyPdf);

    const modeSelect = page.locator('#cmp-mode');
    await expect(modeSelect).toBeVisible();
    await expect(modeSelect).toHaveValue('lossless');

    // Run lossless on tiny PDF: must NOT return a file bigger than input, and must preserve vector text
    await page.locator('#cmp-run').click();
    const [dl1] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dl1.saveAs(outLosslessTiny);

    const resLosslessTiny = await fs.readFile(outLosslessTiny);
    expect(resLosslessTiny.length).toBeLessThanOrEqual(tinyBytes.length);
    const doc1 = await PDFDocument.load(resLosslessTiny);
    expect(doc1.getPageCount()).toBe(1);
    expect(await extractText(resLosslessTiny)).toContain(TEXT_MARKER);

    // 2. Switch to 'balanced' raster mode on tiny vector PDF (rasterizing 150 DPI JPEG would be ~20x larger)
    // Must still clamp so output is never bigger than input, keeping original vector text intact
    await modeSelect.selectOption('balanced');
    await page.locator('#cmp-run').click();
    const [dl2] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dl2.saveAs(outRasterTiny);

    const resRasterTiny = await fs.readFile(outRasterTiny);
    expect(resRasterTiny.length).toBeLessThanOrEqual(tinyBytes.length);
    const doc2 = await PDFDocument.load(resRasterTiny);
    expect(doc2.getPageCount()).toBe(1);
    expect(await extractText(resRasterTiny)).toContain(TEXT_MARKER);

    // 3. Reset and load bloated PDF: default lossless mode shrinks it and preserves text
    await page.locator('#cmp-reset').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(bloatedPdf);
    await expect(page.locator('#cmp-mode')).toHaveValue('lossless');

    await page.locator('#cmp-run').click();
    const [dl3] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dl3.saveAs(outLosslessBloated);

    const resBloated = await fs.readFile(outLosslessBloated);
    expect(resBloated.length).toBeLessThan(bloatedBytes.length);
    const doc3 = await PDFDocument.load(resBloated);
    expect(doc3.getPageCount()).toBe(1);
    expect(await extractText(resBloated)).toContain(TEXT_MARKER);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('compress on noisy 1700x2200 scan-like PDF: lossless does not grow and reports plain feedback; lossy warns and shrinks', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-compress-scan-'));
  const scanPdf = path.join(tmpDir, 'noisy-scan.pdf');
  const outLossless = path.join(tmpDir, 'scan-lossless.pdf');
  const outLossy = path.join(tmpDir, 'scan-lossy.pdf');

  try {
    await page.goto('/');

    // Generate a noisy 1700x2200 scan-like PNG in the browser canvas and embed it in a PDF
    const pngBase64 = await page.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 1700;
      c.height = 2200;
      const ctx = c.getContext('2d');
      const img = ctx.createImageData(1700, 2200);
      const d = img.data;
      let seed = 1234567;
      for (let i = 0; i < d.length; i += 4) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const v = 180 + ((seed >>> 24) % 70);
        d[i] = v;
        d[i + 1] = v - ((seed >>> 16) % 15);
        d[i + 2] = v - ((seed >>> 8) % 15);
        d[i + 3] = 255;
      }
      ctx.putImageData(img, 0, 0);
      ctx.fillStyle = '#222';
      ctx.font = 'bold 48px sans-serif';
      ctx.fillText('SCANNED DOCUMENT 1700x2200', 120, 260);
      return c.toDataURL('image/png').split(',')[1];
    });

    const doc = await PDFDocument.create();
    const pngImg = await doc.embedPng(Buffer.from(pngBase64, 'base64'));
    const p = doc.addPage([612, 792]);
    p.drawImage(pngImg, { x: 0, y: 0, width: 612, height: 792 });
    const scanBytes = await doc.save({ useObjectStreams: true });
    await fs.writeFile(scanPdf, scanBytes);

    await page.locator('.quick-nav [data-tool="compress"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(scanPdf);

    const modeSelect = page.locator('#cmp-mode');
    await expect(modeSelect).toHaveValue('lossless');
    await expect(page.locator('#cmp-lossy-warning')).toBeHidden();

    // 1. Lossless: must not grow the file, and if no savings, must say so plainly
    await page.locator('#cmp-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 20_000 });
    const [dl1] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dl1.saveAs(outLossless);
    const losslessBytes = await fs.readFile(outLossless);
    expect(losslessBytes.length).toBeLessThanOrEqual(scanBytes.length);
    if (losslessBytes.length === scanBytes.length) {
      await expect(page.locator('.result-stats')).toContainText(
        'No further savings possible without lowering quality'
      );
    }

    // 2. Lossy (balanced): warns that text becomes non-selectable and shrinks the noisy scan significantly
    await modeSelect.selectOption('balanced');
    await expect(page.locator('#cmp-lossy-warning')).toBeVisible();
    await expect(page.locator('#cmp-lossy-warning')).toContainText(/non-selectable/i);

    await page.locator('#cmp-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 20_000 });
    const [dl2] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dl2.saveAs(outLossy);
    const lossyBytes = await fs.readFile(outLossy);
    expect(lossyBytes.length).toBeLessThan(scanBytes.length);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

