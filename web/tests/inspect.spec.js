import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('inspect reports encrypted=true for locked files and populates real page sizes', async ({ page, request }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-inspect-'));
  const multiSizePdf = path.join(tmpDir, 'multisize.pdf');
  const lockedPdf = path.join(tmpDir, 'locked.pdf');

  try {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p1 = doc.addPage([612, 792]);
    p1.drawText('Letter page', { x: 40, y: 740, size: 16, font });
    const p2 = doc.addPage([400, 600]);
    p2.drawText('Custom page', { x: 40, y: 540, size: 16, font });
    const plainBytes = await doc.save();
    await fs.writeFile(multiSizePdf, plainBytes);

    const encResp = await request.post('/api/encrypt', {
      multipart: {
        file: {
          name: 'multisize.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from(plainBytes),
        },
        userPassword: 'InspectLockPassword',
        ownerPassword: 'InspectOwnerPassword',
      },
    });
    expect(encResp.ok()).toBe(true);
    const lockedBytes = await encResp.body();
    await fs.writeFile(lockedPdf, lockedBytes);

    // 1. Direct API check for locked PDF without password
    const apiLocked = await request.post('/api/inspect', {
      multipart: {
        file: {
          name: 'locked.pdf',
          mimeType: 'application/pdf',
          buffer: lockedBytes,
        },
      },
    });
    expect(apiLocked.ok()).toBe(true);
    const lockedJson = await apiLocked.json();
    expect(lockedJson.encrypted).toBe(true);

    // 2. UI verification: Inspect & Repair PDF on multi-size PDF displays both page sizes
    await page.goto('/');
    await page.locator('[data-tool-id="repair-inspect"]').click();
    await page.locator('#ri-drop input[type="file"]').setInputFiles(multiSizePdf);

    await expect(page.locator('#ws-body')).toContainText('612.0 × 792.0 pt');
    await expect(page.locator('#ws-body')).toContainText('400.0 × 600.0 pt');

    // 3. UI verification: Inspect & Repair PDF on locked PDF displays Encrypted: Yes
    await page.locator('#ri-new').click();
    await page.locator('#ri-drop input[type="file"]').setInputFiles(lockedPdf);

    const encryptedCard = page.locator('.info-stat', { hasText: 'Encrypted' });
    await expect(encryptedCard.locator('.info-stat-value')).toHaveText('Yes');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
