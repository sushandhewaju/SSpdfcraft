import { test, expect } from '@playwright/test';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('Form builder creates Text (Nepali), Checkbox, Radio group, and Dropdown (Nepali), enforces unique names, preserves & fills existing radio/dropdown, and supports undo/delete/duplicate/nudge', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-forms-'));
  const inputPdf = path.join(tmpDir, 'existing-form.pdf');
  const outputPdf = path.join(tmpDir, 'built-form.pdf');

  try {
    // Create input PDF with existing RadioGroup and Dropdown fields
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const p1 = doc.addPage([595, 842]);
    p1.drawText('Form Builder Test Document', { x: 40, y: 800, size: 18, font });

    const inForm = doc.getForm();
    const exRadio = inForm.createRadioGroup('existing_radio');
    exRadio.addOptionToPage('Yes', p1, { x: 40, y: 740, width: 16, height: 16 });
    exRadio.addOptionToPage('No', p1, { x: 100, y: 740, width: 16, height: 16 });
    exRadio.select('No');

    const exDrop = inForm.createDropdown('existing_dropdown');
    exDrop.addOptions(['Draft', 'Final']);
    exDrop.select('Draft');
    exDrop.addToPage(p1, { x: 200, y: 736, width: 140, height: 24 });

    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);
    await expect(page.locator('.editor-page-wrap[data-page="1"]')).toBeVisible({ timeout: 15_000 });

    // 1. Existing fill panel supports Radio and Dropdown
    await expect(page.locator('#ed-form-panel')).toBeVisible();
    await page.locator('#ed-form-panel input[type="radio"][data-fill-field="existing_radio"][value="Yes"]').check();
    await page.locator('#ed-form-panel select[data-fill-field="existing_dropdown"]').selectOption('Final');

    const p1Canvas = page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas');
    const p1Box = await p1Canvas.boundingBox();

    // 2. Place a Text Field with Nepali + English default value
    await page.locator('[data-ed-tool="form"]').click();
    await page.locator('#p-form-kind').selectOption('text');
    await page.mouse.move(p1Box.x + 50, p1Box.y + 180);
    await page.mouse.down();
    await page.mouse.move(p1Box.x + 250, p1Box.y + 214, { steps: 4 });
    await page.mouse.up();

    await expect(page.locator('[data-obj-type="form"][data-field-kind="text"]')).toHaveCount(1);
    await page.locator('#p-form-name').fill('nepali_applicant');
    await page.locator('#p-form-default').fill('नेपाल Nepal');

    // Test Arrow-key nudge on the placed text field
    await page.locator('#p-form-default').evaluate((el) => el.blur());
    const textFieldEl = page.locator('[data-obj-type="form"][data-field-kind="text"]').first();
    const beforeLeft = parseFloat(await textFieldEl.evaluate((el) => el.style.left));
    await page.keyboard.press('ArrowRight');
    const afterLeft = parseFloat(await textFieldEl.evaluate((el) => el.style.left));
    expect(afterLeft).toBeGreaterThan(beforeLeft);

    // Test Duplicate -> auto-generates unique name -> Undo -> Redo -> Delete
    await page.keyboard.press('Control+d');
    await expect(page.locator('[data-obj-type="form"][data-field-kind="text"]')).toHaveCount(2);
    const dupName = await page.locator('#p-form-name').inputValue();
    expect(dupName).not.toBe('nepali_applicant');
    await page.locator('#ed-undo-btn').click();
    await expect(page.locator('[data-obj-type="form"][data-field-kind="text"]')).toHaveCount(1);
    await page.locator('#ed-redo-btn').click();
    await expect(page.locator('[data-obj-type="form"][data-field-kind="text"]')).toHaveCount(2);
    await page.locator('[data-obj-type="form"][data-field-kind="text"]').nth(1).click();
    await page.keyboard.press('Delete');
    await expect(page.locator('[data-obj-type="form"][data-field-kind="text"]')).toHaveCount(1);

    // 3. Place a Checkbox (checked by default)
    await page.locator('[data-ed-tool="form"]').click();
    await page.locator('#p-form-kind').selectOption('checkbox');
    await page.mouse.click(p1Box.x + 65, p1Box.y + 250);
    await expect(page.locator('[data-obj-type="form"][data-field-kind="checkbox"]')).toHaveCount(1);
    await page.locator('#p-form-name').fill('agree_terms');
    await page.locator('#p-form-checked').check();

    // Test duplicate/empty name rejection (blocks save with clear message)
    await page.locator('#p-form-name').fill('');
    await expect(page.locator('#p-form-error')).toContainText(/cannot be empty/i);
    await page.locator('#p-form-name').fill('nepali_applicant');
    await expect(page.locator('#p-form-error')).toContainText(/duplicate field name/i);
    await page.locator('#p-form-name').fill('existing_dropdown');
    await expect(page.locator('#p-form-error')).toContainText(/already exists/i);
    await page.locator('#ed-apply-btn').click();
    await expect(page.locator('#p-form-error')).toBeVisible();
    // Restore valid unique name
    await page.locator('#p-form-name').fill('agree_terms');
    await expect(page.locator('#p-form-error')).toBeHidden();

    // 4. Place a 2-option Radio Group sharing group name "delivery_mode"
    await page.locator('[data-ed-tool="form"]').click();
    await page.locator('#p-form-kind').selectOption('radio');
    await page.locator('#p-form-group-default').fill('delivery_mode');
    await page.mouse.click(p1Box.x + 65, p1Box.y + 300);
    await page.locator('#p-form-radio-val').fill('Express');
    await page.locator('#p-form-checked').check();

    await page.locator('[data-ed-tool="form"]').click();
    await page.locator('#p-form-kind').selectOption('radio');
    await page.mouse.click(p1Box.x + 140, p1Box.y + 300);
    await page.locator('#p-form-radio-val').fill('Standard');
    await expect(page.locator('[data-obj-type="form"][data-field-kind="radio"]')).toHaveCount(2);

    // 5. Place a Dropdown with Nepali + English options
    await page.locator('[data-ed-tool="form"]').click();
    await page.locator('#p-form-kind').selectOption('dropdown');
    await page.mouse.move(p1Box.x + 50, p1Box.y + 350);
    await page.mouse.down();
    await page.mouse.move(p1Box.x + 250, p1Box.y + 382, { steps: 4 });
    await page.mouse.up();
    await page.locator('#p-form-name').fill('city_select');
    await page.locator('#p-form-options').fill('काठमाडौं, पोखरा, Kathmandu');
    await page.locator('#p-form-default').fill('काठमाडौं');

    // Save & download
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await download.saveAs(outputPdf);
    const outBytes = await fs.readFile(outputPdf);

    // Reopen saved PDF with pdf-lib and assert types, names, options, values, and positions
    const outDoc = await PDFDocument.load(outBytes);
    const outForm = outDoc.getForm();
    const fieldNames = outForm.getFields().map((f) => f.getName()).sort();
    expect(fieldNames).toEqual([
      'agree_terms',
      'city_select',
      'delivery_mode',
      'existing_dropdown',
      'existing_radio',
      'nepali_applicant',
    ]);

    // Existing fields survived & updated
    expect(outForm.getRadioGroup('existing_radio').getSelected()).toBe('Yes');
    expect(outForm.getDropdown('existing_dropdown').getSelected()).toEqual(['Final']);

    // New Text field (Nepali + English)
    const tf = outForm.getTextField('nepali_applicant');
    expect(tf.getText()).toBe('नेपाल Nepal');
    const tfRect = tf.acroField.getWidgets()[0].getRectangle();
    expect(tfRect.width).toBeGreaterThan(100);
    expect(tfRect.height).toBeGreaterThan(15);

    // New Checkbox
    const cb = outForm.getCheckBox('agree_terms');
    expect(cb.isChecked()).toBe(true);
    expect(cb.acroField.getWidgets()).toHaveLength(1);

    // New Radio Group (2 widgets sharing one group)
    const rg = outForm.getRadioGroup('delivery_mode');
    expect(rg.getOptions().sort()).toEqual(['Express', 'Standard']);
    expect(rg.getSelected()).toBe('Express');
    expect(rg.acroField.getWidgets()).toHaveLength(2);

    // New Dropdown (Nepali + English)
    const dd = outForm.getDropdown('city_select');
    expect(dd.getOptions()).toEqual(['काठमाडौं', 'पोखरा', 'Kathmandu']);
    expect(dd.getSelected()).toEqual(['काठमाडौं']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Merge renames duplicate form field names across merged PDFs and reports it', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-forms-merge-'));
  const pdf1 = path.join(tmpDir, 'form1.pdf');
  const pdf2 = path.join(tmpDir, 'form2.pdf');
  const mergedPdf = path.join(tmpDir, 'merged-forms.pdf');

  try {
    for (const [filePath, val] of [[pdf1, 'Alice'], [pdf2, 'Bob']]) {
      const doc = await PDFDocument.create();
      const p = doc.addPage([500, 700]);
      const tf = doc.getForm().createTextField('full_name');
      tf.setText(val);
      tf.addToPage(p, { x: 40, y: 600, width: 200, height: 26 });
      await fs.writeFile(filePath, await doc.save());
    }

    await page.goto('/');
    await page.locator('[data-tool-id="merge"]').click();
    await page.locator('#merge-drop-area input[type="file"]').setInputFiles([pdf1, pdf2]);
    await page.locator('#merge-run-btn').click();
    await expect(page.locator('#res-download-btn')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('.result-stats')).toContainText(/renamed 1 duplicate form field/i);

    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#res-download-btn').click(),
    ]);
    await dl.saveAs(mergedPdf);

    const mergedDoc = await PDFDocument.load(await fs.readFile(mergedPdf));
    const names = mergedDoc.getForm().getFields().map((f) => f.getName()).sort();
    expect(names).toEqual(['full_name', 'full_name_2']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Form builder works on a locked PDF via the shared password loader', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-forms-lock-'));
  const plainPdf = path.join(tmpDir, 'plain.pdf');
  const lockedPdf = path.join(tmpDir, 'locked.pdf');
  const outputPdf = path.join(tmpDir, 'locked-built.pdf');

  try {
    const doc = await PDFDocument.create();
    const p = doc.addPage([500, 700]);
    const tf = doc.getForm().createTextField('locked_existing');
    tf.setText('Initial');
    tf.addToPage(p, { x: 40, y: 600, width: 180, height: 24 });
    await fs.writeFile(plainPdf, await doc.save());

    const fd = new FormData();
    fd.append('file', new Blob([await fs.readFile(plainPdf)], { type: 'application/pdf' }), 'plain.pdf');
    fd.append('userPassword', 'formpass');
    fd.append('ownerPassword', 'ownerpass');
    const resp = await fetch('http://127.0.0.1:8787/api/encrypt', { method: 'POST', body: fd });
    expect(resp.ok).toBe(true);
    await fs.writeFile(lockedPdf, Buffer.from(await resp.arrayBuffer()));

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(lockedPdf);

    await expect(page.locator('#pdf-pw-input')).toBeVisible({ timeout: 10_000 });
    await page.locator('#pdf-pw-input').fill('formpass');
    await page.locator('#pdf-pw-submit').click();

    await expect(page.locator('#ed-form-panel')).toBeVisible({ timeout: 15_000 });
    await page.locator('[data-ed-tool="form"]').click();
    await page.locator('#p-form-kind').selectOption('checkbox');
    const p1Box = await page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas').boundingBox();
    await page.mouse.click(p1Box.x + 80, p1Box.y + 200);

    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await dl.saveAs(outputPdf);

    const outDoc = await PDFDocument.load(await fs.readFile(outputPdf));
    const names = outDoc.getForm().getFields().map((f) => f.getName()).sort();
    expect(names).toEqual(['checkbox_1', 'locked_existing']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
