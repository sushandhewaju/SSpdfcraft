import {
  PDFArray,
  PDFCheckBox,
  PDFContentStream,
  PDFDict,
  PDFDropdown,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFOperator,
  PDFOperatorNames as Ops,
  PDFRadioGroup,
  PDFRef,
  PDFString,
  PDFTextField,
} from 'pdf-lib';
import {
  getFontSet,
  buildShapedTextOps,
  findUnsupportedChars,
} from '../utils/pdfFonts.js';
import { viewportPxRectToPdfRect } from './editorFind.js';
import { rectsIntersect } from './editorLinks.js';

const DEVANAGARI_RE = /[\u0900-\u097F]/;

function hasDevanagari(str) {
  return DEVANAGARI_RE.test(String(str ?? ''));
}

function pdfNum(n) {
  return PDFNumber.of(Number(n.toFixed(4)));
}

/**
 * Registers both Noto Sans and Noto Sans Devanagari (plus Standard 14 symbol fallbacks)
 * in /AcroForm /DR /Font so viewers know about every font referenced by form appearances.
 */
function ensureAcroFormDefaultResources(outDoc, fontSet) {
  const form = outDoc.getForm();
  const ctx = outDoc.context;
  const acroDict = form.acroForm.dict;
  let dr = ctx.lookupMaybe(acroDict.get(PDFName.of('DR')), PDFDict);
  if (!dr) {
    dr = ctx.obj({});
    acroDict.set(PDFName.of('DR'), dr);
  }
  let fontDict = ctx.lookupMaybe(dr.get(PDFName.of('Font')), PDFDict);
  if (!fontDict) {
    fontDict = ctx.obj({});
    dr.set(PDFName.of('Font'), fontDict);
  }
  fontDict.set(PDFName.of(fontSet.latin.pdfFont.name), fontSet.latin.pdfFont.ref);
  fontDict.set(PDFName.of(fontSet.devanagari.pdfFont.name), fontSet.devanagari.pdfFont.ref);
  if (fontSet.symbol?.pdfFont) {
    fontDict.set(PDFName.of(fontSet.symbol.pdfFont.name), fontSet.symbol.pdfFont.ref);
  }
  if (fontSet.dingbats?.pdfFont) {
    fontDict.set(PDFName.of(fontSet.dingbats.pdfFont.name), fontSet.dingbats.pdfFont.ref);
  }
}

/**
 * Writes a custom Form XObject normal appearance stream (/AP /N) for a PDFTextField or
 * PDFDropdown using per-run font selection (Latin -> Noto Sans, Devanagari -> Noto Sans
 * Devanagari, symbols -> Symbol/ZapfDingbats, unsupported -> omitted + reported).
 */
function writeShapedFieldAppearance(
  outDoc,
  field,
  fontSet,
  text,
  { fontSize = 0, multiline = false, isDropdown = false } = {}
) {
  const ctx = outDoc.context;
  const missingSet = new Set();
  const widgets = field.acroField.getWidgets();

  for (const widget of widgets) {
    const rect = widget.getRectangle();
    const w = Math.max(4, rect.width || 0);
    const h = Math.max(4, rect.height || 0);
    const sz =
      fontSize && Number(fontSize) > 0
        ? Number(fontSize)
        : multiline
        ? 12
        : Math.max(8, Math.min(12, h * 0.55));
    const padX = 4;
    const padY = 3;
    const availW = Math.max(4, w - padX * 2 - (isDropdown ? 14 : 0));
    const startY = multiline ? Math.max(padY, h - padY - sz) : h / 2;

    const shaped = buildShapedTextOps(outDoc, fontSet, String(text ?? ''), {
      x: padX,
      y: startY,
      size: sz,
      color: { type: 'RGB', red: 0, green: 0, blue: 0 },
      align: 'left',
      verticalAlign: multiline ? 'baseline' : 'middle',
      maxWidth: multiline ? availW : null,
      actualText: true,
    });
    for (const ch of shaped.missingChars) missingSet.add(ch);

    const borderW = 1;
    const halfB = borderW / 2;
    const ops = [
      // White background + 1pt border
      PDFOperator.of(Ops.PushGraphicsState),
      PDFOperator.of(Ops.NonStrokingColorRgb, [pdfNum(1), pdfNum(1), pdfNum(1)]),
      PDFOperator.of(Ops.AppendRectangle, [pdfNum(0), pdfNum(0), pdfNum(w), pdfNum(h)]),
      PDFOperator.of(Ops.FillNonZero),
      PDFOperator.of(Ops.StrokingColorRgb, [pdfNum(0), pdfNum(0), pdfNum(0)]),
      PDFOperator.of(Ops.SetLineWidth, [pdfNum(borderW)]),
      PDFOperator.of(Ops.AppendRectangle, [
        pdfNum(halfB),
        pdfNum(halfB),
        pdfNum(Math.max(0, w - borderW)),
        pdfNum(Math.max(0, h - borderW)),
      ]),
      PDFOperator.of(Ops.StrokePath),
      PDFOperator.of(Ops.PopGraphicsState),
    ];

    if (isDropdown && w > 18 && h > 10) {
      const cx = w - 8;
      const cy = h / 2;
      ops.push(
        PDFOperator.of(Ops.PushGraphicsState),
        PDFOperator.of(Ops.NonStrokingColorRgb, [pdfNum(0.25), pdfNum(0.25), pdfNum(0.25)]),
        PDFOperator.of(Ops.MoveTo, [pdfNum(cx - 3.5), pdfNum(cy + 2)]),
        PDFOperator.of(Ops.LineTo, [pdfNum(cx + 3.5), pdfNum(cy + 2)]),
        PDFOperator.of(Ops.LineTo, [pdfNum(cx), pdfNum(cy - 2.5)]),
        PDFOperator.of(Ops.ClosePath),
        PDFOperator.of(Ops.FillNonZero),
        PDFOperator.of(Ops.PopGraphicsState)
      );
    }

    // Clipped /Tx marked content containing the multi-font shaped text operators
    const clipX = 2;
    const clipY = 2;
    const clipW = Math.max(0, w - 4 - (isDropdown ? 12 : 0));
    const clipH = Math.max(0, h - 4);
    ops.push(
      PDFOperator.of(Ops.PushGraphicsState),
      PDFOperator.of(Ops.AppendRectangle, [
        pdfNum(clipX),
        pdfNum(clipY),
        pdfNum(clipW),
        pdfNum(clipH),
      ]),
      PDFOperator.of(Ops.ClipNonZero),
      PDFOperator.of(Ops.EndPath),
      PDFOperator.of(Ops.BeginMarkedContent, [PDFName.of('Tx')]),
      ...shaped.ops,
      PDFOperator.of(Ops.EndMarkedContent),
      PDFOperator.of(Ops.PopGraphicsState)
    );

    const fontResDict = {
      [fontSet.latin.pdfFont.name]: fontSet.latin.pdfFont.ref,
      [fontSet.devanagari.pdfFont.name]: fontSet.devanagari.pdfFont.ref,
      ...shaped.fontResources,
    };

    const apDict = ctx.obj({
      Type: 'XObject',
      Subtype: 'Form',
      FormType: 1,
      BBox: [0, 0, Number(w.toFixed(4)), Number(h.toFixed(4))],
      Resources: {
        Font: fontResDict,
      },
    });
    const apStream = PDFContentStream.of(apDict, ops);
    const apRef = ctx.register(apStream);
    widget.dict.set(PDFName.of('AP'), ctx.obj({ N: apRef }));
  }

  return Array.from(missingSet);
}

/**
 * Parses dropdown options from newline- or comma-separated user text.
 * Trims whitespace and drops empty and duplicate entries (preserving first-seen order).
 */
export function parseDropdownOptions(raw) {
  const seen = new Set();
  const out = [];
  for (const part of String(raw ?? '').split(/[\n,]/)) {
    const trimmed = part.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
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
  const missingChars = new Set();
  if (fontSet) {
    ensureAcroFormDefaultResources(outDoc, fontSet);
  }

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
            const missing = writeShapedFieldAppearance(outDoc, tf, fontSet, textVal, {
              multiline: tf.isMultiline(),
              isDropdown: false,
            });
            for (const ch of missing) missingChars.add(ch);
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
          const selVal = val && f.options?.includes(val) ? val : '';
          if (selVal) {
            dd.select(selVal);
          } else if (!val) {
            dd.clear();
          }
          if (fontSet) {
            for (const opt of f.options || []) {
              for (const ch of findUnsupportedChars(fontSet, opt)) missingChars.add(ch);
            }
            const missing = writeShapedFieldAppearance(outDoc, dd, fontSet, selVal, {
              isDropdown: true,
            });
            for (const ch of missing) missingChars.add(ch);
          }
        }
      }
    } catch (err) {
      console.warn('Form field write warning:', err);
    }
  }

  if (survivingFormObjects.length === 0) {
    return { missingChars: Array.from(missingChars) };
  }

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
      // /DA uses Latin Noto Sans by default (or Devanagari when the value is pure Devanagari)
      const daFont =
        hasDevanagari(defaultVal) && !/[A-Za-z0-9]/.test(defaultVal)
          ? fontSet.devanagari.pdfFont
          : fontSet.latin.pdfFont;
      if (defaultVal) tf.setText(defaultVal);
      tf.addToPage(outPage, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        font: daFont,
        borderWidth: 1,
      });
      if (obj.fontSize && Number(obj.fontSize) > 0) {
        tf.setFontSize(Number(obj.fontSize));
      }
      const missing = writeShapedFieldAppearance(outDoc, tf, fontSet, defaultVal, {
        fontSize: Number(obj.fontSize) || 0,
        multiline: Boolean(obj.multiline),
        isDropdown: false,
      });
      for (const ch of missing) missingChars.add(ch);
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
      const selectedVal = defVal && opts.includes(defVal) ? defVal : '';
      if (selectedVal) {
        dd.select(selectedVal);
      }
      if (obj.required) dd.enableRequired();
      if (obj.readOnly) dd.enableReadOnly();
      const allText = opts.join(' ') + ' ' + defVal;
      const daFont =
        hasDevanagari(allText) && !/[A-Za-z0-9]/.test(allText)
          ? fontSet.devanagari.pdfFont
          : fontSet.latin.pdfFont;
      dd.addToPage(outPage, {
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        font: daFont,
        borderWidth: 1,
      });
      for (const opt of opts) {
        for (const ch of findUnsupportedChars(fontSet, opt)) missingChars.add(ch);
      }
      const missing = writeShapedFieldAppearance(outDoc, dd, fontSet, selectedVal, {
        fontSize: Number(obj.fontSize) || 0,
        isDropdown: true,
      });
      for (const ch of missing) missingChars.add(ch);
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

  return { missingChars: Array.from(missingChars) };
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
