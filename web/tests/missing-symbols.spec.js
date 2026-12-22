import { test, expect } from '@playwright/test';
import { PDFDocument, PDFName, PDFRawStream, PDFArray, PDFRef } from 'pdf-lib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);
const SAMPLE = '→ ✓ 😀 5€';

async function createBlankPdf(filePath) {
  const doc = await PDFDocument.create();
  doc.addPage([595.28, 841.89]);
  await fs.writeFile(filePath, await doc.save());
}

async function runPdftotext(pdfPath) {
  const { stdout } = await execFileAsync('pdftotext', [pdfPath, '-']);
  return stdout;
}

/**
 * Inspects all decompressed page content streams of a saved PDF and asserts that
 * no .notdef box glyph (4-hex-digit CID 0000) is ever emitted in any text-showing
 * operator (Tj / TJ).
 */
async function assertNoNotdefBoxGlyphs(pdfPath) {
  const bytes = await fs.readFile(pdfPath);
  const doc = await PDFDocument.load(bytes);
  const ctx = doc.context;

  for (const page of doc.getPages()) {
    const contents = page.node.get(PDFName.of('Contents'));
    const refs = [];
    if (contents instanceof PDFRef) {
      refs.push(contents);
    } else if (contents instanceof PDFArray) {
      for (let i = 0; i < contents.size(); i++) {
        refs.push(contents.get(i));
      }
    }

    for (const ref of refs) {
      const stream = ctx.lookup(ref);
      if (!(stream instanceof PDFRawStream)) continue;
      let raw = Buffer.from(stream.contents);
      const filter = stream.dict.get(PDFName.of('Filter'));
      if (filter && filter.toString() === '/FlateDecode') {
        raw = zlib.inflateSync(raw);
      }
      const text = raw.toString('latin1');

      // Inspect every hex string inside BT ... ET text blocks that is not an /ActualText value.
      const btBlocks = text.match(/BT[\s\S]*?ET/g) || [];
      for (const block of btBlocks) {
        const hexMatches = block.match(/<([0-9A-Fa-f]+)>/g) || [];
        for (const hm of hexMatches) {
          const hex = hm.slice(1, -1);
          // CID TrueType glyphs are 4 hex digits each; 0000 is .notdef (empty box)
          if (hex.length >= 4 && hex.length % 4 === 0) {
            for (let i = 0; i < hex.length; i += 4) {
              expect(hex.slice(i, i + 4), `Found .notdef GID 0000 in ${pdfPath}: ${block}`).not.toBe('0000');
            }
          }
        }
      }
    }
  }
}

async function verifyOutputPdf(pdfPath, tmpDir, label) {
  await assertNoNotdefBoxGlyphs(pdfPath);

  const extracted = await runPdftotext(pdfPath);
  expect(extracted, `${label}: expected → in extracted text`).toContain('→');
  expect(extracted, `${label}: expected ✓ in extracted text`).toContain('✓');
  expect(extracted, `${label}: expected 5€ in extracted text`).toContain('5€');
  expect(extracted, `${label}: unsupported emoji 😀 must be omitted`).not.toContain('😀');

  // Verify the PDF renders cleanly via pdftoppm
  const pngBase = path.join(tmpDir, `${label}-render`);
  await execFileAsync('pdftoppm', ['-png', '-r', '150', '-singlefile', pdfPath, pngBase]);
  const stat = await fs.stat(`${pngBase}.png`);
  expect(stat.size).toBeGreaterThan(1000);
}

test('missing symbols: Markdown/HTML to PDF, Watermark, Header/Footer, and Editor warn once on 😀 and draw → ✓ 5€ with zero box glyphs', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-symbols-'));
  const blankPdf = path.join(tmpDir, 'blank.pdf');

  try {
    await createBlankPdf(blankPdf);

    // 1. Markdown / HTML to PDF
    {
      const outPdf = path.join(tmpDir, 'markdown.pdf');
      await page.goto('/');
      await page.locator('[data-tool-id="html-to-pdf"]').click();
      await expect(page.locator('#h2p-content')).toBeVisible();

      await page.locator('#h2p-content').fill(`# Symbols\n\n${SAMPLE}`);
      await page.locator('#h2p-run').click();

      const warningToasts = page.locator('.toast').filter({ hasText: /not supported/i });
      await expect(warningToasts).toHaveCount(1, { timeout: 15000 });
      await expect(warningToasts.first()).toContainText('😀');
      await expect(warningToasts.first()).not.toContainText('→');
      await expect(warningToasts.first()).not.toContainText('✓');
      await expect(warningToasts.first()).not.toContainText('€');

      await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 15000 });
      const [dl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#res-download-btn').click(),
      ]);
      await dl.saveAs(outPdf);
      await verifyOutputPdf(outPdf, tmpDir, 'markdown');
    }

    // 2. Watermark
    {
      const outPdf = path.join(tmpDir, 'watermark.pdf');
      await page.goto('/');
      await page.locator('[data-tool-id="watermark"]').click();
      await page.locator('#sp-single-drop input[type="file"]').setInputFiles(blankPdf);
      await expect(page.locator('#wm-text')).toBeVisible();

      await page.locator('#wm-text').fill(SAMPLE);
      await page.locator('#wm-angle').fill('0');
      await page.locator('#wm-opacity').fill('1');
      await page.locator('#wm-run').click();

      const warningToasts = page.locator('.toast').filter({ hasText: /not supported/i });
      await expect(warningToasts).toHaveCount(1, { timeout: 15000 });
      await expect(warningToasts.first()).toContainText('😀');
      await expect(warningToasts.first()).not.toContainText('→');
      await expect(warningToasts.first()).not.toContainText('✓');
      await expect(warningToasts.first()).not.toContainText('€');

      await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 15000 });
      const [dl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#res-download-btn').click(),
      ]);
      await dl.saveAs(outPdf);
      await verifyOutputPdf(outPdf, tmpDir, 'watermark');
    }

    // 3. Header / Footer
    {
      const outPdf = path.join(tmpDir, 'header-footer.pdf');
      await page.goto('/');
      await page.locator('[data-tool-id="header-footer"]').click();
      await page.locator('#sp-single-drop input[type="file"]').setInputFiles(blankPdf);
      await expect(page.locator('#hf-tc')).toBeVisible();

      await page.locator('#hf-tc').fill(SAMPLE);
      await page.locator('#hf-bc').fill('');
      await page.locator('#hf-run').click();

      const warningToasts = page.locator('.toast').filter({ hasText: /not supported/i });
      await expect(warningToasts).toHaveCount(1, { timeout: 15000 });
      await expect(warningToasts.first()).toContainText('😀');
      await expect(warningToasts.first()).not.toContainText('→');
      await expect(warningToasts.first()).not.toContainText('✓');
      await expect(warningToasts.first()).not.toContainText('€');

      await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 15000 });
      const [dl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#res-download-btn').click(),
      ]);
      await dl.saveAs(outPdf);
      await verifyOutputPdf(outPdf, tmpDir, 'header-footer');
    }

    // 4. Visual PDF Editor
    {
      const outPdf = path.join(tmpDir, 'editor.pdf');
      await page.goto('/');
      await page.locator('.quick-nav [data-tool="edit"]').click();
      await page.locator('#ed-drop-card input[type="file"]').setInputFiles(blankPdf);

      const pageWrap = page.locator('.editor-page-wrap[data-page="1"]');
      await expect(pageWrap.locator('.editor-overlay-canvas')).toBeVisible();
      const pageBox = await pageWrap.boundingBox();
      expect(pageBox).not.toBeNull();

      await page.locator('[data-ed-tool="text"]').click();
      await page.mouse.click(pageBox.x + 80, pageBox.y + 80);

      const textEditor = pageWrap.locator('.ed-obj-text-editor');
      await expect(textEditor).toHaveAttribute('contenteditable', 'true');
      await page.keyboard.insertText(SAMPLE);
      await page.keyboard.press('Escape');

      const [dl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#ed-apply-btn').click(),
      ]);
      await dl.saveAs(outPdf);

      const warningToasts = page.locator('.toast').filter({ hasText: /not supported/i });
      await expect(warningToasts).toHaveCount(1, { timeout: 15000 });
      await expect(warningToasts.first()).toContainText('😀');
      await expect(warningToasts.first()).not.toContainText('→');
      await expect(warningToasts.first()).not.toContainText('✓');
      await expect(warningToasts.first()).not.toContainText('€');

      await verifyOutputPdf(outPdf, tmpDir, 'editor');
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
