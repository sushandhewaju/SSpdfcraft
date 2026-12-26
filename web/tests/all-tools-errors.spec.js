import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';

const RIGHT_PW = 'CorrectPass!99';
const WRONG_PW = 'WrongPass123';

async function buildSamplePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 2; i++) {
    const page = doc.addPage([612, 792]);
    page.drawText(`SSpdfcraft error-handling test page ${i}`, {
      x: 50,
      y: 720,
      size: 16,
      font,
    });
  }
  return Buffer.from(await doc.save());
}

async function assertNoEndlessSpinner(page) {
  await expect(page.locator('.progress-wrap')).toHaveCount(0, { timeout: 10000 });
  await expect(page.locator('#main-content')).not.toContainText(
    /Loading and comparing documents…|Validating & inspecting PDF structure…|Opening PDF…|Loading pages…/,
    { timeout: 10000 }
  );
}

async function assertWrongPasswordVisibleWithoutScrolling(page) {
  const modal = page.locator('#pdf-pw-modal');
  await expect(modal).toBeVisible({ timeout: 5000 });
  await page.locator('#pdf-pw-input').fill(WRONG_PW);
  await page.locator('#pdf-pw-submit').click();

  const errEl = page.locator('#pdf-pw-error');
  await expect(errEl).toBeVisible({ timeout: 5000 });
  const errText = ((await errEl.textContent()) || '').trim();
  expect(errText.length).toBeGreaterThan(5);
  expect(errText).toMatch(/incorrect|password|unlock/i);

  const layout = await page.evaluate(() => {
    const m = document.getElementById('pdf-pw-modal');
    const e = document.getElementById('pdf-pw-error');
    const mr = m.getBoundingClientRect();
    const er = e.getBoundingClientRect();
    return {
      scrollHeight: m.scrollHeight,
      clientHeight: m.clientHeight,
      scrollTop: m.scrollTop,
      errTop: er.top,
      errBottom: er.bottom,
      modalTop: mr.top,
      modalBottom: mr.bottom,
      vh: window.innerHeight,
    };
  });
  expect(layout.scrollHeight, 'password modal must not require scrolling').toBeLessThanOrEqual(layout.clientHeight + 1);
  expect(layout.errTop).toBeGreaterThanOrEqual(layout.modalTop - 1);
  expect(layout.errBottom).toBeLessThanOrEqual(layout.modalBottom + 1);
  expect(layout.errBottom).toBeLessThanOrEqual(layout.vh);

  // Retry in the same dialog with the right password
  await page.locator('#pdf-pw-input').fill(RIGHT_PW);
  await page.locator('#pdf-pw-submit').click();
  await expect(modal).toHaveCount(0, { timeout: 10000 });
}

test('every tool handles empty, truncated, text-as-pdf, wrong-password, and right-password inputs cleanly', async ({ page, request }) => {
  test.setTimeout(180_000);

  const validPdf = await buildSamplePdf();
  const zeroBytePdf = Buffer.alloc(0);
  const truncatedPdf = validPdf.subarray(0, 80);
  const textAsPdf = Buffer.from('Hello, this is plain text, not a valid PDF document.\n');

  const encResp = await request.post('/api/encrypt', {
    multipart: {
      file: { name: 'sample.pdf', mimeType: 'application/pdf', buffer: validPdf },
      userPassword: RIGHT_PW,
      ownerPassword: 'OwnerPass!99',
    },
  });
  expect(encResp.ok()).toBe(true);
  const encryptedPdf = await encResp.body();

  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text();
      const locUrl = msg.location()?.url || '';
      // Chromium automatically logs a console error for any 4xx fetch response;
      // intentional wrong-password probes against /api/decrypt legitimately return HTTP 422.
      if (text.includes('422 (Unprocessable Entity)') && locUrl.includes('/api/decrypt')) {
        return;
      }
      consoleErrors.push(`${text} (${locUrl})`);
    }
  });

  await page.goto('/');
  await expect(page.locator('.tool-card').first()).toBeVisible();

  const toolIds = await page.locator('.tool-card').evaluateAll((els) =>
    els.map((el) => el.dataset.toolId).filter(Boolean)
  );
  expect(toolIds.length).toBe(29);

  const badInputs = [
    { label: 'zero-byte', name: 'empty.pdf', buffer: zeroBytePdf },
    { label: 'truncated', name: 'truncated.pdf', buffer: truncatedPdf },
    { label: 'text-as-pdf', name: 'not-a-pdf.pdf', buffer: textAsPdf },
  ];

  const openToolFromHome = async (id) => {
    const backdrop = page.locator('.modal-backdrop');
    if (await backdrop.count()) {
      await page.keyboard.press('Escape');
      if (await backdrop.count()) {
        await backdrop.locator('button:has-text("Cancel"), .icon-btn').first().click().catch(() => {});
      }
      await expect(backdrop).toHaveCount(0, { timeout: 5000 });
    }
    await page.locator('#brand-home-btn').click();
    await expect(page.locator(`.tool-card[data-tool-id="${id}"]`)).toBeVisible();
    await page.locator(`.tool-card[data-tool-id="${id}"]`).click();
  };

  for (const toolId of toolIds) {
    await openToolFromHome(toolId);

    // 1. Non-PDF tools: images-to-pdf and html-to-pdf
    if (toolId === 'images-to-pdf') {
      for (const bad of [...badInputs, { label: 'encrypted-pdf', name: 'locked.pdf', buffer: encryptedPdf }]) {
        await page.locator('#i2p-drop input[type="file"]').setInputFiles({
          name: bad.name,
          mimeType: 'application/pdf',
          buffer: bad.buffer,
        });
        await expect(page.locator('#sp-error-banner'), `${toolId} (${bad.label})`).toBeVisible({ timeout: 5000 });
        await expect(page.locator('#i2p-grid .thumb-card')).toHaveCount(0);
        await expect(page.locator('#res-download-btn')).toHaveCount(0);
        await assertNoEndlessSpinner(page);
      }
      continue;
    }

    if (toolId === 'html-to-pdf') {
      for (const bad of [
        { label: 'zero-byte', name: 'empty.pdf', buffer: zeroBytePdf },
        { label: 'truncated', name: 'truncated.pdf', buffer: truncatedPdf },
        { label: 'encrypted-pdf', name: 'locked.pdf', buffer: encryptedPdf },
      ]) {
        await page.locator('#h2p-file').setInputFiles({
          name: bad.name,
          mimeType: 'application/pdf',
          buffer: bad.buffer,
        });
        await expect(page.locator('#sp-error-banner'), `${toolId} (${bad.label})`).toBeVisible({ timeout: 5000 });
        await assertNoEndlessSpinner(page);
      }
      // Plain text renamed .pdf is readable text in HTML/Markdown to PDF and produces a valid PDF
      await page.locator('#h2p-file').setInputFiles({
        name: 'not-a-pdf.pdf',
        mimeType: 'text/plain',
        buffer: textAsPdf,
      });
      await expect(page.locator('#sp-error-banner')).toHaveCount(0);
      await page.locator('#h2p-run').click();
      await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 10000 });
      await assertNoEndlessSpinner(page);
      continue;
    }

    // 2. Special PDF tool: Unlock / Decrypt PDF
    if (toolId === 'unlock') {
      for (const bad of badInputs) {
        await page.locator('#ul-drop input[type="file"]').setInputFiles({
          name: bad.name,
          mimeType: 'application/pdf',
          buffer: bad.buffer,
        });
        await expect(page.locator('#sp-error-banner'), `${toolId} (${bad.label})`).toBeVisible({ timeout: 5000 });
        await expect(page.locator('#res-download-btn')).toHaveCount(0);
        await assertNoEndlessSpinner(page);
      }
      await page.locator('#ul-drop input[type="file"]').setInputFiles({
        name: 'locked.pdf',
        mimeType: 'application/pdf',
        buffer: encryptedPdf,
      });
      await expect(page.locator('#ul-pw')).toBeVisible({ timeout: 5000 });
      await page.locator('#ul-pw').fill(WRONG_PW);
      await page.locator('#ul-run').click();
      await expect(page.locator('#ul-error')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#ul-error')).toContainText(/incorrect|password/i);
      await expect(page.locator('#res-download-btn')).toHaveCount(0);
      await assertNoEndlessSpinner(page);

      // Retry with right password
      await page.locator('#ul-pw').fill(RIGHT_PW);
      await page.locator('#ul-run').click();
      await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 10000 });
      const [ulDl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#res-download-btn').click(),
      ]);
      const ulStream = await ulDl.createReadStream();
      const ulChunks = [];
      for await (const ch of ulStream) ulChunks.push(ch);
      const ulBytes = Buffer.concat(ulChunks);
      expect(ulBytes.length).toBeGreaterThan(200);
      const ulDoc = await PDFDocument.load(ulBytes);
      expect(ulDoc.getPageCount()).toBe(2);
      await assertNoEndlessSpinner(page);
      continue;
    }

    // 3. Special PDF tool: Inspect & Repair PDF
    if (toolId === 'repair-inspect') {
      // Zero-byte and text-as-pdf rejected cleanly with error banner
      for (const bad of [badInputs[0], badInputs[2]]) {
        await page.locator('#ri-drop input[type="file"]').setInputFiles({
          name: bad.name,
          mimeType: 'application/pdf',
          buffer: bad.buffer,
        });
        await expect(page.locator('#sp-error-banner'), `${toolId} (${bad.label})`).toBeVisible({ timeout: 5000 });
        await assertNoEndlessSpinner(page);
      }
      // Truncated PDF shows validation error cleanly
      await page.locator('#ri-drop input[type="file"]').setInputFiles({
        name: 'truncated.pdf',
        mimeType: 'application/pdf',
        buffer: truncatedPdf,
      });
      await expect(page.locator('#ri-validation-err')).toBeVisible({ timeout: 5000 });
      await assertNoEndlessSpinner(page);

      // Encrypted PDF: shows Encrypted: Yes + password form; wrong pw shows error; right pw succeeds
      await page.locator('#ri-new').click();
      await page.locator('#ri-drop input[type="file"]').setInputFiles({
        name: 'locked.pdf',
        mimeType: 'application/pdf',
        buffer: encryptedPdf,
      });
      await expect(page.locator('#ri-pw-form')).toBeVisible({ timeout: 5000 });
      await page.locator('#ri-pw-input').fill(WRONG_PW);
      await page.locator('#ri-pw-submit').click();
      await expect(page.locator('#ri-validation-err')).toBeVisible({ timeout: 5000 });
      await expect(page.locator('#ri-validation-err')).toContainText(/incorrect|password/i);

      await page.locator('#ri-pw-input').fill(RIGHT_PW);
      await page.locator('#ri-pw-submit').click();
      await expect(page.locator('#ws-body')).toContainText('Valid PDF Structure', { timeout: 5000 });
      await expect(page.locator('#ws-body')).toContainText('612.0 × 792.0 pt');
      await assertNoEndlessSpinner(page);
      continue;
    }

    // 4. All remaining 25 PDF tools using shared preparePdfBytes loader
    const fileInputSelector =
      toolId === 'edit' || toolId === 'sign'
        ? '#ed-drop-card input[type="file"]'
        : toolId === 'alternate-mix'
          ? '#mix-drop-a input[type="file"]'
          : toolId === 'compare'
            ? '#cmp-drop-a input[type="file"]'
            : '#ws-body input[type="file"]';

    for (const bad of badInputs) {
      await page.locator(fileInputSelector).first().setInputFiles({
        name: bad.name,
        mimeType: 'application/pdf',
        buffer: bad.buffer,
      });
      await expect(page.locator('#sp-error-banner'), `${toolId} (${bad.label})`).toBeVisible({ timeout: 8000 });
      const errText = ((await page.locator('#sp-error-banner').textContent()) || '').trim();
      expect(errText.length, `${toolId} (${bad.label}) error text`).toBeGreaterThan(10);
      await expect(page.locator('#res-download-btn')).toHaveCount(0);
      await assertNoEndlessSpinner(page);
    }

    // Encrypted PDF: wrong password (visible in modal without scroll) -> retry with right password -> succeeds
    await page.locator(fileInputSelector).first().setInputFiles({
      name: 'locked.pdf',
      mimeType: 'application/pdf',
      buffer: encryptedPdf,
    });
    await assertWrongPasswordVisibleWithoutScrolling(page);

    // Assert the tool opened/accepted the unlocked PDF cleanly
    if (toolId === 'edit' || toolId === 'sign') {
      await expect(page.locator('.editor-page-wrap[data-page="1"]')).toBeVisible({ timeout: 10000 });
    } else if (toolId === 'merge') {
      await expect(page.locator('#merge-list .file-item')).toHaveCount(1, { timeout: 5000 });
    } else if (toolId === 'alternate-mix') {
      await expect(page.locator('#mix-info-a')).toContainText('locked.pdf', { timeout: 5000 });
    } else if (toolId === 'compare') {
      await expect(page.locator('#cmp-label-a')).toContainText('locked.pdf', { timeout: 5000 });
    } else if (toolId === 'pdf-to-text') {
      await expect(page.locator('#p2t-area')).toContainText('SSpdfcraft error-handling test page 1', { timeout: 10000 });
    } else if (toolId === 'extract-images') {
      await expect(page.locator('#ei-new')).toBeVisible({ timeout: 10000 });
    } else if (toolId === 'nup') {
      // Extra N-up check: only server-accepted layouts offered (no 3 per page), and execution works!
      const nupValues = await page.locator('#nup-n option').evaluateAll((opts) => opts.map((o) => Number(o.value)));
      expect(nupValues).not.toContain(3);
      expect(nupValues).toEqual([2, 4, 6, 9, 16]);
      await page.locator('#nup-run').click();
      await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 10000 });
      const [nupDl] = await Promise.all([
        page.waitForEvent('download'),
        page.locator('#res-download-btn').click(),
      ]);
      const nupStream = await nupDl.createReadStream();
      const nupChunks = [];
      for await (const ch of nupStream) nupChunks.push(ch);
      const nupBytes = Buffer.concat(nupChunks);
      expect(nupBytes.length).toBeGreaterThan(200);
      const nupDoc = await PDFDocument.load(nupBytes);
      expect(nupDoc.getPageCount()).toBe(1);
    } else {
      // Single-PDF tools show workspace controls (not the dropzone)
      await expect(page.locator('#sp-error-banner')).toHaveCount(0);
      await expect(page.locator('#ws-body .workspace-card')).toBeVisible({ timeout: 10000 });
    }

    await assertNoEndlessSpinner(page);
  }

  // Verify /api/nup explicitly rejects n=3 with a readable error
  const badNup = await request.post('/api/nup', {
    multipart: {
      file: { name: 'sample.pdf', mimeType: 'application/pdf', buffer: validPdf },
      n: '3',
    },
  });
  expect(badNup.status()).toBe(422);
  const badNupJson = await badNup.json();
  expect(badNupJson.error).toMatch(/unsupported n-up value 3/i);

  expect(pageErrors, `Uncaught page errors: ${pageErrors.join('; ')}`).toEqual([]);
  expect(consoleErrors, `Console errors: ${consoleErrors.join('; ')}`).toEqual([]);
});
