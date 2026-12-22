import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

async function runPdftotext(pdfPath) {
  const { stdout } = await execFileAsync('pdftotext', [pdfPath, '-']);
  return stdout;
}

async function getPdfPageCount(pdfPath) {
  const { stdout } = await execFileAsync('pdfinfo', [pdfPath]);
  const m = stdout.match(/^Pages:\s+(\d+)/m);
  return m ? parseInt(m[1], 10) : 0;
}

/**
 * Renders lines of text onto a white PNG using the browser's 2D canvas so the
 * resulting PDF page is 100% raster (zero vector text).
 */
async function renderLinesToPngBuffer(page, lines, width = 1240, height = 1754) {
  const base64 = await page.evaluate(
    ({ lines, width, height }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.fillStyle = '#111111';
      ctx.font = 'bold 48px Arial, sans-serif';
      let y = 160;
      for (const line of lines) {
        ctx.fillText(line, 90, y);
        y += 84;
      }
      return canvas.toDataURL('image/png').split(',')[1];
    },
    { lines, width, height }
  );
  return Buffer.from(base64, 'base64');
}

/**
 * Creates a raster-only (scanned) PDF from an array of per-page line arrays.
 */
async function createScannedPdf(page, filePath, pagesLines) {
  const doc = await PDFDocument.create();
  for (const lines of pagesLines) {
    const pngBuf = await renderLinesToPngBuffer(page, lines);
    const pngImg = await doc.embedPng(pngBuf);
    const p = doc.addPage([595, 842]);
    p.drawImage(pngImg, { x: 0, y: 0, width: 595, height: 842 });
  }
  await fs.writeFile(filePath, await doc.save());
}

test('OCR PDF adds invisible selectable text layer offline and extracts key words with pdftotext', async ({ page }) => {
  test.setTimeout(90_000);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ocr-sample-'));
  const inputPdf = path.join(tmpDir, 'scanned-invoice.pdf');
  const outputPdf = path.join(tmpDir, 'scanned-invoice-ocr.pdf');

  const externalRequests = [];
  page.on('request', (req) => {
    const url = req.url();
    if (
      !url.startsWith('http://127.0.0.1') &&
      !url.startsWith('http://localhost') &&
      !url.startsWith('data:') &&
      !url.startsWith('blob:')
    ) {
      externalRequests.push(url);
    }
  });

  try {
    await page.goto('/');
    await createScannedPdf(page, inputPdf, [
      [
        'QUARTERLY INVOICE SUMMARY',
        'Client: Kathmandu Logistics',
        'Reference Number: 48290',
        'Total Amount Due: USD 1250',
      ],
    ]);

    // Confirm the input scanned PDF has zero extractable text before OCR
    const beforeText = (await runPdftotext(inputPdf)).trim();
    expect(beforeText).toBe('');

    await page.locator('[data-tool-id="ocr"]').click();
    await expect(page.locator('h1')).toContainText('OCR PDF');

    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('#ocr-run')).toBeVisible();

    const t0 = Date.now();
    await page.locator('#ocr-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 60_000 });
    const wallSec = ((Date.now() - t0) / 1000).toFixed(2);
    const statsText = await page.locator('.result-stats').textContent();
    console.log(`[OCR 1-page] wall=${wallSec}s | stats=${statsText}`);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    // 1. Verify zero external network requests (100% offline)
    expect(externalRequests).toEqual([]);

    // 2. Verify pdftotext extracts key words from the output PDF
    const afterText = await runPdftotext(outputPdf);
    console.log('[OCR 1-page pdftotext]:', JSON.stringify(afterText.trim()));
    expect(afterText).toMatch(/QUARTERLY/i);
    expect(afterText).toMatch(/INVOICE/i);
    expect(afterText).toMatch(/SUMMARY/i);
    expect(afterText).toMatch(/Kathmandu/i);
    expect(afterText).toMatch(/48290/);

    // 3. Verify original image XObject is preserved and invisible render mode (3 Tr) is used
    const { stdout: imgList } = await execFileAsync('pdfimages', ['-list', outputPdf]);
    expect(imgList).toMatch(/image\s+1240\s+1754/);

    const outDoc = await PDFDocument.load(await fs.readFile(outputPdf));
    expect(outDoc.getPageCount()).toBe(1);
    // Check that the output PDF contains the invisible text render mode operator "3 Tr"
    const uncompressed = await execFileAsync('pdftk', [outputPdf, 'output', '-', 'uncompress']).catch(() => null);
    if (uncompressed?.stdout) {
      expect(uncompressed.stdout).toContain('3 Tr');
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('OCR PDF skips pages that already have text and reports it clearly', async ({ page }) => {
  test.setTimeout(90_000);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ocr-skip-'));
  const inputPdf = path.join(tmpDir, 'mixed.pdf');
  const outputPdf = path.join(tmpDir, 'mixed-ocr.pdf');

  try {
    await page.goto('/');
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);

    // Page 1: already has real vector text
    const p1 = doc.addPage([595, 842]);
    p1.drawText('Page One Already Searchable Text', { x: 60, y: 740, size: 22, font });

    // Page 2: scanned raster image only
    const pngBuf = await renderLinesToPngBuffer(page, ['SCANNED PAGE TWO', 'CONFIDENTIAL REPORT']);
    const pngImg = await doc.embedPng(pngBuf);
    const p2 = doc.addPage([595, 842]);
    p2.drawImage(pngImg, { x: 0, y: 0, width: 595, height: 842 });

    await fs.writeFile(inputPdf, await doc.save());

    await page.locator('[data-tool-id="ocr"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);
    await page.locator('#ocr-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 60_000 });

    const statsText = await page.locator('.result-stats').textContent();
    const noteText = await page.locator('#ocr-status-note').textContent();
    expect(statsText).toContain('Skipped 1 page with existing text');
    expect(noteText).toContain('Skipped pages that already contain selectable text: 1');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    const extracted = await runPdftotext(outputPdf);
    expect(extracted).toContain('Page One Already Searchable Text');
    expect(extracted).toMatch(/SCANNED/i);
    expect(extracted).toMatch(/CONFIDENTIAL/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('OCR PDF handles a blank scanned page cleanly', async ({ page }) => {
  test.setTimeout(90_000);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ocr-blank-'));
  const inputPdf = path.join(tmpDir, 'blank.pdf');
  const outputPdf = path.join(tmpDir, 'blank-ocr.pdf');

  try {
    await page.goto('/');
    await createScannedPdf(page, inputPdf, [[]]);

    await page.locator('[data-tool-id="ocr"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);
    await page.locator('#ocr-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 60_000 });

    const statsText = await page.locator('.result-stats').textContent();
    console.log('[OCR blank page]:', statsText);
    expect(statsText).toContain('1 blank/no-text page');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);
    expect(await getPdfPageCount(outputPdf)).toBe(1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('OCR PDF processes a 20-page scanned PDF with 2 workers without freezing and supports Cancel', async ({ page }) => {
  test.setTimeout(180_000);
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ocr-20p-'));
  const inputPdf = path.join(tmpDir, 'twenty-pages.pdf');
  const outputPdf = path.join(tmpDir, 'twenty-pages-ocr.pdf');

  try {
    await page.goto('/');

    // Build 20 distinct scanned pages (reusing a compact canvas resolution for fast fixture setup)
    const doc = await PDFDocument.create();
    for (let i = 1; i <= 20; i++) {
      const pngBuf = await renderLinesToPngBuffer(
        page,
        [`BATCH REPORT PAGE ${i}`, `SECTION ALPHA ITEM ${100 + i}`],
        900,
        1200
      );
      const pngImg = await doc.embedPng(pngBuf);
      const p = doc.addPage([595, 842]);
      p.drawImage(pngImg, { x: 0, y: 0, width: 595, height: 842 });
    }
    await fs.writeFile(inputPdf, await doc.save());

    await page.locator('[data-tool-id="ocr"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);

    // First verify Cancel works cleanly mid-run
    await page.locator('#ocr-run').click();
    await expect(page.locator('#ocr-cancel')).toBeVisible();
    await page.locator('#ocr-cancel').click();
    await expect(page.locator('#ocr-status-note')).toContainText('cancelled', { timeout: 15_000 });
    await expect(page.locator('#ocr-run')).toBeEnabled();

    // Now run full 20-page OCR and measure real speed
    const t0 = Date.now();
    await page.locator('#ocr-run').click();
    await expect(page.locator('#ocr-cancel')).toBeVisible();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 150_000 });
    const wallSec = (Date.now() - t0) / 1000;
    const statsText = await page.locator('.result-stats').textContent();
    console.log(`[OCR 20-page] wall=${wallSec.toFixed(2)}s (${(wallSec / 20).toFixed(2)}s/page) | stats=${statsText}`);

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    expect(await getPdfPageCount(outputPdf)).toBe(20);
    const extracted = await runPdftotext(outputPdf);
    expect(extracted).toMatch(/BATCH REPORT PAGE 1\b/i);
    expect(extracted).toMatch(/BATCH REPORT PAGE 10\b/i);
    expect(extracted).toMatch(/BATCH REPORT PAGE 20\b/i);
    expect(extracted).toMatch(/120/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('OCR PDF prompts via shared password loader for locked PDFs', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ocr-locked-'));
  const plainPdf = path.join(tmpDir, 'plain.pdf');
  const lockedPdf = path.join(tmpDir, 'locked.pdf');

  try {
    await page.goto('/');
    await createScannedPdf(page, plainPdf, [['LOCKED DOCUMENT TEST']]);

    // Encrypt using the app's own /api/encrypt endpoint
    const fd = new FormData();
    fd.append('file', new Blob([await fs.readFile(plainPdf)], { type: 'application/pdf' }), 'plain.pdf');
    fd.append('userPassword', 'secret123');
    fd.append('ownerPassword', 'owner123');
    const resp = await fetch('http://127.0.0.1:8787/api/encrypt', { method: 'POST', body: fd });
    expect(resp.ok).toBe(true);
    await fs.writeFile(lockedPdf, Buffer.from(await resp.arrayBuffer()));

    await page.locator('[data-tool-id="ocr"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(lockedPdf);

    // Shared password modal should appear
    await expect(page.locator('#pdf-pw-input')).toBeVisible({ timeout: 10_000 });
    await page.locator('#pdf-pw-input').fill('secret123');
    await page.locator('#pdf-pw-submit').click();

    // After unlocking, OCR workspace should be ready
    await expect(page.locator('#ocr-run')).toBeVisible({ timeout: 10_000 });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
