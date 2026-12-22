import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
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
  page.drawText(text, { x: 40, y: 200, size: 16, font });
  await fs.writeFile(filePath, await doc.save());
}

async function runPdftotext(pdfPath) {
  const { stdout } = await execFileAsync('pdftotext', [pdfPath, '-']);
  return stdout;
}

test('Markdown to PDF renders Nepali headings, bullets, wrapped mixed lines, and warns on emoji', async ({ page }, testInfo) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-md-dev-'));
  const outputPdf = path.join(tmpDir, 'nepali-markdown.pdf');
  const emojiPdf = path.join(tmpDir, 'nepali-emoji.pdf');

  try {
    await page.goto('/');
    await page.locator('[data-tool-id="html-to-pdf"]').click();
    await expect(page.locator('#h2p-content')).toBeVisible();

    const mdContent = [
      '# नेपाल परिचय — NEPAL Overview',
      '',
      'स्वतन्त्रता, राष्ट्रिय एकता र विश्वविद्यालय शिक्षा हाम्रो आधार हो। फूल कृपया कैलाश गाउँ काठमाडौं धर्म आशीर्वाद।',
      '',
      '## मुख्य बुँदाहरू (Highlights)',
      '- फूल कृपया कैलाश ज्ञान बुद्धि त्रिशूल क्षमा',
      '- Mixed line wrapping: काठमाडौं विश्वविद्यालय Kathmandu University नेपाल भ्रमण वर्ष २०८३ र सूचना प्रविधि विकास कार्यक्रम।',
    ].join('\n');

    await page.locator('#h2p-title').fill('नेपाल_दस्तावेज');
    await page.locator('#h2p-fsize').fill('13');
    await page.locator('#h2p-content').fill(mdContent);
    await page.locator('#h2p-run').click();

    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 20000 });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    const outBytes = await fs.readFile(outputPdf);
    expect(outBytes.length).toBeLessThan(150_000);

    const { stdout: pdffontsOut } = await execFileAsync('pdffonts', [outputPdf]);
    expect(pdffontsOut).toMatch(/NotoSansDevanagari-Bold/);
    expect(pdffontsOut).toMatch(/NotoSansDevanagari/);
    expect(pdffontsOut).toMatch(/NotoSans-Bold/);
    expect(pdffontsOut).toMatch(/NotoSans/);

    const extracted = await runPdftotext(outputPdf);
    for (const token of [
      'नेपाल परिचय',
      'NEPAL Overview',
      'स्वतन्त्रता',
      'राष्ट्रिय',
      'विश्वविद्यालय',
      'फूल',
      'कृपया',
      'कैलाश',
      'काठमाडौं',
      'आशीर्वाद',
      'त्रिशूल',
      'क्षमा',
      'Kathmandu University',
    ]) {
      expect(extracted).toContain(token);
    }

    const pngPath = testInfo.outputPath('markdown-devanagari.png');
    await execFileAsync('pdftoppm', ['-png', '-r', '150', '-singlefile', outputPdf, pngPath.replace(/\.png$/, '')]);
    expect((await fs.stat(pngPath)).size).toBeGreaterThan(1000);

    // Also test unsupported emoji warning in Markdown to PDF
    await page.locator('#h2p-content').fill('# नमस्ते 🚀 नेपाल');
    await page.locator('#h2p-run').click();

    const toast = page.locator('.toast').filter({ hasText: /not supported/i }).first();
    await expect(toast).toBeVisible({ timeout: 20000 });
    await expect(toast).toContainText('🚀');

    const [dlEmoji] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dlEmoji.saveAs(emojiPdf);
    const emojiText = await runPdftotext(emojiPdf);
    expect(emojiText).toContain('नमस्ते');
    expect(emojiText).not.toContain('🚀');
    expect(emojiText).toContain('नेपाल');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Header & Footer stamps mixed Nepali + English headers and footers accurately', async ({ page }, testInfo) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-hf-dev-'));
  const inputPdf = path.join(tmpDir, 'base.pdf');
  const outputPdf = path.join(tmpDir, 'hf-out.pdf');

  try {
    await createSamplePdf(inputPdf, 'Body Content');

    await page.goto('/');
    await page.locator('[data-tool-id="header-footer"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('#hf-tc')).toBeVisible();

    await page.locator('#hf-tc').fill('नेपाल सरकार — पृष्ठ {page}/{total}');
    await page.locator('#hf-bl').fill('फूल कृपया');
    await page.locator('#hf-bc').fill('');
    await page.locator('#hf-br').fill('कैलाश NEPAL राष्ट्रिय');
    await page.locator('#hf-fsize').fill('14');
    await page.locator('#hf-run').click();

    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 20000 });
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    const extracted = await runPdftotext(outputPdf);
    expect(extracted).toContain('Body Content');
    expect(extracted).toContain('नेपाल सरकार');
    expect(extracted).toContain('पृष्ठ 1/1');
    expect(extracted).toContain('फूल कृपया');
    expect(extracted).toContain('कैलाश NEPAL राष्ट्रिय');

    const pngPath = testInfo.outputPath('header-footer-devanagari.png');
    await execFileAsync('pdftoppm', ['-png', '-r', '150', '-singlefile', outputPdf, pngPath.replace(/\.png$/, '')]);
    expect((await fs.stat(pngPath)).size).toBeGreaterThan(1000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Editor text tool exports Nepali + English text without "?" replacement and warns on emoji', async ({ page }, testInfo) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-ed-dev-'));
  const inputPdf = path.join(tmpDir, 'blank.pdf');
  const outputPdf = path.join(tmpDir, 'editor-nepali.pdf');

  try {
    await createSamplePdf(inputPdf, 'Editor Base');

    await page.goto('/');
    await page.locator('.quick-nav [data-tool="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

    const pageWrap = page.locator('.editor-page-wrap[data-page="1"]');
    await expect(pageWrap.locator('.editor-overlay-canvas')).toBeVisible();
    const pageBox = await pageWrap.boundingBox();
    expect(pageBox).not.toBeNull();

    await page.locator('[data-ed-tool="text"]').click();
    await page.mouse.click(pageBox.x + 80, pageBox.y + 80);

    const textEditor = pageWrap.locator('.ed-obj-text-editor');
    await expect(textEditor).toHaveAttribute('contenteditable', 'true');

    await page.keyboard.insertText('नमस्ते नेपाल NEPAL');
    await page.keyboard.press('Enter');
    await page.keyboard.insertText('फूल कृपया कैलाश राष्ट्रिय 🎉');

    const sizeInput = page.locator('#p-size');
    await sizeInput.fill('22');
    await sizeInput.dispatchEvent('change');
    await page.keyboard.press('Escape');

    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    const toast = page.locator('.toast').filter({ hasText: /not supported/i }).first();
    await expect(toast).toBeVisible({ timeout: 20000 });
    await expect(toast).toContainText('🎉');

    const extracted = await runPdftotext(outputPdf);
    expect(extracted).not.toContain('?');
    expect(extracted).toContain('नमस्ते नेपाल NEPAL');
    expect(extracted).toContain('फूल कृपया कैलाश राष्ट्रिय');
    expect(extracted).not.toContain('🎉');

    const pngPath = testInfo.outputPath('editor-devanagari.png');
    await execFileAsync('pdftoppm', ['-png', '-r', '150', '-singlefile', outputPdf, pngPath.replace(/\.png$/, '')]);
    expect((await fs.stat(pngPath)).size).toBeGreaterThan(1000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
