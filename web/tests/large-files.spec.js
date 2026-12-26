import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

async function buildManyPagePdf(pageCount) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i++) {
    const page = doc.addPage([595, 842]);
    page.drawText(`Large-file test page ${i} of ${pageCount}`, {
      x: 48,
      y: 760,
      size: 14,
      font,
    });
  }
  return Buffer.from(await doc.save());
}

test.describe('Large files hardening & home page claims', () => {
  test('home page tool count agrees everywhere and claims are accurate', async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.tool-card').first()).toBeVisible();

    const cardCount = await page.locator('.tool-card').count();
    expect(cardCount).toBeGreaterThanOrEqual(29);

    const searchPlaceholder = await page.locator('#global-search').getAttribute('placeholder');
    expect(searchPlaceholder).toContain(`Search ${cardCount} tools`);

    const allTabText = await page.locator('.cat-tab[data-cat="all"]').textContent();
    expect(allTabText).toContain(`All Tools (${cardCount})`);

    const heroText = (await page.locator('.hero').textContent()) || '';
    expect(heroText.toLowerCase()).toContain('offline');
    expect(heroText.toLowerCase()).toContain('no uploads');
    expect(heroText.toLowerCase()).not.toContain('file size ceilings');
    expect(heroText.toLowerCase()).not.toContain('zero limits');
    expect(heroText.toLowerCase()).not.toContain('unlimited');
  });

  test('warns above page limit, respects Cancel, and mid-run Cancel stops work', async ({ page }) => {
    const pdfBytes = await buildManyPagePdf(105);

    await page.goto('/');
    await page.locator('.tool-card[data-tool-id="pdf-to-images"]').click();
    await expect(page.locator('#p2i-drop')).toBeVisible();

    // Upload 105-page PDF -> large file warning modal must appear
    await page.locator('#ws-body input[type="file"]').setInputFiles({
      name: 'many-pages.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBytes,
    });

    const modal = page.locator('#large-file-modal');
    await expect(modal).toBeVisible({ timeout: 10000 });
    const msg = (await page.locator('#lf-message').textContent()) || '';
    expect(msg).toMatch(/This file is about \d+ MB \/ 105 pages; this tool may be slow or run out of memory\. Continue\?/);

    // Clicking Cancel should abort opening and stay on dropzone
    await page.locator('#lf-cancel').click();
    await expect(modal).toBeHidden();
    await expect(page.locator('#p2i-drop')).toBeVisible();

    // Upload again and click Continue
    await page.locator('#ws-body input[type="file"]').setInputFiles({
      name: 'many-pages.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBytes,
    });
    await expect(modal).toBeVisible({ timeout: 10000 });
    await page.locator('#lf-continue').click();
    await expect(modal).toBeHidden();
    await expect(page.locator('#p2i-run')).toBeVisible({ timeout: 10000 });

    // Start rendering all 105 pages at 150 DPI, then cancel mid-run
    await page.locator('#p2i-run').click();
    const cancelBtn = page.locator('#p2i-output .progress-cancel-btn');
    await expect(cancelBtn).toBeVisible({ timeout: 5000 });

    // Wait until at least 1 page has been rendered so cancellation interrupts active work
    await expect(page.locator('#p2i-gallery .thumb-card').first()).toBeVisible({ timeout: 10000 });
    await cancelBtn.click();

    // Progress UI must clear and work must actually stop before finishing all 105 pages
    await expect(page.locator('#p2i-output .progress-wrap')).toHaveCount(0, { timeout: 10000 });
    await expect(page.locator('#res-download-btn')).toHaveCount(0);

    const countAtStop = await page.locator('#p2i-gallery .thumb-card').count();
    expect(countAtStop).toBeGreaterThanOrEqual(1);
    expect(countAtStop).toBeLessThan(105);

    // Wait briefly and verify no further cards are added after cancel
    await page.waitForTimeout(500);
    const countAfterWait = await page.locator('#p2i-gallery .thumb-card').count();
    expect(countAfterWait).toBe(countAtStop);
  });
});
