import { degrees } from 'pdf-lib';
import { hexToRgb } from '../utils/pdfEngine.js';
import {
  getFontSet,
  drawShapedText,
  isWinAnsiText,
  getStandardPdfFont,
} from '../utils/pdfFonts.js';

// Shared metrics used identically by DOM preview and PDF export
export const TEXT_LINE_HEIGHT = 1.25;
export const TEXT_PAD_X = 2; // PDF points
export const TEXT_PAD_Y = 2; // PDF points
export const TEXT_PLACEHOLDER = 'Type here…';

const ROTATE_HANDLE_SVG = `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`;

const FONT_CSS_MAP = {
  Helvetica: '"SSNotoSans", "SSNotoSansDevanagari", "Liberation Sans", "Nimbus Sans", Helvetica, Arial, sans-serif',
  Times: '"Liberation Serif", "Nimbus Roman", "Times New Roman", Times, "SSNotoSansDevanagari", serif',
  Courier: '"Liberation Mono", "Nimbus Mono PS", "Courier New", Courier, "SSNotoSansDevanagari", monospace',
};

/**
 * Computes baseline offset from the top of a line box (in PDF points)
 * to match CSS `line-height: 1.25` typographic baseline placement.
 */
export function getBaselineOffset(fontFamily, fontSize) {
  const emAscent = fontFamily === 'Times' ? 0.85 : fontFamily === 'Courier' ? 0.83 : 0.88;
  const halfLeading = (TEXT_LINE_HEIGHT - 1) / 2;
  return (halfLeading + emAscent) * fontSize;
}

export function createTextObject({
  id,
  page,
  x,
  y,
  fontFamily,
  fontSize,
  color,
  bold,
  italic,
  rotation = 0,
}) {
  return {
    id,
    page,
    type: 'text',
    x,
    y,
    text: '',
    fontFamily,
    fontSize,
    color,
    bold: !!bold,
    italic: !!italic,
    rotation: Number(rotation || 0),
  };
}

/**
 * Applies text typography & padding styles directly to an existing editor DOM node
 * so style changes update in place without recreating the box or losing cursor/selection.
 */
export function applyTextStylesToElement(editorEl, obj, scale) {
  editorEl.style.fontFamily = FONT_CSS_MAP[obj.fontFamily] || FONT_CSS_MAP.Helvetica;
  editorEl.style.fontSize = `${obj.fontSize * scale}px`;
  editorEl.style.lineHeight = String(TEXT_LINE_HEIGHT);
  editorEl.style.padding = `${TEXT_PAD_Y * scale}px ${TEXT_PAD_X * scale}px`;
  editorEl.style.color = obj.color;
  editorEl.style.fontWeight = obj.bold ? '700' : '400';
  editorEl.style.fontStyle = obj.italic ? 'italic' : 'normal';
}

/**
 * Updates an already-mounted text object's DOM styles in place across the stage.
 */
export function updateTextObjectStylesInPlace(stageEl, obj, scale) {
  const wrapEl = stageEl.querySelector(`.ed-obj-text-wrap[data-obj-id="${obj.id}"]`);
  const editorEl = wrapEl?.querySelector('.ed-obj-text-editor');
  if (wrapEl && editorEl) {
    applyTextStylesToElement(editorEl, obj, scale);
    wrapEl.style.left = `${obj.x * scale}px`;
    wrapEl.style.top = `${obj.y * scale}px`;
    const rot = Number(obj.rotation || 0);
    wrapEl.style.transform = rot ? `rotate(${rot}deg)` : '';
    if (wrapEl.offsetWidth > 0 && wrapEl.offsetHeight > 0) {
      obj.boxW = wrapEl.offsetWidth / scale;
      obj.boxH = wrapEl.offsetHeight / scale;
    }
    return true;
  }
  return false;
}

function readPlainTextFromEditable(editorEl) {
  const raw = (editorEl.innerText || '').replace(/\r\n/g, '\n');
  // Browser contenteditable sometimes leaves a lone trailing '\n' when empty (<br>)
  if (raw === '\n') return '';
  return raw.endsWith('\n') ? raw.slice(0, -1) : raw;
}

function insertPlainTextAtSelection(text) {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return;
  const range = sel.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(text);
  range.insertNode(node);
  range.setStartAfter(node);
  range.setEndAfter(node);
  sel.removeAllRanges();
  sel.addRange(range);
}

function placeCaretAtEnd(el) {
  const sel = window.getSelection();
  if (!sel) return;
  const range = document.createRange();
  range.selectNodeContents(el);
  range.collapse(false);
  sel.removeAllRanges();
  sel.addRange(range);
}

/**
 * Builds the DOM element for a text object with:
 * - Outer wrapper (.ed-obj.ed-obj-text-wrap) handling selection & drag when not editing
 * - Inner editable (.ed-obj-text-editor) separate from sibling controls (.ed-obj-del, .ed-obj-rotate)
 * - CSS placeholder when empty
 * - Double-click (or touch/pen double-tap or toolbar Edit) to edit, Esc or outside tap/click to finish
 * - Empty box auto-removal, plain-text paste, undoable typing, and Pointer Events for mouse/touch/pen
 */
export function createTextObjectElement({
  obj,
  scale,
  isSelected,
  startEditing = false,
  getSnapshot,
  onPushUndoSnapshot,
  onSelect,
  onDelete,
  onRemoveEmpty,
  onStartDrag,
  onStartRotate,
  onTextMutated,
}) {
  const wrap = document.createElement('div');
  wrap.className = `ed-obj ed-obj-text-wrap ${isSelected ? 'selected' : ''}`;
  wrap.dataset.objId = String(obj.id);
  wrap.dataset.objType = 'text';
  wrap.style.left = `${obj.x * scale}px`;
  wrap.style.top = `${obj.y * scale}px`;
  const rot = Number(obj.rotation || 0);
  wrap.style.transformOrigin = 'center center';
  if (rot) {
    wrap.style.transform = `rotate(${rot}deg)`;
  }

  const editor = document.createElement('div');
  editor.className = 'ed-obj-text-editor';
  editor.dataset.placeholder = TEXT_PLACEHOLDER;
  editor.contentEditable = 'false';
  editor.spellcheck = false;
  applyTextStylesToElement(editor, obj, scale);
  if (obj.text) {
    editor.textContent = obj.text;
  }

  const syncMeasuredBox = () => {
    if (wrap.offsetWidth > 0 && wrap.offsetHeight > 0) {
      obj.boxW = wrap.offsetWidth / scale;
      obj.boxH = wrap.offsetHeight / scale;
    }
  };

  // Delete button lives OUTSIDE the contenteditable element so "×" is never saved
  const delBtn = document.createElement('button');
  delBtn.className = 'ed-obj-del';
  delBtn.type = 'button';
  delBtn.title = 'Delete';
  delBtn.textContent = '×';
  delBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  delBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onDelete(obj.id);
  });

  // Rotation handle lives OUTSIDE the contenteditable element (SVG only, empty textContent)
  const rotBtn = document.createElement('div');
  rotBtn.className = 'ed-obj-rotate';
  rotBtn.title = 'Drag to rotate (Shift snaps 15°)';
  rotBtn.innerHTML = ROTATE_HANDLE_SVG;
  rotBtn.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    onSelect(obj.id);
    onStartRotate?.(e, wrap, obj);
  });

  wrap.appendChild(editor);
  wrap.appendChild(rotBtn);
  wrap.appendChild(delBtn);

  let isEditing = false;
  let editStartSnapshot = null;
  let pushedUndoForEdit = false;
  let lastTapTime = 0;
  let lastTapX = 0;
  let lastTapY = 0;

  const onOutsidePointerDown = (e) => {
    if (!isEditing) return;
    // Allow interacting inside this box, the property bar, or the floating toolbar without exiting edit mode
    if (wrap.contains(e.target)) return;
    if (e.target.closest?.('#ed-propbar') || e.target.closest?.('.ed-floating-toolbar')) return;
    finishEditing();
    if (e.target.classList?.contains('editor-overlay-canvas')) {
      e.stopPropagation();
      e.preventDefault();
    }
  };

  const onEditKeyDown = (e) => {
    if (!isEditing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finishEditing();
    }
  };

  const enterEditing = () => {
    if (isEditing) return;
    isEditing = true;
    editStartSnapshot = getSnapshot();
    pushedUndoForEdit = false;
    wrap.classList.add('editing');
    editor.contentEditable = 'true';
    onSelect(obj.id);
    editor.focus();
    placeCaretAtEnd(editor);
    document.addEventListener('pointerdown', onOutsidePointerDown, true);
    document.addEventListener('keydown', onEditKeyDown, true);
    onTextMutated?.(obj);
  };

  const finishEditing = () => {
    if (!isEditing) return;
    isEditing = false;
    document.removeEventListener('pointerdown', onOutsidePointerDown, true);
    document.removeEventListener('keydown', onEditKeyDown, true);
    wrap.classList.remove('editing');
    editor.contentEditable = 'false';
    editor.blur();

    obj.text = readPlainTextFromEditable(editor);
    syncMeasuredBox();
    if (!obj.text.trim()) {
      onRemoveEmpty(obj.id);
    } else {
      onTextMutated?.(obj);
    }
  };

  wrap.__enterEditing = enterEditing;
  wrap.__finishEditing = finishEditing;
  wrap.__isEditing = () => isEditing;

  // Plain-text input sync + undo snapshot on first keystroke in edit session
  const handleTextMutation = () => {
    if (!pushedUndoForEdit && editStartSnapshot !== null) {
      pushedUndoForEdit = true;
      onPushUndoSnapshot(editStartSnapshot);
    }
    const val = readPlainTextFromEditable(editor);
    obj.text = val;
    if (val === '' && editor.innerHTML !== '') {
      editor.innerHTML = '';
    }
    syncMeasuredBox();
    onTextMutated?.(obj);
  };

  editor.addEventListener('input', handleTextMutation);

  // Force plain-text paste
  editor.addEventListener('paste', (e) => {
    e.preventDefault();
    const plain = (e.clipboardData || window.clipboardData)?.getData('text/plain') || '';
    insertPlainTextAtSelection(plain);
    handleTextMutation();
  });

  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      finishEditing();
    }
  });

  // When editing, stop pointerdown from starting a box drag so dragging selects words
  editor.addEventListener('pointerdown', (e) => {
    if (isEditing) {
      e.stopPropagation();
    }
  });

  // Single pointerdown selects & drags (when not editing); double-tap on touch/pen enters editing
  wrap.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target === delBtn || delBtn.contains(e.target)) return;
    if (e.target === rotBtn || rotBtn.contains(e.target)) return;
    if (isEditing) return;

    if (e.pointerType && e.pointerType !== 'mouse') {
      const now = Date.now();
      if (now - lastTapTime < 340 && Math.hypot(e.clientX - lastTapX, e.clientY - lastTapY) < 20) {
        e.stopPropagation();
        e.preventDefault();
        lastTapTime = 0;
        enterEditing();
        return;
      }
      lastTapTime = now;
      lastTapX = e.clientX;
      lastTapY = e.clientY;
    }

    e.stopPropagation();
    onSelect(obj.id);
    onStartDrag(e, wrap, obj);
  });

  // Double-click enters edit mode
  wrap.addEventListener('dblclick', (e) => {
    if (e.target === delBtn || delBtn.contains(e.target)) return;
    if (e.target === rotBtn || rotBtn.contains(e.target)) return;
    e.stopPropagation();
    enterEditing();
  });

  requestAnimationFrame(syncMeasuredBox);

  if (startEditing) {
    setTimeout(() => {
      if (document.body.contains(wrap)) {
        enterEditing();
      }
    }, 0);
  }

  return wrap;
}

/**
 * Draws a text object onto a pdf-lib page using the shared font helper and metrics
 * (TEXT_PAD_X, TEXT_PAD_Y, TEXT_LINE_HEIGHT, getBaselineOffset) so preview matches export,
 * including rotation around the box center.
 * Never silently drops or replaces characters with '?'; returns any unsupported characters.
 */
export async function drawTextObjectToPdfPage({ outDoc, page, obj, dim }) {
  const text = String(obj.text || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return { missingChars: [] };

  const { width: pW, height: pH } = page.getSize();
  const sx = pW / dim.widthPt;
  const sy = pH / dim.heightPt;

  const fontSize = obj.fontSize * sy;
  const lineStep = fontSize * TEXT_LINE_HEIGHT;
  const baselineOffset = getBaselineOffset(obj.fontFamily, fontSize);
  const color = hexToRgb(obj.color);
  const rot = Number(obj.rotation || 0);
  const hasRotation = Math.abs(rot) >= 0.01;

  let baseX = (obj.x + TEXT_PAD_X) * sx;
  let firstLineY = pH - (obj.y + TEXT_PAD_Y) * sy - baselineOffset;
  let pdfAngleDeg = 0;

  // Compute center-rotated anchor when rotated
  let cxPdf = 0;
  let cyPdf = 0;
  let dxPdf = 0;
  let dyPdf = 0;
  let cos = 1;
  let sin = 0;

  if (hasRotation) {
    const linesArr = text.split('\n');
    const fallbackH = linesArr.length * obj.fontSize * TEXT_LINE_HEIGHT + TEXT_PAD_Y * 2;
    const maxChars = linesArr.reduce((m, l) => Math.max(m, l.length), 1);
    const fallbackW = maxChars * obj.fontSize * 0.54 + TEXT_PAD_X * 2;
    const boxW = (obj.boxW || fallbackW) * sx;
    const boxH = (obj.boxH || fallbackH) * sy;

    cxPdf = obj.x * sx + boxW / 2;
    cyPdf = pH - (obj.y * sy + boxH / 2);
    dxPdf = TEXT_PAD_X * sx - boxW / 2;
    dyPdf = boxH / 2 - (TEXT_PAD_Y * sy + baselineOffset);

    pdfAngleDeg = -rot;
    const theta = (pdfAngleDeg * Math.PI) / 180;
    cos = Math.cos(theta);
    sin = Math.sin(theta);

    baseX = cxPdf + dxPdf * cos - dyPdf * sin;
    firstLineY = cyPdf + dxPdf * sin + dyPdf * cos;
  }

  const needsSpecialStandardStyle =
    (obj.fontFamily === 'Times' || obj.fontFamily === 'Courier' || obj.italic) &&
    isWinAnsiText(text);

  if (needsSpecialStandardStyle) {
    const stdFont = await getStandardPdfFont(outDoc, {
      family: obj.fontFamily,
      bold: obj.bold,
      italic: obj.italic,
    });
    const lines = text.split('\n');
    lines.forEach((line, idx) => {
      if (!line) return;
      if (!hasRotation) {
        page.drawText(line, {
          x: baseX,
          y: firstLineY - idx * lineStep,
          size: fontSize,
          font: stdFont,
          color,
        });
      } else {
        const lineDy = dyPdf - idx * lineStep;
        const lx = cxPdf + dxPdf * cos - lineDy * sin;
        const ly = cyPdf + dxPdf * sin + lineDy * cos;
        page.drawText(line, {
          x: lx,
          y: ly,
          size: fontSize,
          font: stdFont,
          color,
          rotate: degrees(pdfAngleDeg),
        });
      }
    });
    return { missingChars: [] };
  }

  const fontSet = await getFontSet(outDoc, { bold: !!obj.bold });
  const res = drawShapedText(page, fontSet, text, {
    x: baseX,
    y: firstLineY,
    size: fontSize,
    color,
    angle: pdfAngleDeg,
    lineHeight: TEXT_LINE_HEIGHT,
    align: 'left',
    verticalAlign: 'baseline',
    actualText: true,
  });
  return { missingChars: res.missingChars };
}
