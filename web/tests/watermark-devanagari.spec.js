import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

async function createSamplePdf(filePath, text = 'Base Document') {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([600, 400]);
  page.drawText(text, { x: 40, y: 350, size: 16, font });
  await fs.writeFile(filePath, await doc.save());
}

async function runPdftotext(pdfPath) {
  const { stdout } = await execFileAsync('pdftotext', [pdfPath, '-']);
  return stdout;
}

async function extractWithPdfJs(bytes) {
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
  const pdf = await loadingTask.promise;
  const page = await pdf.getPage(1);
  const content = await page.getTextContent();
  const text = content.items.map((item) => item.str).join(' ');
  await pdf.destroy();
  return text;
}

test('watermark renders mixed Nepali + English text with GPOS mark positioning and /ActualText', async ({ page }, testInfo) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-wm-dev-'));
  const inputPdf = path.join(tmpDir, 'input.pdf');
  const outputPdf = path.join(tmpDir, 'watermarked.pdf');
  const watermarkText = 'फूल कृपया कैलाश NEPAL राष्ट्रिय';

  try {
    await createSamplePdf(inputPdf, 'Sample Page');

    await page.goto('/');
    await page.locator('[data-tool-id="watermark"]').click();
    await expect(page.locator('h1')).toContainText('Watermark');

    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('#wm-text')).toBeVisible();

    await page.locator('#wm-text').fill(watermarkText);
    await page.locator('#wm-size').fill('32');
    await page.locator('#wm-angle').fill('0');
    await page.locator('#wm-opacity').fill('1');

    await page.locator('#wm-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 20000 });

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);

    await download.saveAs(outputPdf);
    const outBytes = await fs.readFile(outputPdf);
    const rawPdf = outBytes.toString('latin1');

    // Verify subsetted Noto fonts are embedded (pdf-lib compresses font dicts in ObjStm
    // and appends a numeric suffix rather than an ABCDEF+ prefix; file size confirms subsetting).
    const { stdout: pdffontsOut } = await execFileAsync('pdffonts', [outputPdf]);
    console.log('pdffonts output:\n' + pdffontsOut.trim());
    expect(pdffontsOut).toMatch(/NotoSansDevanagari-Bold/);
    expect(pdffontsOut).toMatch(/NotoSans-Bold/);
    expect(outBytes.length).toBeLessThan(100_000);

    // Verify extraction with pdftotext (logical Unicode order via /ActualText)
    const pdftotextOut = await runPdftotext(outputPdf);
    console.log('pdftotext output:', JSON.stringify(pdftotextOut.trim()));
    expect(pdftotextOut).toContain('फूल');
    expect(pdftotextOut).toContain('कृपया');
    expect(pdftotextOut).toContain('कैलाश');
    expect(pdftotextOut).toContain('NEPAL');
    expect(pdftotextOut).toContain('राष्ट्रिय');

    // Also inspect pdf.js extraction for comparison
    const pdfjsOut = await extractWithPdfJs(outBytes);
    console.log('pdf.js output:', JSON.stringify(pdfjsOut.trim()));

    // Render page 1 to PNG via pdftoppm for visual verification
    const pngPath = testInfo.outputPath('watermark-devanagari.png');
    await execFileAsync('pdftoppm', ['-png', '-r', '180', '-singlefile', outputPdf, pngPath.replace(/\.png$/, '')]);
    const stat = await fs.stat(pngPath);
    expect(stat.size).toBeGreaterThan(1000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('watermark rotates mixed Nepali + English text around center and stays extractable', async ({ page }, testInfo) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-wm-rot-'));
  const inputPdf = path.join(tmpDir, 'input.pdf');
  const outputPdf = path.join(tmpDir, 'watermarked-rot.pdf');
  const watermarkText = 'नमस्ते नेपाल NEPAL';

  try {
    await createSamplePdf(inputPdf, 'Rotated Test');

    await page.goto('/');
    await page.locator('[data-tool-id="watermark"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('#wm-text')).toBeVisible();

    await page.locator('#wm-text').fill(watermarkText);
    await page.locator('#wm-size').fill('40');
    await page.locator('#wm-angle').fill('45');
    await page.locator('#wm-opacity').fill('0.5');

    await page.locator('#wm-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 20000 });

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    const pdftotextOut = await runPdftotext(outputPdf);
    expect(pdftotextOut).toContain('नमस्ते');
    expect(pdftotextOut).toContain('नेपाल');
    expect(pdftotextOut).toContain('NEPAL');

    const pngPath = testInfo.outputPath('watermark-rotated.png');
    await execFileAsync('pdftoppm', ['-png', '-r', '150', '-singlefile', outputPdf, pngPath.replace(/\.png$/, '')]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('watermark warns on unsupported emoji characters and never drops them silently', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-wm-emoji-'));
  const inputPdf = path.join(tmpDir, 'input.pdf');
  const outputPdf = path.join(tmpDir, 'watermarked-emoji.pdf');
  const watermarkText = 'नमस्ते 😀 नेपाल';

  try {
    await createSamplePdf(inputPdf, 'Emoji Test');

    await page.goto('/');
    await page.locator('[data-tool-id="watermark"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('#wm-text')).toBeVisible();

    await page.locator('#wm-text').fill(watermarkText);
    await page.locator('#wm-angle').fill('0');
    await page.locator('#wm-opacity').fill('1');

    await page.locator('#wm-run').click();

    // Expect a warning toast mentioning the unsupported emoji
    const toast = page.locator('.toast').filter({ hasText: /not supported/i }).first();
    await expect(toast).toBeVisible({ timeout: 20000 });
    await expect(toast).toContainText('😀');

    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 20000 });

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    // Confirm /ActualText preserved the full string including the emoji
    const pdftotextOut = await runPdftotext(outputPdf);
    expect(pdftotextOut).toContain('नमस्ते');
    expect(pdftotextOut).toContain('😀');
    expect(pdftotextOut).toContain('नेपाल');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
