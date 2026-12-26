import { test, expect } from '@playwright/test';
import { PDFDict, PDFDocument, PDFName, PDFRawStream, StandardFonts } from 'pdf-lib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const execFileAsync = promisify(execFile);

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

    // 3. Place a Checkbox (checked by default) without re-clicking the Form button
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

    // 4. Place a 2-option Radio Group sharing group name "delivery_mode" without re-clicking Form
    await page.locator('#p-form-kind').selectOption('radio');
    await page.locator('#p-form-group-default').fill('delivery_mode');
    await page.mouse.click(p1Box.x + 65, p1Box.y + 300);
    await page.locator('#p-form-radio-val').fill('Express');
    await page.locator('#p-form-checked').check();
    await page.keyboard.press('Escape');

    await page.mouse.click(p1Box.x + 140, p1Box.y + 300);
    await page.locator('#p-form-radio-val').fill('Standard');
    await expect(page.locator('[data-obj-type="form"][data-field-kind="radio"]')).toHaveCount(2);

    // 5. Place a Dropdown with Nepali + English options without re-clicking Form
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

test('Form builder works on a locked PDF via the shared password loader', async ({ page, baseURL }) => {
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
    const resp = await fetch(`${baseURL}/api/encrypt`, { method: 'POST', body: fd });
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

test('Form fields with mixed Nepali+English, Café 5€, and → ✓ 😀 render with per-run fonts, zero GID 0, and full pdftotext', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-forms-mixed-'));
  const inputPdf = path.join(tmpDir, 'blank.pdf');
  const outputPdf = path.join(tmpDir, 'mixed-forms.pdf');

  try {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

    const canvas = page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas');
    await expect(canvas).toBeVisible({ timeout: 15_000 });
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();

    // 1. Text field with "नेपाल Sushan"
    await page.locator('[data-ed-tool="form"]').click();
    await page.locator('#p-form-kind').selectOption('text');
    await page.mouse.move(box.x + 50, box.y + 60);
    await page.mouse.down();
    await page.mouse.move(box.x + 280, box.y + 92, { steps: 4 });
    await page.mouse.up();
    await page.locator('#p-form-name').fill('mixed_text');
    await page.locator('#p-form-name').dispatchEvent('change');
    await page.locator('#p-form-default').fill('नेपाल Sushan');
    await page.locator('#p-form-default').dispatchEvent('change');

    // 2. Text field with "Café 5€" (without re-clicking Form)
    await page.mouse.move(box.x + 50, box.y + 120);
    await page.mouse.down();
    await page.mouse.move(box.x + 280, box.y + 152, { steps: 4 });
    await page.mouse.up();
    await page.locator('#p-form-name').fill('euro_text');
    await page.locator('#p-form-name').dispatchEvent('change');
    await page.locator('#p-form-default').fill('Café 5€');
    await page.locator('#p-form-default').dispatchEvent('change');

    // 3. Text field with "→ ✓ 😀" (without re-clicking Form)
    await page.mouse.move(box.x + 50, box.y + 180);
    await page.mouse.down();
    await page.mouse.move(box.x + 280, box.y + 212, { steps: 4 });
    await page.mouse.up();
    await page.locator('#p-form-name').fill('sym_text');
    await page.locator('#p-form-name').dispatchEvent('change');
    await page.locator('#p-form-default').fill('→ ✓ 😀');
    await page.locator('#p-form-default').dispatchEvent('change');

    // 4. Dropdown with mixed Nepali + English options and default (without re-clicking Form)
    await page.locator('#p-form-kind').selectOption('dropdown');
    await page.mouse.move(box.x + 50, box.y + 240);
    await page.mouse.down();
    await page.mouse.move(box.x + 280, box.y + 272, { steps: 4 });
    await page.mouse.up();
    await page.locator('#p-form-name').fill('mixed_dd');
    await page.locator('#p-form-name').dispatchEvent('change');
    await page.locator('#p-form-options').fill('नेपाल Sushan, Pokhara पोखरा');
    await page.locator('#p-form-options').dispatchEvent('change');
    await page.locator('#p-form-default').fill('नेपाल Sushan');
    await page.locator('#p-form-default').dispatchEvent('change');

    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await dl.saveAs(outputPdf);

    // Expect unsupported-char warning toast for 😀 (not for →, ✓, or €)
    const warnToast = page.locator('.toast').filter({ hasText: /not supported/i }).first();
    await expect(warnToast).toBeVisible({ timeout: 10_000 });
    await expect(warnToast).toContainText('😀');
    await expect(warnToast).not.toContainText('→');
    await expect(warnToast).not.toContainText('✓');
    await expect(warnToast).not.toContainText('€');

    // Reopen with pdf-lib: verify /V values are intact & editable and /DR /Font has both Noto fonts
    const outBytes = await fs.readFile(outputPdf);
    const outDoc = await PDFDocument.load(outBytes);
    const outForm = outDoc.getForm();
    expect(outForm.getTextField('mixed_text').getText()).toBe('नेपाल Sushan');
    expect(outForm.getTextField('euro_text').getText()).toBe('Café 5€');
    expect(outForm.getTextField('sym_text').getText()).toBe('→ ✓ 😀');
    expect(outForm.getDropdown('mixed_dd').getSelected()).toEqual(['नेपाल Sushan']);

    const dr = outDoc.context.lookupMaybe(outForm.acroForm.dict.get(PDFName.of('DR')), PDFDict);
    expect(dr).toBeDefined();
    const drFonts = outDoc.context.lookupMaybe(dr.get(PDFName.of('Font')), PDFDict);
    expect(drFonts).toBeDefined();
    const drFontNames = Array.from(drFonts.keys()).map((k) => k.decodeText());
    expect(drFontNames.some((n) => n.includes('NotoSans-Regular'))).toBe(true);
    expect(drFontNames.some((n) => n.includes('NotoSansDevanagari'))).toBe(true);

    // Inspect every widget's /AP /N stream: assert ZERO .notdef (0000) glyph IDs
    for (const fieldName of ['mixed_text', 'euro_text', 'sym_text', 'mixed_dd']) {
      const f = outForm.getField(fieldName);
      for (const w of f.acroField.getWidgets()) {
        const ap = outDoc.context.lookupMaybe(w.dict.get(PDFName.of('AP')), PDFDict);
        expect(ap, `${fieldName} should have /AP`).toBeDefined();
        const nStream = outDoc.context.lookup(ap.get(PDFName.of('N')));
        expect(nStream instanceof PDFRawStream, `${fieldName} /AP /N should be a stream`).toBe(true);
        let raw = Buffer.from(nStream.contents);
        const filter = nStream.dict.get(PDFName.of('Filter'));
        if (filter && filter.toString() === '/FlateDecode') {
          raw = zlib.inflateSync(raw);
        }
        const text = raw.toString('latin1');
        const btBlocks = text.match(/BT[\s\S]*?ET/g) || [];
        expect(btBlocks.length, `${fieldName} /AP /N should draw text`).toBeGreaterThan(0);
        for (const block of btBlocks) {
          const hexMatches = block.match(/<([0-9A-Fa-f]+)>/g) || [];
          for (const hm of hexMatches) {
            const hex = hm.slice(1, -1);
            if (hex.length >= 4 && hex.length % 4 === 0) {
              for (let i = 0; i < hex.length; i += 4) {
                expect(hex.slice(i, i + 4), `${fieldName} emitted .notdef GID 0000`).not.toBe('0000');
              }
            }
          }
        }
      }
    }

    // Verify pdftotext extracts all supported strings cleanly
    const { stdout: extracted } = await execFileAsync('pdftotext', [outputPdf, '-']);
    expect(extracted).toContain('नेपाल Sushan');
    expect(extracted).toContain('Café 5€');
    expect(extracted).toContain('→ ✓');
    expect(extracted).not.toContain('😀');

    // Render with pdftoppm and verify non-empty PNG output
    const pngBase = path.join(tmpDir, 'mixed-forms');
    await execFileAsync('pdftoppm', ['-png', '-r', '150', '-singlefile', outputPdf, pngBase]);
    const stat = await fs.stat(`${pngBase}.png`);
    expect(stat.size).toBeGreaterThan(2000);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Form tool keeps field-type picker visible, places text, checkbox, two radios, and dropdown in a row with multi-line deduplicated options', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-forms-row-'));
  const inputPdf = path.join(tmpDir, 'blank.pdf');
  const outputPdf = path.join(tmpDir, 'row-forms.pdf');

  try {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

    const canvas = page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas');
    await expect(canvas).toBeVisible({ timeout: 15_000 });
    const box = await canvas.boundingBox();
    expect(box).not.toBeNull();

    // Click Form tool ONCE
    await page.locator('[data-ed-tool="form"]').click();
    const kindPicker = page.locator('#p-form-kind');
    await expect(kindPicker).toBeVisible();

    // 1. Text field
    await kindPicker.selectOption('text');
    await page.mouse.move(box.x + 40, box.y + 70);
    await page.mouse.down();
    await page.mouse.move(box.x + 220, box.y + 100, { steps: 3 });
    await page.mouse.up();
    await expect(page.locator('[data-obj-type="form"][data-field-kind="text"]')).toHaveCount(1);
    await page.locator('#p-form-name').fill('applicant_name');
    await page.locator('#p-form-default').fill('Sushan');

    // Picker stays visible while text field is selected; changing it only affects NEXT placement
    await expect(kindPicker).toBeVisible();
    await kindPicker.selectOption('checkbox');
    await expect(page.locator('[data-obj-type="form"][data-field-kind="text"]')).toHaveCount(1);

    // 2. Checkbox (without re-clicking Form)
    await canvas.click({ position: { x: 60, y: 160 } });
    await expect(page.locator('[data-obj-type="form"][data-field-kind="checkbox"]')).toHaveCount(1);
    await page.locator('#p-form-name').fill('confirm_box');
    await page.locator('#p-form-checked').check();

    // 3. Two Radios in a row (without re-clicking Form)
    await expect(kindPicker).toBeVisible();
    await kindPicker.selectOption('radio');
    await page.locator('#p-form-group-default').fill('contact_pref');
    await canvas.click({ position: { x: 60, y: 230 } });
    await page.locator('#p-form-radio-val').fill('Email');
    await page.locator('#p-form-checked').check();
    await page.keyboard.press('Escape');

    await canvas.click({ position: { x: 160, y: 230 } });
    await page.locator('#p-form-radio-val').fill('Phone');
    await expect(page.locator('[data-obj-type="form"][data-field-kind="radio"]')).toHaveCount(2);

    // 4. Dropdown with multi-line options (plus blanks, whitespace, and duplicates)
    await expect(kindPicker).toBeVisible();
    await kindPicker.selectOption('dropdown');
    const ddBox = await canvas.boundingBox();
    await page.mouse.move(ddBox.x + 40, ddBox.y + 300);
    await page.mouse.down();
    await page.mouse.move(ddBox.x + 240, ddBox.y + 332, { steps: 3 });
    await page.mouse.up();
    await page.locator('#p-form-name').fill('province_dd');

    const optsTextarea = page.locator('textarea#p-form-options');
    await expect(optsTextarea).toBeVisible();
    await expect(page.locator('.prop-hint')).toContainText(/line/i);
    await optsTextarea.fill('  Bagmati  \n\nGandaki\nBagmati\nLumbini, Gandaki\n  ');
    await page.locator('#p-form-default').fill('Gandaki');

    const [dl] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ed-apply-btn').click(),
    ]);
    await dl.saveAs(outputPdf);

    const outDoc = await PDFDocument.load(await fs.readFile(outputPdf));
    const form = outDoc.getForm();
    expect(form.getTextField('applicant_name').getText()).toBe('Sushan');
    expect(form.getCheckBox('confirm_box').isChecked()).toBe(true);
    expect(form.getRadioGroup('contact_pref').getOptions()).toEqual(['Email', 'Phone']);
    expect(form.getRadioGroup('contact_pref').getSelected()).toBe('Email');
    const dd = form.getDropdown('province_dd');
    expect(dd.getOptions()).toEqual(['Bagmati', 'Gandaki', 'Lumbini']);
    expect(dd.getSelected()).toEqual(['Gandaki']);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Form tool keeps properties bar fixed height so page canvas top does not move when placing, selecting, and deselecting fields', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-forms-nojump-'));
  const inputPdf = path.join(tmpDir, 'blank.pdf');

  try {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

    const canvas = page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas');
    await expect(canvas).toBeVisible({ timeout: 15_000 });

    const getCanvasTop = async () => (await canvas.boundingBox()).y;
    const baseTop = await getCanvasTop();
    const baseBarH = (await page.locator('#ed-propbar').boundingBox()).height;

    const assertNoJump = async (stepLabel) => {
      const top = await getCanvasTop();
      const barH = (await page.locator('#ed-propbar').boundingBox()).height;
      expect(Math.abs(top - baseTop), `${stepLabel}: canvas top moved (${baseTop} -> ${top})`).toBeLessThanOrEqual(1);
      expect(Math.abs(barH - baseBarH), `${stepLabel}: propbar height changed (${baseBarH} -> ${barH})`).toBeLessThanOrEqual(1);
    };

    // 1. Switch to Form tool
    await page.locator('[data-ed-tool="form"]').click();
    await expect(page.locator('#p-form-kind')).toBeVisible();
    await assertNoJump('activate Form tool');

    // 2. Place a Text field (floating properties panel appears beside it)
    const b1 = await canvas.boundingBox();
    await page.mouse.move(b1.x + 50, b1.y + 80);
    await page.mouse.down();
    await page.mouse.move(b1.x + 230, b1.y + 110, { steps: 3 });
    await page.mouse.up();
    await expect(page.locator('#ed-form-popover')).toBeVisible();
    await assertNoJump('after placing text field');

    // 3. Switch Next Field to Dropdown and place a Dropdown (multi-line options textarea in popover)
    await page.locator('#p-form-kind').selectOption('dropdown');
    await assertNoJump('switch Next Field to dropdown');
    await page.mouse.move(b1.x + 50, b1.y + 220);
    await page.mouse.down();
    await page.mouse.move(b1.x + 230, b1.y + 252, { steps: 3 });
    await page.mouse.up();
    await expect(page.locator('textarea#p-form-options')).toBeVisible();
    await assertNoJump('after placing dropdown field');

    // 4. Select the first (text) field again
    await page.locator('[data-obj-type="form"][data-field-kind="text"]').first().click();
    await expect(page.locator('#p-form-default')).toBeVisible();
    await assertNoJump('re-selecting text field');

    // 5. Deselect via popover close button
    await page.locator('#p-form-pop-close').click();
    await expect(page.locator('#ed-form-popover')).toBeHidden();
    await assertNoJump('after deselecting field');

    // 6. Switch across other tools (Text, Link, Redact, Select)
    for (const t of ['text', 'link', 'redact', 'select']) {
      await page.locator(`[data-ed-tool="${t}"]`).click();
      await assertNoJump(`switch to ${t} tool`);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Form popover (#ed-form-popover) never covers right-edge field, repositions on zoom/scroll/resize, and closes on Esc, tool switch, and empty-page click', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-forms-popover-'));
  const inputPdf = path.join(tmpDir, 'two-pages.pdf');

  try {
    const doc = await PDFDocument.create();
    doc.addPage([595, 842]);
    doc.addPage([595, 842]);
    await fs.writeFile(inputPdf, await doc.save());

    await page.setViewportSize({ width: 1024, height: 768 });
    await page.goto('/');
    await page.locator('[data-tool-id="edit"]').click();
    await page.locator('#ed-drop-card input[type="file"]').setInputFiles(inputPdf);

    const canvas = page.locator('.editor-page-wrap[data-page="1"] .editor-overlay-canvas');
    await expect(canvas).toBeVisible({ timeout: 15_000 });
    const cBox = await canvas.boundingBox();
    expect(cBox).not.toBeNull();

    const popover = page.locator('#ed-form-popover');
    const assertNoOverlap = (a, b, label) => {
      const separated =
        a.x + a.width <= b.x + 1 ||
        b.x + b.width <= a.x + 1 ||
        a.y + a.height <= b.y + 1 ||
        b.y + b.height <= a.y + 1;
      expect(separated, `${label}: popover ${JSON.stringify(a)} overlaps field ${JSON.stringify(b)}`).toBe(true);
    };

    // Place a Text field right against the page's right edge (no room on the right -> must flip to the left)
    await page.locator('[data-ed-tool="form"]').click();
    await page.locator('#p-form-kind').selectOption('text');
    await page.mouse.move(cBox.x + cBox.width - 170, cBox.y + 140);
    await page.mouse.down();
    await page.mouse.move(cBox.x + cBox.width - 12, cBox.y + 174, { steps: 4 });
    await page.mouse.up();

    const fieldEl = page.locator('[data-obj-type="form"][data-field-kind="text"]').first();
    await expect(popover).toBeVisible();

    const fieldBox1 = await fieldEl.boundingBox();
    const popBox1 = await popover.boundingBox();
    assertNoOverlap(popBox1, fieldBox1, 'right-edge initial');
    // Must flip to the left of the right-edge field
    expect(popBox1.x + popBox1.width).toBeLessThanOrEqual(fieldBox1.x + 1);

    // Zoom in twice and verify popover repositions beside the zoomed field without overlapping
    await page.locator('#ed-zoom-in').click();
    await page.locator('#ed-zoom-in').click();
    await page.waitForTimeout(150);
    const fieldBoxZoom = await fieldEl.boundingBox();
    const popBoxZoom = await popover.boundingBox();
    assertNoOverlap(popBoxZoom, fieldBoxZoom, 'after zoom in');
    expect(Math.abs(popBoxZoom.x - popBox1.x) + Math.abs(popBoxZoom.y - popBox1.y)).toBeGreaterThan(2);

    // Scroll stage vertically and verify popover follows the scrolled field without overlapping
    await page.evaluate(() => {
      const st = document.getElementById('ed-stage');
      st.scrollTop += 120;
    });
    await page.waitForTimeout(150);
    const fieldBoxScroll = await fieldEl.boundingBox();
    const popBoxScroll = await popover.boundingBox();
    assertNoOverlap(popBoxScroll, fieldBoxScroll, 'after scroll');
    expect(Math.abs(popBoxScroll.y - popBoxZoom.y)).toBeGreaterThan(20);

    // Resize window narrow so neither right nor left fits -> must place below the field without overlapping
    await page.setViewportSize({ width: 360, height: 800 });
    await expect.poll(async () => {
      const fb = await fieldEl.boundingBox();
      const pb = await popover.boundingBox();
      return Boolean(fb && pb && pb.y >= fb.y + fb.height - 1);
    }, { timeout: 5000 }).toBe(true);
    const fieldBoxNarrow = await fieldEl.boundingBox();
    const popBoxNarrow = await popover.boundingBox();
    assertNoOverlap(popBoxNarrow, fieldBoxNarrow, 'after narrow resize');
    expect(popBoxNarrow.y).toBeGreaterThanOrEqual(fieldBoxNarrow.y + fieldBoxNarrow.height - 1);

    // Restore desktop size and test all close triggers
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.waitForTimeout(150);

    // 1. Close on Esc (even when focused inside an input in the popover)
    await page.locator('#p-form-name').focus();
    await page.keyboard.press('Escape');
    await expect(popover).toBeHidden();

    // 2. Re-select field, then switch to a different tool -> popover closes
    await fieldEl.click();
    await expect(popover).toBeVisible();
    await page.locator('[data-ed-tool="text"]').click();
    await expect(popover).toBeHidden();

    // 3. Switch to Select, click field to reopen popover, then click empty page -> popover closes
    await page.locator('[data-ed-tool="select"]').click();
    await fieldEl.click();
    await expect(popover).toBeVisible();
    const wrapBox = await page.locator('.editor-page-wrap[data-page="1"]').boundingBox();
    await page.mouse.click(wrapBox.x + 30, wrapBox.y + 30);
    await expect(popover).toBeHidden();

    // 4. Close via the "×" button still works
    await fieldEl.click();
    await expect(popover).toBeVisible();
    await page.locator('#p-form-pop-close').click();
    await expect(popover).toBeHidden();
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});




