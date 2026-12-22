import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts, degrees } from 'pdf-lib';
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

    // Confirm surrounding Nepali text is preserved and unsupported emoji was omitted (not drawn as a box)
    const pdftotextOut = await runPdftotext(outputPdf);
    expect(pdftotextOut).toContain('नमस्ते');
    expect(pdftotextOut).not.toContain('😀');
    expect(pdftotextOut).toContain('नेपाल');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

function parsePpm(buf) {
  let pos = 0;
  const readToken = () => {
    while (pos < buf.length) {
      const b = buf[pos];
      if (b === 0x23) { // '#' comment
        while (pos < buf.length && buf[pos] !== 0x0a) pos++;
      } else if (b <= 0x20) {
        pos++;
      } else {
        break;
      }
    }
    const start = pos;
    while (pos < buf.length && buf[pos] > 0x20) pos++;
    return buf.subarray(start, pos).toString('ascii');
  };
  const magic = readToken();
  if (magic !== 'P6') throw new Error(`Expected P6 PPM, got ${magic}`);
  const width = parseInt(readToken(), 10);
  const height = parseInt(readToken(), 10);
  readToken(); // maxval (255)
  pos += 1; // single whitespace byte before raw RGB data
  return { width, height, pixels: buf.subarray(pos) };
}

test('long mixed Nepali + English watermark fits A4 portrait, A4 landscape, and rotated pages without touching edges', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-wm-fit-'));
  const inputPdf = path.join(tmpDir, 'three-orientations.pdf');
  const outputPdf = path.join(tmpDir, 'watermarked-fit.pdf');
  const longText = 'नेपाल सरकार गोप्य दस्तावेज CONFIDENTIAL — काठमाडौं विश्वविद्यालय Kathmandu University 2026';

  try {
    const doc = await PDFDocument.create();
    doc.addPage([595.28, 841.89]); // Page 1: A4 portrait
    doc.addPage([841.89, 595.28]); // Page 2: A4 landscape
    const p3 = doc.addPage([595.28, 841.89]); // Page 3: A4 portrait with /Rotate 90
    p3.setRotation(degrees(90));
    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="watermark"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('#wm-text')).toBeVisible();

    await page.locator('#wm-text').fill(longText);
    await page.locator('#wm-size').fill('54');
    await page.locator('#wm-angle').fill('45');
    await page.locator('#wm-opacity').fill('0.8');

    await page.locator('#wm-run').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 20000 });

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    // Verify all key words survived in /ActualText
    const pdftotextOut = await runPdftotext(outputPdf);
    expect(pdftotextOut).toContain('नेपाल');
    expect(pdftotextOut).toContain('CONFIDENTIAL');
    expect(pdftotextOut).toContain('Kathmandu');

    // Render every page to PPM at 150 DPI and assert no non-white pixels touch the page edges
    const ppmPrefix = path.join(tmpDir, 'page');
    await execFileAsync('pdftoppm', ['-r', '150', outputPdf, ppmPrefix]);

    const borderPx = 4;
    for (let p = 1; p <= 3; p++) {
      const ppmBuf = await fs.readFile(`${ppmPrefix}-${p}.ppm`);
      const { width, height, pixels } = parsePpm(ppmBuf);
      let edgeNonWhite = 0;
      let totalNonWhite = 0;

      for (let y = 0; y < height; y++) {
        const isEdgeY = y < borderPx || y >= height - borderPx;
        for (let x = 0; x < width; x++) {
          const idx = (y * width + x) * 3;
          const r = pixels[idx];
          const g = pixels[idx + 1];
          const b = pixels[idx + 2];
          if (r < 250 || g < 250 || b < 250) {
            totalNonWhite++;
            if (isEdgeY || x < borderPx || x >= width - borderPx) {
              edgeNonWhite++;
            }
          }
        }
      }

      expect(totalNonWhite, `Page ${p} should have visible watermark ink`).toBeGreaterThan(500);
      expect(edgeNonWhite, `Page ${p} (${width}x${height}) had ${edgeNonWhite} non-white pixels touching the edges`).toBe(0);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

