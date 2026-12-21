import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const PASSWORD = 'OpenSesame42';
const DOC_TEXT = 'LOCKED_DOC_PRESERVED_TEXT_7741';

async function createLockedPdf(request, filePath) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([500, 700]);
  page.drawText(DOC_TEXT, { x: 40, y: 620, size: 18, font });
  doc.setTitle('Original Locked Title');
  const plainBytes = await doc.save();

  const resp = await request.post('/api/encrypt', {
    multipart: {
      file: {
        name: 'plain.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from(plainBytes),
      },
      userPassword: PASSWORD,
      ownerPassword: 'OwnerSecret99',
      allowPrint: 'true',
      allowCopy: 'false',
      allowModify: 'false',
    },
  });
  expect(resp.ok()).toBe(true);
  const encryptedBytes = await resp.body();

  // Confirm the fixture really is encrypted (pdf-lib without ignoreEncryption must reject it)
  await expect(PDFDocument.load(encryptedBytes)).rejects.toThrow(/encrypt/i);

  await fs.writeFile(filePath, encryptedBytes);
}

async function extractAllText(bytes) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
  let all = '';
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    all += content.items.map((item) => item.str).join(' ') + '\n';
  }
  await pdf.destroy();
  return all;
}

async function unlockViaModal(page, password) {
  await expect(page.locator('#pdf-pw-form')).toBeVisible();
  await expect(page.locator('#pdf-pw-unlocked-warning')).toContainText(/unlocked/i);
  await page.locator('#pdf-pw-input').fill(password);
  await page.locator('#pdf-pw-submit').click();
  await expect(page.locator('#pdf-pw-form')).toHaveCount(0);
}

test('metadata, watermark, and rotate work on a locked PDF and each output opens and keeps its text', async ({ page, request }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-locked-'));
  const lockedPdf = path.join(tmpDir, 'locked.pdf');
  const metaOut = path.join(tmpDir, 'metadata-out.pdf');
  const wmOut = path.join(tmpDir, 'watermark-out.pdf');
  const rotOut = path.join(tmpDir, 'rotate-out.pdf');

  try {
    await createLockedPdf(request, lockedPdf);

    // 1. METADATA on locked PDF (also verify wrong-password feedback before valid unlock)
    await page.goto('/');
    await page.locator('[data-tool-id="metadata"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(lockedPdf);

    await expect(page.locator('#pdf-pw-form')).toBeVisible();
    await page.locator('#pdf-pw-input').fill('wrong-password');
    await page.locator('#pdf-pw-submit').click();
    await expect(page.locator('#pdf-pw-error')).toBeVisible();

    await unlockViaModal(page, PASSWORD);

    await expect(page.locator('#md-title')).toBeVisible();
    await page.locator('#md-title').fill('Updated Locked Title');
    await page.locator('#md-save').click();

    const [metaDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await metaDownload.saveAs(metaOut);

    const metaBytes = await fs.readFile(metaOut);
    const metaDoc = await PDFDocument.load(metaBytes);
    expect(metaDoc.getPageCount()).toBe(1);
    expect(metaDoc.getTitle()).toBe('Updated Locked Title');
    expect(await extractAllText(metaBytes)).toContain(DOC_TEXT);

    // 2. WATERMARK on locked PDF
    await page.locator('#brand-home-btn').click();
    await page.locator('[data-tool-id="watermark"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(lockedPdf);
    await unlockViaModal(page, PASSWORD);

    await page.locator('#wm-text').fill('WATERMARK_OK');
    await page.locator('#wm-run').click();

    const [wmDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await wmDownload.saveAs(wmOut);

    const wmBytes = await fs.readFile(wmOut);
    const wmDoc = await PDFDocument.load(wmBytes);
    expect(wmDoc.getPageCount()).toBe(1);
    const wmText = await extractAllText(wmBytes);
    expect(wmText).toContain(DOC_TEXT);
    expect(wmText).toContain('WATERMARK_OK');

    // 3. ROTATE on locked PDF — first verify cancel shows a clear message (not silent failure)
    await page.locator('#brand-home-btn').click();
    await page.locator('[data-tool-id="rotate"]').click();
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(lockedPdf);
    await expect(page.locator('#pdf-pw-form')).toBeVisible();
    await page.locator('#pdf-pw-cancel').click();
    await expect(page.locator('#sp-error-banner')).toContainText(/password/i);

    // Now upload and unlock properly, rotate +90 CW, save, and verify output
    await page.locator('#sp-single-drop input[type="file"]').setInputFiles(lockedPdf);
    await unlockViaModal(page, PASSWORD);

    await expect(page.locator('#rot-all-cw')).toBeVisible();
    await page.locator('#rot-all-cw').click();
    await page.locator('#rot-save').click();

    const [rotDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await rotDownload.saveAs(rotOut);

    const rotBytes = await fs.readFile(rotOut);
    const rotDoc = await PDFDocument.load(rotBytes);
    expect(rotDoc.getPageCount()).toBe(1);
    expect(rotDoc.getPage(0).getRotation().angle).toBe(90);
    expect(await extractAllText(rotBytes)).toContain(DOC_TEXT);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
