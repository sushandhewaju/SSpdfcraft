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

export function createTextObject({ id, page, x, y, fontFamily, fontSize, color, bold, italic }) {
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
  const editorEl = stageEl.querySelector(
    `.ed-obj-text-wrap[data-obj-id="${obj.id}"] .ed-obj-text-editor`
  );
  if (editorEl) {
    applyTextStylesToElement(editorEl, obj, scale);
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
 * - Inner editable (.ed-obj-text-editor) separate from sibling controls (.ed-obj-del)
 * - CSS placeholder when empty
 * - Double-click to edit, Esc or outside click to finish, empty box auto-removal
 * - Plain-text paste and undoable typing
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
}) {
  const wrap = document.createElement('div');
  wrap.className = `ed-obj ed-obj-text-wrap ${isSelected ? 'selected' : ''}`;
  wrap.dataset.objId = String(obj.id);
  wrap.dataset.objType = 'text';
  wrap.style.left = `${obj.x * scale}px`;
  wrap.style.top = `${obj.y * scale}px`;

  const editor = document.createElement('div');
  editor.className = 'ed-obj-text-editor';
  editor.dataset.placeholder = TEXT_PLACEHOLDER;
  editor.contentEditable = 'false';
  editor.spellcheck = false;
  applyTextStylesToElement(editor, obj, scale);
  if (obj.text) {
    editor.textContent = obj.text;
  }

  // Delete button lives OUTSIDE the contenteditable element so "×" is never saved
  const delBtn = document.createElement('button');
  delBtn.className = 'ed-obj-del';
  delBtn.type = 'button';
  delBtn.textContent = '×';
  delBtn.addEventListener('mousedown', (e) => e.stopPropagation());
  delBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    onDelete(obj.id);
  });

  wrap.appendChild(editor);
  wrap.appendChild(delBtn);

  let isEditing = false;
  let editStartSnapshot = null;
  let pushedUndoForEdit = false;

  const onOutsideMouseDown = (e) => {
    if (!isEditing) return;
    // Allow clicking inside this box or inside the property bar without exiting edit mode
    if (wrap.contains(e.target)) return;
    if (e.target.closest?.('#ed-propbar')) return;
    finishEditing();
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
    document.addEventListener('mousedown', onOutsideMouseDown, true);
    document.addEventListener('keydown', onEditKeyDown, true);
  };

  const finishEditing = () => {
    if (!isEditing) return;
    isEditing = false;
    document.removeEventListener('mousedown', onOutsideMouseDown, true);
    document.removeEventListener('keydown', onEditKeyDown, true);
    wrap.classList.remove('editing');
    editor.contentEditable = 'false';
    editor.blur();

    obj.text = readPlainTextFromEditable(editor);
    if (!obj.text.trim()) {
      onRemoveEmpty(obj.id);
    }
  };

  // Plain-text input sync + undo snapshot on first keystroke in edit session
  const handleTextMutation = () => {
    if (!pushedUndoForEdit && editStartSnapshot !== null) {
      pushedUndoForEdit = true;
      onPushUndoSnapshot(editStartSnapshot);
    }
    const val = readPlainTextFromEditable(editor);
    obj.text = val;
    // Ensure :empty CSS placeholder returns if user cleared all text
    if (val === '' && editor.innerHTML !== '') {
      editor.innerHTML = '';
    }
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

  // When editing, stop mousedown from starting a box drag so dragging selects words
  editor.addEventListener('mousedown', (e) => {
    if (isEditing) {
      e.stopPropagation();
    }
  });

  // Single click selects & drags (when not editing)
  wrap.addEventListener('mousedown', (e) => {
    if (e.target === delBtn) return;
    if (isEditing) return;
    e.stopPropagation();
    onSelect(obj.id);
    onStartDrag(e, wrap, obj);
  });

  // Double-click enters edit mode
  wrap.addEventListener('dblclick', (e) => {
    if (e.target === delBtn) return;
    e.stopPropagation();
    enterEditing();
  });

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
 * (TEXT_PAD_X, TEXT_PAD_Y, TEXT_LINE_HEIGHT, getBaselineOffset) so preview matches export.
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
  const baseX = (obj.x + TEXT_PAD_X) * sx;
  const firstLineY = pH - (obj.y + TEXT_PAD_Y) * sy - baselineOffset;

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
      page.drawText(line, {
        x: baseX,
        y: firstLineY - idx * lineStep,
        size: fontSize,
        font: stdFont,
        color,
      });
    });
    return { missingChars: [] };
  }

  const fontSet = await getFontSet(outDoc, { bold: !!obj.bold });
  const res = drawShapedText(page, fontSet, text, {
    x: baseX,
    y: firstLineY,
    size: fontSize,
    color,
    lineHeight: TEXT_LINE_HEIGHT,
    align: 'left',
    verticalAlign: 'baseline',
    actualText: true,
  });
  return { missingChars: res.missingChars };
}
