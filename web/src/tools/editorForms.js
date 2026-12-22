import {
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDropdown,
  PDFHexString,
  PDFName,
  PDFRadioGroup,
  PDFRef,
  PDFString,
  PDFTextField,
} from 'pdf-lib';
import { getFontSet } from '../utils/pdfFonts.js';
import { viewportPxRectToPdfRect } from './editorFind.js';
import { rectsIntersect } from './editorLinks.js';

const DEVANAGARI_RE = /[\u0900-\u097F]/;

function hasDevanagari(str) {
  return DEVANAGARI_RE.test(String(str ?? ''));
}

/**
 * Parses dropdown options from comma- or newline-separated user text.
 */
export function parseDropdownOptions(raw) {
  return String(raw ?? '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Extracts existing AcroForm fields (Text, CheckBox, RadioGroup, Dropdown) for the fill panel.
 * Uses `instanceof` rather than `constructor.name` so minified production builds detect types reliably.
 */
export function extractExistingFormFields(pdfLibDoc) {
  try {
    const form = pdfLibDoc.getForm();
    return form.getFields().map((f) => {
      const name = f.getName();
      if (f instanceof PDFCheckBox) {
        return { name, type: 'PDFCheckBox', value: f.isChecked() };
      }
      if (f instanceof PDFTextField) {
        return { name, type: 'PDFTextField', value: f.getText() || '' };
      }
      if (f instanceof PDFRadioGroup) {
        return {
          name,
          type: 'PDFRadioGroup',
          options: f.getOptions(),
          value: f.getSelected() || '',
        };
      }
      if (f instanceof PDFDropdown) {
        const sel = f.getSelected();
        return {
          name,
          type: 'PDFDropdown',
          options: f.getOptions(),
          value: Array.isArray(sel) && sel.length > 0 ? sel[0] : '',
        };
      }
      return { name, type: 'Other', value: '' };
    });
  } catch {
    return [];
  }
}

/**
 * Generates a unique field name that does not collide with existing PDF form fields
 * or placed form-builder objects.
 */
export function generateUniqueFieldName(prefix, formObjects, existingFieldNames = new Set()) {
  const used = new Set(existingFieldNames);
  for (const obj of formObjects) {
    const n = (obj.fieldName || '').trim();
    if (n) used.add(n);
  }
  let idx = 1;
  while (used.has(`${prefix}_${idx}`)) {
    idx++;
  }
  return `${prefix}_${idx}`;
}

/**
 * Generates a unique option value within a radio group.
 */
export function generateUniqueRadioOption(groupName, formObjects) {
  const used = new Set();
  for (const obj of formObjects) {
    if (obj.fieldKind === 'radio' && (obj.fieldName || '').trim() === groupName.trim()) {
      const v = (obj.radioValue || '').trim();
      if (v) used.add(v);
    }
  }
  let idx = 1;
  while (used.has(`Option ${idx}`)) {
    idx++;
  }
  return `Option ${idx}`;
}

/**
 * Validates all placed form-builder objects:
 * - Rejects empty field names.
 * - Rejects duplicate names across existing PDF fields and newly placed fields,
 *   except for radio buttons that deliberately share a group name.
 * - Requires each radio button in a group to have a unique non-empty option value.
 * - Requires dropdowns to have at least one option.
 */
export function validateFormFieldObjects(formObjects, existingFieldNames = new Set()) {
  const seenNonRadio = new Map(); // name -> obj
  const radioGroups = new Map(); // groupName -> Map<optionVal, obj>

  for (const obj of formObjects) {
    const name = (obj.fieldName || '').trim();
    if (!name) {
      return {
        ok: false,
        error: `Page ${obj.page} form field: field name cannot be empty.`,
        obj,
      };
    }

    if (existingFieldNames.has(name)) {
      return {
        ok: false,
        error: `Page ${obj.page}: field name "${name}" already exists in this PDF. Choose a unique name.`,
        obj,
      };
    }

    if (obj.fieldKind === 'radio') {
      if (seenNonRadio.has(name)) {
        return {
          ok: false,
          error: `Page ${obj.page}: radio group name "${name}" conflicts with another field of the same name.`,
          obj,
        };
      }
      const optVal = (obj.radioValue || '').trim();
      if (!optVal) {
        return {
          ok: false,
          error: `Page ${obj.page}: radio button in group "${name}" must have a non-empty option value.`,
          obj,
        };
      }
      if (!radioGroups.has(name)) radioGroups.set(name, new Map());
      const groupOpts = radioGroups.get(name);
      if (groupOpts.has(optVal)) {
        return {
          ok: false,
          error: `Page ${obj.page}: duplicate option "${optVal}" in radio group "${name}".`,
          obj,
        };
      }
      groupOpts.set(optVal, obj);
    } else {
      if (seenNonRadio.has(name) || radioGroups.has(name)) {
        return {
          ok: false,
          error: `Page ${obj.page}: duplicate field name "${name}". Field names must be unique.`,
          obj,
        };
      }
      seenNonRadio.set(name, obj);

      if (obj.fieldKind === 'dropdown') {
        const opts = parseDropdownOptions(obj.optionsText);
        if (opts.length === 0) {
          return {
            ok: false,
            error: `Page ${obj.page}: dropdown "${name}" must have at least one option.`,
            obj,
          };
        }
      }
    }
  }

  return { ok: true };
}

/**
 * Applies edits to existing form fields and creates newly placed form-builder
 * fields on `outDoc` using the shared Unicode font helper (`getFontSet`).
 * Strips any field intersecting a redacted area.
 */
export async function applyFormFieldsToPdfDoc({
  outDoc,
  pdfJsDoc,
  formObjects,
  existingFormFields,
  formValues,
  redactedPages,
  redactionsByPage,
}) {
  const hasRedactions = redactedPages.size > 0;

  // Filter out newly placed form fields that fall under a redacted area
  const survivingFormObjects = formObjects.filter((obj) => {
    const pageRedacts = redactionsByPage.get(obj.page) || [];
    return !pageRedacts.some((r) => rectsIntersect(obj, r));
  });

  const needsFont =
    survivingFormObjects.some((o) => o.fieldKind === 'text' || o.fieldKind === 'dropdown') ||
    (!hasRedactions &&
      existingFormFields.some(
        (f) => f.type === 'PDFTextField' || f.type === 'PDFDropdown'
      ));

  const fontSet = needsFont ? await getFontSet(outDoc, { bold: false }) : null;

  // 1. Apply edits to existing AcroForm fields (when not stripped by redaction)
  if (!hasRedactions && existingFormFields.length > 0) {
    try {
      const form = outDoc.getForm();
      for (const f of existingFormFields) {
        const val = formValues[f.name];
        if (f.type === 'PDFCheckBox') {
          const cb = form.getCheckBox(f.name);
          if (val) cb.check();
          else cb.uncheck();
          cb.defaultUpdateAppearances();
        } else if (f.type === 'PDFTextField') {
          const tf = form.getTextField(f.name);
          const textVal = String(val ?? '');
          tf.setText(textVal);
          if (fontSet) {
            const font = hasDevanagari(textVal) ? fontSet.devanagari.pdfFont : fontSet.latin.pdfFont;
            tf.updateAppearances(font);
          }
        } else if (f.type === 'PDFRadioGroup') {
          const rg = form.getRadioGroup(f.name);
          if (val && f.options?.includes(val)) {
            rg.select(val);
          } else if (!val) {
            rg.clear();
          }
          rg.defaultUpdateAppearances();
        } else if (f.type === 'PDFDropdown') {
          const dd = form.getDropdown(f.name);
          if (val && f.options?.includes(val)) {
            dd.select(val);
            if (fontSet) {
              const font = hasDevanagari(val) ? fontSet.devanagari.pdfFont : fontSet.latin.pdfFont;
              dd.updateAppearances(font);
            }
          } else if (!val) {
            dd.clear();
          }
        }
      }
    } catch (err) {
      console.warn('Form field write warning:', err);
    }
  }

  if (survivingFormObjects.length === 0) return;

  // Cache pdf.js viewports per page for rotated/CropBox coordinate mapping
  const viewportCache = new Map();
  const getViewport = async (pageNum) => {
    if (viewportCache.has(pageNum)) return viewportCache.get(pageNum);
    const pdfPage = await pdfJsDoc.getPage(pageNum);
    const vp = pdfPage.getViewport({ scale: 1 });
    pdfPage.cleanup();
    viewportCache.set(pageNum, vp);
    return vp;
  };

  const toPdfBox = async (obj, outPage) => {
    if (redactedPages.has(obj.page)) {
      const { height: pageH } = outPage.getSize();
      return {
        x: obj.x,
        y: pageH - (obj.y + obj.h),
        width: obj.w,
        height: obj.h,
      };
    }
    const vp = await getViewport(obj.page);
    const [x1, y1, x2, y2] = viewportPxRectToPdfRect(vp, obj);
    return {
      x: x1,
      y: y1,
      width: Math.max(4, x2 - x1),
      height: Math.max(4, y2 - y1),
    };
  };

  const form = outDoc.getForm();
  const pages = outDoc.getPages();

  // Group radio buttons by group name
  const radioGroups = new Map();
  const nonRadioObjs = [];
  for (const obj of survivingFormObjects) {
    if (obj.fieldKind === 'radio') {
      const gName = obj.fieldName.trim();
      if (!radioGroups.has(gName)) radioGroups.set(gName, []);
      radioGroups.get(gName).push(obj);
    } else {
      nonRadioObjs.push(obj);
    }
  }

  // 2. Create Text, CheckBox, and Dropdown fields
  for (const obj of nonRadioObjs) {
    const outPage = pages[obj.page - 1];
    if (!outPage) continue;
    const name = obj.fieldName.trim();
    const box = await toPdfBox(obj, outPage);

    if (obj.fieldKind === 'text') {
      const tf = form.createTextField(name);
      if (obj.multiline) tf.enableMultiline();
      if (obj.required) tf.enableRequired();
      if (obj.readOnly) tf.enableReadOnly();
      const defaultVal = String(obj.defaultValue ?? '');
      const font = hasDevanagari(defaultVal)
        ? fontSet.devanagari.pdfFont
        : fontSet.latin.pdfFont;
      if (defaultVal) tf.setText(defaultVal);
      tf.addToPage(outPage, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        font,
        borderWidth: 1,
      });
      if (obj.fontSize && Number(obj.fontSize) > 0) {
        tf.setFontSize(Number(obj.fontSize));
      }
      tf.updateAppearances(font);
    } else if (obj.fieldKind === 'checkbox') {
      const cb = form.createCheckBox(name);
      if (obj.required) cb.enableRequired();
      if (obj.readOnly) cb.enableReadOnly();
      cb.addToPage(outPage, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        borderWidth: 1,
      });
      if (obj.checked) cb.check();
      cb.defaultUpdateAppearances();
    } else if (obj.fieldKind === 'dropdown') {
      const dd = form.createDropdown(name);
      const opts = parseDropdownOptions(obj.optionsText);
      dd.addOptions(opts);
      const defVal = String(obj.defaultValue ?? '').trim();
      if (defVal && opts.includes(defVal)) {
        dd.select(defVal);
      }
      if (obj.required) dd.enableRequired();
      if (obj.readOnly) dd.enableReadOnly();
      const useDev = opts.some(hasDevanagari) || hasDevanagari(defVal);
      const font = useDev ? fontSet.devanagari.pdfFont : fontSet.latin.pdfFont;
      dd.addToPage(outPage, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        font,
        borderWidth: 1,
      });
      dd.updateAppearances(font);
    }
  }

  // 3. Create Radio Groups
  for (const [groupName, widgets] of radioGroups.entries()) {
    const rg = form.createRadioGroup(groupName);
    let selectedVal = null;
    for (const obj of widgets) {
      const outPage = pages[obj.page - 1];
      if (!outPage) continue;
      const box = await toPdfBox(obj, outPage);
      const optVal = obj.radioValue.trim();
      rg.addOptionToPage(optVal, outPage, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        borderWidth: 1,
      });
      if (obj.checked) selectedVal = optVal;
      if (obj.required) rg.enableRequired();
      if (obj.readOnly) rg.enableReadOnly();
    }
    if (selectedVal) {
      rg.select(selectedVal);
    }
    rg.defaultUpdateAppearances();
  }
}

function decodeFieldName(obj) {
  if (!obj) return '';
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    return obj.decodeText();
  }
  return '';
}

/**
 * Ensures merged or reorganized PDFs never silently end up with duplicate AcroForm
 * field names across different source documents or duplicated pages.
 *
 * - Walks Widget annotations on copied pages in `outDoc`.
 * - Registers top-level fields in `outDoc`'s `/AcroForm /Fields` so pdf-lib and
 *   PDF viewers discover them cleanly after `copyPages()`.
 * - If a field name from a different source doc (or duplicated page) collides with
 *   an already-used name, renames it uniquely (`name_2`, `name_3`, ...) and returns
 *   `{ renamedCount, renamedPairs }` so the caller can inform the user.
 */
export function deduplicateFormFieldsAfterPageCopy(outDoc, pageMapEntries) {
  const ctx = outDoc.context;
  const outPages = outDoc.getPages();

  // Track which field names are already claimed by a (srcDoc, copyBatch) group.
  // Widgets from the same srcDoc & same copyBatch sharing a name (e.g. radio group
  // widgets on different pages of the same document) keep the same name.
  const usedNames = new Set();
  const groupRenameMap = new Map(); // `${groupKey}::${origName}` -> finalName
  const registeredFieldRefs = new Set();
  const topLevelFieldRefs = [];
  const renamedPairs = [];

  // Detect duplicate copies of the same (srcDoc, srcPageIndex) (e.g. Organize Duplicate Page)
  const seenSrcPageCount = new Map(); // `${docId}:${srcPageIndex}` -> count
  const docIds = new Map();
  let nextDocId = 1;

  for (const entry of pageMapEntries) {
    const { srcDoc, srcPageIndex, outPageIndex } = entry;
    if (!srcDoc) continue;
    if (!docIds.has(srcDoc)) docIds.set(srcDoc, nextDocId++);
    const docId = docIds.get(srcDoc);

    const pageKey = `${docId}:${srcPageIndex}`;
    const copyBatch = seenSrcPageCount.get(pageKey) || 0;
    seenSrcPageCount.set(pageKey, copyBatch + 1);
    const groupKey = `${docId}#${copyBatch}`;

    const outPage = outPages[outPageIndex];
    if (!outPage) continue;
    const annots = outPage.node.Annots();
    if (!annots || annots.size() === 0) continue;

    for (let i = 0; i < annots.size(); i++) {
      const refOrObj = annots.get(i);
      const annotDict = ctx.lookupMaybe(refOrObj, PDFDict);
      if (!annotDict) continue;
      const subtype = annotDict.get(PDFName.of('Subtype'));
      if (!(subtype instanceof PDFName) || subtype.decodeText() !== 'Widget') continue;

      // Walk up /Parent chain to find the root field dict owning /T
      let fieldDict = annotDict;
      let fieldRef = refOrObj instanceof PDFRef ? refOrObj : null;
      while (fieldDict.get(PDFName.of('Parent'))) {
        const parentRef = fieldDict.get(PDFName.of('Parent'));
        const parentDict = ctx.lookupMaybe(parentRef, PDFDict);
        if (!parentDict) break;
        fieldDict = parentDict;
        fieldRef = parentRef instanceof PDFRef ? parentRef : fieldRef;
      }

      const origName = decodeFieldName(ctx.lookup(fieldDict.get(PDFName.of('T'))));
      if (!origName) continue;

      const scopedKey = `${groupKey}::${origName}`;
      let finalName;
      if (groupRenameMap.has(scopedKey)) {
        finalName = groupRenameMap.get(scopedKey);
      } else if (!usedNames.has(origName)) {
        finalName = origName;
        usedNames.add(finalName);
        groupRenameMap.set(scopedKey, finalName);
      } else {
        let suffix = 2;
        while (usedNames.has(`${origName}_${suffix}`)) suffix++;
        finalName = `${origName}_${suffix}`;
        usedNames.add(finalName);
        groupRenameMap.set(scopedKey, finalName);
        renamedPairs.push({ from: origName, to: finalName });
      }

      if (finalName !== origName) {
        fieldDict.set(PDFName.of('T'), PDFString.of(finalName));
      }

      if (fieldRef) {
        const refStr = fieldRef.toString();
        if (!registeredFieldRefs.has(refStr)) {
          registeredFieldRefs.add(refStr);
          topLevelFieldRefs.push(fieldRef);
        }
      }
    }
  }

  // Ensure /AcroForm /Fields contains all copied top-level widget/field refs
  if (topLevelFieldRefs.length > 0) {
    let acroForm = ctx.lookupMaybe(outDoc.catalog.get(PDFName.of('AcroForm')), PDFDict);
    if (!acroForm) {
      acroForm = ctx.obj({
        Fields: ctx.obj([]),
      });
      outDoc.catalog.set(PDFName.of('AcroForm'), ctx.register(acroForm));
    }
    let fieldsArr = ctx.lookupMaybe(acroForm.get(PDFName.of('Fields')), PDFArray);
    if (!fieldsArr) {
      fieldsArr = ctx.obj([]);
      acroForm.set(PDFName.of('Fields'), fieldsArr);
    }
    const existingSet = new Set();
    for (let i = 0; i < fieldsArr.size(); i++) {
      const r = fieldsArr.get(i);
      if (r instanceof PDFRef) existingSet.add(r.toString());
    }
    for (const ref of topLevelFieldRefs) {
      if (!existingSet.has(ref.toString())) {
        fieldsArr.push(ref);
      }
    }
  }

  return {
    renamedCount: renamedPairs.length,
    renamedPairs,
  };
}
