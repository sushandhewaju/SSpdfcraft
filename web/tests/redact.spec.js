import { test, expect } from '@playwright/test';
import { PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const SECRET = 'SECRET_REDACT_TOKEN_84729';
const PUBLIC_TEXT = 'PUBLIC_PAGE_TWO_VISIBLE';

async function createPdfWithSecretAndBookmarks(filePath) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  const page1 = doc.addPage([500, 700]);
  page1.drawText(`Confidential: ${SECRET}`, { x: 40, y: 640, size: 18, font });

  // Place a clickable /Link directly over the confidential text (top area of page 1)
  const secretLinkRef = doc.context.register(
    doc.context.obj({
      Type: PDFName.of('Annot'),
      Subtype: PDFName.of('Link'),
      Rect: [35, 625, 420, 665],
      Border: [0, 0, 0],
      A: {
        Type: PDFName.of('Action'),
        S: PDFName.of('URI'),
        URI: PDFString.of(`https://secret.example.com/${SECRET}`),
      },
    })
  );
  page1.node.set(PDFName.of('Annots'), doc.context.obj([secretLinkRef]));

  // Place an AcroForm text field containing the secret directly under the redacted area
  const form = doc.getForm();
  const secretField = form.createTextField('secret_field');
  secretField.setText(`Field ${SECRET}`);
  secretField.addToPage(page1, { x: 40, y: 615, width: 220, height: 24 });

  const page2 = doc.addPage([500, 700]);
  page2.drawText(PUBLIC_TEXT, { x: 40, y: 640, size: 18, font });

  // Repeat the secret in metadata
  doc.setTitle(`Title ${SECRET}`);
  doc.setAuthor(`Author ${SECRET}`);
  doc.setSubject(`Subject ${SECRET}`);
  doc.setKeywords([SECRET]);

  // Repeat the secret in a PDF bookmark (/Outlines)
  const outlineItemRef = doc.context.nextRef();
  const outlinesRef = doc.context.nextRef();
  const outlineItem = doc.context.obj({
    Title: PDFString.of(`Bookmark ${SECRET}`),
    Parent: outlinesRef,
    Dest: [page1.ref, PDFName.of('Fit')],
  });
  const outlines = doc.context.obj({
    Type: PDFName.of('Outlines'),
    First: outlineItemRef,
    Last: outlineItemRef,
    Count: 1,
  });
  doc.context.assign(outlineItemRef, outlineItem);
  doc.context.assign(outlinesRef, outlines);
  doc.catalog.set(PDFName.of('Outlines'), outlinesRef);

  const bytes = await doc.save();
  await fs.writeFile(filePath, bytes);
}

/**
 * Extracts and decompresses every stream in a PDF file (via both pdf-lib indirect
 * objects and a raw stream..endstream scan) and returns all searchable text chunks.
 */
async function collectAllDecompressedStreamsAndObjects(pdfBytes) {
  const chunks = [];
  const rawBuf = Buffer.from(pdfBytes);
  chunks.push(rawBuf.toString('latin1'));
  // Also check UTF-16BE decoded text (both even and 1-byte-shifted alignments)
  for (const offset of [0, 1]) {
    const usable = rawBuf.length - offset;
    const evenLen = usable - (usable % 2);
    if (evenLen > 0) {
      chunks.push(Buffer.from(rawBuf.subarray(offset, offset + evenLen)).swap16().toString('utf16le'));
    }
  }

  // 1. Decompress every PDFRawStream via pdf-lib's object table
  const doc = await PDFDocument.load(pdfBytes, { ignoreEncryption: true });
  let streamCount = 0;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    chunks.push(obj.toString());
    if (obj && typeof obj.getContents === 'function') {
      streamCount++;
      const raw = Buffer.from(obj.getContents());
      chunks.push(raw.toString('latin1'));
      for (const inflate of [zlib.inflateSync, zlib.inflateRawSync]) {
        try {
          const inflated = inflate(raw);
          chunks.push(inflated.toString('latin1'));
          chunks.push(inflated.toString('utf8'));
          break;
        } catch {
          // Not deflate-compressed (e.g. raw or PNG IDAT inside image XObject)
        }
      }
    }
  }

  // 2. Also scan raw `stream ... endstream` byte slices directly
  const buf = Buffer.from(pdfBytes);
  const startMarker = Buffer.from('stream');
  const endMarker = Buffer.from('endstream');
  let pos = 0;
  while (pos < buf.length) {
    const sIdx = buf.indexOf(startMarker, pos);
    if (sIdx === -1) break;
    let dataStart = sIdx + startMarker.length;
    if (buf[dataStart] === 0x0d && buf[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buf[dataStart] === 0x0a || buf[dataStart] === 0x0d) dataStart += 1;
    const eIdx = buf.indexOf(endMarker, dataStart);
    if (eIdx === -1) break;
    const slice = buf.subarray(dataStart, eIdx);
    chunks.push(slice.toString('latin1'));
    for (const inflate of [zlib.inflateSync, zlib.inflateRawSync]) {
      try {
        const inflated = inflate(slice);
        chunks.push(inflated.toString('latin1'));
        chunks.push(inflated.toString('utf8'));
        break;
      } catch {
        // Not deflate-compressed
      }
    }
    pos = eIdx + endMarker.length;
  }

  return { doc, streamCount, chunks };
}

async function extractPdfTextByPage(bytes) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
  const texts = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    texts.push(content.items.map((item) => item.str).join(' '));
  }
  await pdf.destroy();
  return texts;
}

test('redact permanently removes secret string from all streams, metadata, and bookmarks', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-redact-'));
  const inputPdf = path.join(tmpDir, 'sensitive.pdf');
  const outputPdf = path.join(tmpDir, 'redacted-output.pdf');

  try {
    await createPdfWithSecretAndBookmarks(inputPdf);

    // Sanity check: the secret IS present in the input PDF before redaction
    const inAudit = await collectAllDecompressedStreamsAndObjects(await fs.readFile(inputPdf));
    expect(inAudit.chunks.some((c) => c.includes(SECRET))).toBe(true);

    await page.goto('/');
    await page.locator('.quick-nav [data-tool="edit"]').click();

    const dropInput = page.locator('#ed-drop-card input[type="file"]');
    await dropInput.setInputFiles(inputPdf);

    const page1Canvas = page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas');
    await expect(page1Canvas).toBeVisible();

    // Verify Whiteout is clearly labeled as cover-only
    const whiteoutBtn = page.locator('[data-ed-tool="whiteout"]');
    await expect(whiteoutBtn).toContainText('Cover');
    await whiteoutBtn.click();
    await expect(page.locator('#ed-propbar')).toContainText(/cover-only/i);

    // Switch to separate Redact tool and verify exact pre-save warning wording
    const redactBtn = page.locator('[data-ed-tool="redact"]');
    await expect(redactBtn).toBeVisible();
    await redactBtn.click();
    await expect(page.locator('#p-redact-warning')).toHaveText(
      'Redacted pages become images; all text on those pages will no longer be selectable.'
    );

    // Drag a redaction box covering the secret text near the top of page 1
    const box = await page1Canvas.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box.x + 20, box.y + 30);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 20, box.y + 120, { steps: 5 });
    await page.mouse.up();

    await expect(page.locator('.editor-page-wrap[data-page="1"] [data-obj-type="redact"]')).toHaveCount(1);

    // Save & download the redacted PDF
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await download.saveAs(outputPdf);

    // Post-save modal informs user and offers a button to run OCR on the result
    await expect(page.locator('#ps-redact-note')).toContainText(/selectable text/i);
    const ocrBtn = page.locator('#ps-ocr-btn');
    await expect(ocrBtn).toBeVisible();
    await expect(ocrBtn).toContainText(/OCR/i);

    // Reopen the saved output PDF and decompress every stream to assert SECRET appears nowhere
    const outBytes = await fs.readFile(outputPdf);
    const { doc: outDoc, streamCount, chunks } = await collectAllDecompressedStreamsAndObjects(outBytes);
    expect(streamCount).toBeGreaterThan(0);
    expect(outDoc.getPageCount()).toBe(2);

    for (const chunk of chunks) {
      expect(chunk).not.toContain(SECRET);
    }

    // Metadata and bookmarks must be stripped
    expect(outDoc.getTitle() || '').toBe('');
    expect(outDoc.getAuthor() || '').toBe('');
    expect(outDoc.getSubject() || '').toBe('');
    expect(outDoc.getKeywords() || '').toBe('');
    expect(outDoc.catalog.get(PDFName.of('Outlines'))).toBeUndefined();

    // Text extraction: page 1 has no secret text, page 2 still preserves its selectable text
    const pageTexts = await extractPdfTextByPage(outBytes);
    expect(pageTexts).toHaveLength(2);
    expect(pageTexts[0]).not.toContain(SECRET);
    expect(pageTexts[1]).toContain(PUBLIC_TEXT);

    // Link and form field under the redacted area on page 1 must be removed in the output PDF
    const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(outBytes) }).promise;
    const p1Annots = await (await pdf.getPage(1)).getAnnotations();
    await pdf.destroy();
    expect(p1Annots.filter((a) => a.subtype === 'Link')).toHaveLength(0);
    expect(p1Annots.filter((a) => a.subtype === 'Widget')).toHaveLength(0);
    expect(outDoc.getForm().getFields().map((f) => f.getName())).not.toContain('secret_field');

    // Clicking "Run OCR on Result" chains directly into the OCR tool with the redacted PDF loaded
    await ocrBtn.click();
    await expect(page.locator('#ocr-run')).toBeVisible({ timeout: 10_000 });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
