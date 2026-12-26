import { PDFDocument, degrees } from 'pdf-lib';
import {
  loadPdfJs,
  preparePdfBytes,
  renderPageToCanvas,
  renderThumbnailCanvas,
  createDropzone,
  downloadBlob,
  fileToUint8Array,
  hexToRgb,
  showToast,
  stripPdfExt,
  formatBytes,
  escapeHtml,
  confirmLargeFileIfNeeded,
  errorBannerHtml,
} from '../utils/pdfEngine.js';
import { ICONS } from '../utils/icons.js';
import {
  createTextObject,
  createTextObjectElement,
  updateTextObjectStylesInPlace,
  drawTextObjectToPdfPage,
} from './editorText.js';
import { warnUnsupportedChars } from '../utils/pdfFonts.js';
import {
  extractPageTextIndex,
  findMatchesInPage,
  normalizeQuery,
} from './editorFind.js';
import {
  validateLinkUrl,
  validateLinkObjects,
  extractExistingLinks,
  applyLinksToPdfDoc,
  remapInternalLinksAfterPageCopy,
} from './editorLinks.js';
import {
  extractExistingFormFields,
  generateUniqueFieldName,
  generateUniqueRadioOption,
  validateFormFieldObjects,
  applyFormFieldsToPdfDoc,
  parseDropdownOptions,
} from './editorForms.js';

const SAVED_SIGS_KEY = 'sspdfcraft_saved_signatures_v1';
const SNAP_TOLERANCE_PX = 6;
const PAGE_MARGIN_GUIDE_PT = 48;

const FT_ICONS = {
  edit: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>`,
  rotCcw: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>`,
  rotCw: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
  duplicate: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h2"/><line x1="14.5" y1="11.5" x2="14.5" y2="17.5"/><line x1="11.5" y1="14.5" x2="17.5" y2="14.5"/></svg>`,
  copy: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  paste: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1"/></svg>`,
  trash: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`,
  fitWidth: `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="7 8 3 12 7 16"/><polyline points="17 8 21 12 17 16"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="5" x2="3" y2="19"/><line x1="21" y1="5" x2="21" y2="19"/></svg>`,
  rotateHandle: `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>`,
};

function normalizeAngle(deg) {
  let a = ((Number(deg) || 0) % 360 + 360) % 360;
  if (a > 180) a -= 360;
  return Math.round(a);
}

function computeRotatedPdfBox(xPt, yPt, wPt, hPt, rotDeg, sx, sy, pH) {
  const W = wPt * sx;
  const H = hPt * sy;
  const rot = Number(rotDeg || 0);
  if (Math.abs(rot) < 0.01) {
    return {
      x: xPt * sx,
      y: pH - yPt * sy - H,
      width: W,
      height: H,
      rotateOpt: undefined,
    };
  }
  const cx = (xPt + wPt / 2) * sx;
  const cy = pH - (yPt + hPt / 2) * sy;
  const theta = (-rot * Math.PI) / 180;
  const cos = Math.cos(theta);
  const sin = Math.sin(theta);
  const blX = cx + (-W / 2) * cos - (-H / 2) * sin;
  const blY = cy + (-W / 2) * sin + (-H / 2) * cos;
  return {
    x: blX,
    y: blY,
    width: W,
    height: H,
    rotateOpt: degrees(-rot),
  };
}

function loadSavedSignatures() {
  try {
    return JSON.parse(localStorage.getItem(SAVED_SIGS_KEY) || '[]');
  } catch {
    return [];
  }
}

function saveSignatureToStorage(dataUrl) {
  const list = loadSavedSignatures();
  if (!list.includes(dataUrl)) {
    list.unshift(dataUrl);
    localStorage.setItem(SAVED_SIGS_KEY, JSON.stringify(list.slice(0, 8)));
  }
}

export function mountEditorTool(root, { mode = 'edit', initialPdf = null, onBack, onChainTool, errorMessage = '' }) {
  root.classList.remove('editor-full');

  if (!initialPdf) {
    root.innerHTML = `
      <div class="workspace-header">
        <div class="workspace-title-group">
          <button class="btn btn-secondary btn-sm" id="ed-back-home">${ICONS.back} All Tools</button>
          <div>
            <h1>${mode === 'sign' ? 'Fill & Sign PDF' : 'Visual PDF Editor'}</h1>
            <p class="workspace-subtitle">${
              mode === 'sign'
                ? 'Draw, type, or upload reusable signatures & initials, fill forms, and export instantly.'
                : 'Add text, whiteout/redact existing content, highlight, draw freehand, insert images, shapes, stamps, and sign.'
            }</p>
          </div>
        </div>
      </div>
      ${errorBannerHtml(errorMessage)}
      <div class="workspace-card" id="ed-drop-card"></div>
    `;
    root.querySelector('#ed-back-home').addEventListener('click', onBack);
    const dropCard = root.querySelector('#ed-drop-card');
    dropCard.appendChild(
      createDropzone({
        title: mode === 'sign' ? 'Drop a PDF to Fill & Sign' : 'Drop a PDF to Edit Visually',
        subtitle: '100% offline & private — no uploads',
        buttonText: 'Open PDF in Editor',
        onFiles: async ([file]) => {
          const bytes = await fileToUint8Array(file);
          launchEditorWorkspace(root, { bytes, filename: file.name, mode, onBack, onChainTool });
        },
      })
    );
    return;
  }

  launchEditorWorkspace(root, {
    bytes: initialPdf.bytes,
    filename: initialPdf.filename || 'document.pdf',
    mode,
    onBack,
    onChainTool,
  });
}

async function launchEditorWorkspace(root, { bytes, filename, mode, onBack, onChainTool }) {
  root.classList.add('editor-full');

  let pdfJsDoc;
  let pdfLibDoc;
  try {
    const prepared = await preparePdfBytes(bytes, filename);
    bytes = prepared.bytes;
    pdfLibDoc = prepared.doc;
    const ok = await confirmLargeFileIfNeeded({
      bytesLength: bytes.length,
      pageCount: pdfLibDoc.getPageCount(),
      filename,
    });
    if (!ok) {
      mountEditorTool(root, { mode, initialPdf: null, onBack, onChainTool });
      return;
    }
    pdfJsDoc = await loadPdfJs(bytes);
  } catch (err) {
    const msg = err?.message || `Failed to open "${filename}".`;
    showToast(msg, 'error');
    mountEditorTool(root, { mode, initialPdf: null, onBack, onChainTool, errorMessage: msg });
    return;
  }

  // Detect AcroForm fields if present
  const formFields = extractExistingFormFields(pdfLibDoc);
  const existingFieldNameSet = new Set(formFields.map((f) => f.name));

  const state = {
    tool: mode === 'sign' ? 'sign' : 'text',
    scale: 1.25,
    fitMode: null, // null | 'width'
    numPages: pdfJsDoc.numPages,
    currentPage: 1,
    objects: [], // { id, page, type, x, y, w, h, rotation, ... } normalized to unscaled PDF points (top-left origin)
    selectedId: null,
    clipboardObj: null,
    pasteCount: 0,
    undoStack: [],
    redoStack: [],
    // Active tool defaults
    fontFamily: 'Helvetica',
    fontSize: 16,
    fontBold: false,
    fontItalic: false,
    color: '#111816',
    fillColor: '#ffffff',
    redactColor: '#000000',
    strokeWidth: 2.5,
    opacity: 1,
    highlightColor: '#fde047',
    shapeKind: 'rect',
    stampText: 'APPROVED',
    linkKind: 'web',
    linkUrl: 'https://',
    linkTargetPage: 1,
    linkShowBorder: false,
    formFieldKind: 'text',
    formFontSize: 12,
    formRadioGroup: 'radio_group_1',
    formDropdownOptions: 'Option 1, Option 2, Option 3',
    pendingImageDataUrl: null,
    pageDims: {}, // pageNum -> { widthPt, heightPt, exact }
    formValues: Object.fromEntries(formFields.map((f) => [f.name, f.value])),
  };

  let nextObjId = 1;
  let initialLinkIndicesByPage = new Map(); // pageNum -> Set<origAnnotIndex>
  let lastNudgeObjId = null;
  let lastNudgeTime = 0;
  let zoomRenderTimer = null;
  const pageViews = new Map(); // pageNum -> { wrap, pdfCanvas, drawCanvas, objLayer, guidesLayer, uiLayer, widthPt, heightPt, isVisible, renderedScale, renderingPromise, needsRerender }

  const snapshot = () => {
    state.undoStack.push(JSON.stringify(state.objects));
    if (state.undoStack.length > 60) state.undoStack.shift();
    state.redoStack = [];
  };

  root.innerHTML = `
    <div class="editor-shell">
      <div class="editor-toolbar">
        <div class="editor-tool-group">
          <button class="btn btn-secondary btn-sm" id="ed-exit-btn" title="Back to All Tools">${ICONS.back} Tools</button>
          <button class="btn btn-secondary btn-sm ed-sidebar-toggle" id="ed-sidebar-toggle" title="Toggle Page Thumbnails" aria-expanded="false">Pages</button>
          <span class="editor-filename" title="${escapeHtml(filename)}">${escapeHtml(filename)}</span>
          <span class="editor-divider"></span>

          <button class="ed-tool-btn" data-ed-tool="select" title="Select & Move">Select</button>
          <button class="ed-tool-btn" data-ed-tool="text" title="Add Text">Text</button>
          <button class="ed-tool-btn" data-ed-tool="link" title="Add or Edit Web / Page Links">Link</button>
          <button class="ed-tool-btn" data-ed-tool="form" title="Add Interactive Form Fields (Text, Checkbox, Radio, Dropdown)">Form</button>
          <button class="ed-tool-btn" data-ed-tool="whiteout" title="Whiteout (cover-only — does not remove underlying text)">Whiteout (Cover)</button>
          <button class="ed-tool-btn" data-ed-tool="redact" title="Permanently redact — rasterizes redacted pages and removes underlying text">Redact</button>
          <button class="ed-tool-btn" data-ed-tool="highlight" title="Highlight Area">Highlight</button>
          <button class="ed-tool-btn" data-ed-tool="draw" title="Freehand Pen">Draw</button>
          <button class="ed-tool-btn" data-ed-tool="shape" title="Shapes: Rect, Circle, Line, Arrow">Shapes</button>
          <button class="ed-tool-btn" data-ed-tool="sign" title="Add Signature / Initials">Sign</button>
          <button class="ed-tool-btn" data-ed-tool="image" title="Insert Image / Logo">Image</button>
          <button class="ed-tool-btn" data-ed-tool="stamp" title="Stamps, Checkmarks, Dates">Stamp</button>
        </div>

        <div class="editor-tool-group editor-right-controls">
          <button class="btn btn-secondary btn-sm" id="ed-find-btn" title="Find in Document (Ctrl+F)">Find</button>
          <span class="editor-divider"></span>
          <button class="btn btn-ghost btn-sm" id="ed-undo-btn" title="Undo (Ctrl+Z)">Undo</button>
          <button class="btn btn-ghost btn-sm" id="ed-redo-btn" title="Redo (Ctrl+Y)">Redo</button>
          <span class="editor-divider"></span>
          <button class="btn btn-secondary btn-sm" id="ed-zoom-out" title="Zoom Out (Ctrl+Scroll)">&minus;</button>
          <span id="ed-zoom-label" class="editor-zoom-label" title="Current Zoom (Ctrl+Scroll to zoom)">125%</span>
          <button class="btn btn-secondary btn-sm" id="ed-zoom-in" title="Zoom In (Ctrl+Scroll)">+</button>
          <button class="btn btn-secondary btn-sm ed-fit-btn" id="ed-fit-width" title="Fit Page to Viewport Width">${FT_ICONS.fitWidth}<span>Fit Width</span></button>
          <span class="editor-divider"></span>
          <button class="btn btn-primary btn-sm" id="ed-apply-btn">${ICONS.download} Apply &amp; Save PDF</button>
        </div>
      </div>

      <div class="editor-propbar" id="ed-propbar"></div>

      <div class="editor-body">
        <aside class="editor-sidebar" id="ed-sidebar"></aside>
        <section class="editor-stage" id="ed-stage"></section>
        ${formFields.length > 0 ? `<aside class="editor-form-panel" id="ed-form-panel"></aside>` : ''}
        <div class="ed-form-popover hidden" id="ed-form-popover" role="region" aria-label="Form field properties"></div>
        <div class="editor-find-bar hidden" id="ed-find-bar" role="search" aria-label="Find in PDF">
          <div class="editor-find-row">
            <input type="text" class="form-input ed-find-input" id="ed-find-input" placeholder="Find in document…" autocomplete="off" />
            <span class="ed-find-count" id="ed-find-count"></span>
            <button type="button" class="btn btn-ghost btn-sm" id="ed-find-prev" title="Previous Match (Shift+Enter)" aria-label="Previous match">&lsaquo;</button>
            <button type="button" class="btn btn-ghost btn-sm" id="ed-find-next" title="Next Match (Enter)" aria-label="Next match">&rsaquo;</button>
            <label class="ed-find-exact" title="Match exact case and accents">
              <input type="checkbox" id="ed-find-exact" />
              <span>Exact</span>
            </label>
            <button type="button" class="icon-btn" id="ed-find-close" title="Close Find (Esc)" aria-label="Close Find">&times;</button>
          </div>
          <div class="ed-find-notice hidden" id="ed-find-notice"></div>
        </div>
      </div>
    </div>
    <input type="file" id="ed-img-input" accept="image/png,image/jpeg,image/webp" class="hidden" />
  `;

  const propbar = root.querySelector('#ed-propbar');
  const editorBody = root.querySelector('.editor-body');
  const formPopover = root.querySelector('#ed-form-popover');
  const sidebar = root.querySelector('#ed-sidebar');
  const stage = root.querySelector('#ed-stage');
  const imgInput = root.querySelector('#ed-img-input');
  const zoomLabelEl = root.querySelector('#ed-zoom-label');
  const fitWidthBtn = root.querySelector('#ed-fit-width');
  const findBtn = root.querySelector('#ed-find-btn');
  const findBar = root.querySelector('#ed-find-bar');
  const findInput = root.querySelector('#ed-find-input');
  const findCountEl = root.querySelector('#ed-find-count');
  const findPrevBtn = root.querySelector('#ed-find-prev');
  const findNextBtn = root.querySelector('#ed-find-next');
  const findExactEl = root.querySelector('#ed-find-exact');
  const findCloseBtn = root.querySelector('#ed-find-close');
  const findNoticeEl = root.querySelector('#ed-find-notice');

  const findIndexCache = new Map(); // pageNum -> PageTextIndex
  const findState = {
    open: false,
    query: '',
    exact: false,
    matches: [],
    activeIdx: -1,
    runId: 0,
  };

  let pageObserver = null;
  let thumbObserver = null;
  let stageResizeObserver = null;

  function cleanupObserversAndListeners() {
    if (zoomRenderTimer) clearTimeout(zoomRenderTimer);
    pageObserver?.disconnect();
    thumbObserver?.disconnect();
    stageResizeObserver?.disconnect();
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('resize', onWindowResize);
  }

  // Render Form Fields panel if AcroForm exists
  if (formFields.length > 0) {
    const formPanel = root.querySelector('#ed-form-panel');
    formPanel.innerHTML = `
      <h3 style="margin:0 0 8px;font-size:14px;">Detected Form Fields (${formFields.length})</h3>
      <p style="font-size:12px;color:var(--text-muted);margin:0 0 12px;">Fill fields below — values are written directly into the PDF form on save.</p>
      <div id="ed-form-fields-list" style="display:flex;flex-direction:column;gap:10px;"></div>
    `;
    const listEl = formPanel.querySelector('#ed-form-fields-list');
    for (const f of formFields) {
      const wrap = document.createElement('div');
      wrap.className = 'form-field';
      if (f.type === 'PDFCheckBox') {
        wrap.innerHTML = `
          <label class="checkbox-row">
            <input type="checkbox" data-fill-field="${escapeHtml(f.name)}" ${state.formValues[f.name] ? 'checked' : ''} />
            <span>${escapeHtml(f.name)}</span>
          </label>
        `;
        wrap.querySelector('input').addEventListener('change', (e) => {
          state.formValues[f.name] = e.target.checked;
        });
      } else if (f.type === 'PDFRadioGroup') {
        const optsHtml = (f.options || [])
          .map(
            (opt) => `
              <label class="checkbox-row" style="font-size:12.5px;">
                <input type="radio" name="ed-fill-radio-${escapeHtml(f.name)}" data-fill-field="${escapeHtml(f.name)}" value="${escapeHtml(opt)}" ${state.formValues[f.name] === opt ? 'checked' : ''} />
                <span>${escapeHtml(opt)}</span>
              </label>
            `
          )
          .join('');
        wrap.innerHTML = `
          <label>${escapeHtml(f.name)}</label>
          <div style="display:flex;flex-direction:column;gap:4px;">${optsHtml}</div>
        `;
        wrap.querySelectorAll('input[type="radio"]').forEach((inp) => {
          inp.addEventListener('change', (e) => {
            if (e.target.checked) state.formValues[f.name] = e.target.value;
          });
        });
      } else if (f.type === 'PDFDropdown') {
        const optsHtml = [
          `<option value="">— Select —</option>`,
          ...(f.options || []).map(
            (opt) => `<option value="${escapeHtml(opt)}" ${state.formValues[f.name] === opt ? 'selected' : ''}>${escapeHtml(opt)}</option>`
          ),
        ].join('');
        wrap.innerHTML = `
          <label>${escapeHtml(f.name)}</label>
          <select class="form-select" data-fill-field="${escapeHtml(f.name)}">${optsHtml}</select>
        `;
        wrap.querySelector('select').addEventListener('change', (e) => {
          state.formValues[f.name] = e.target.value;
        });
      } else {
        wrap.innerHTML = `
          <label>${escapeHtml(f.name)}</label>
          <input class="form-input" type="text" data-fill-field="${escapeHtml(f.name)}" value="${escapeHtml(state.formValues[f.name])}" />
        `;
        wrap.querySelector('input').addEventListener('input', (e) => {
          state.formValues[f.name] = e.target.value;
        });
      }
      listEl.appendChild(wrap);
    }
  }

  function updateToolButtons() {
    root.querySelectorAll('[data-ed-tool]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.edTool === state.tool);
    });
    renderPropbar();
    updateCursors();
  }

  function updateCursors() {
    const cursorMap = {
      select: 'default',
      text: 'text',
      whiteout: 'crosshair',
      redact: 'crosshair',
      link: 'crosshair',
      form: 'crosshair',
      highlight: 'crosshair',
      draw: 'crosshair',
      shape: 'crosshair',
      sign: 'copy',
      image: 'copy',
      stamp: 'copy',
    };
    const cur = cursorMap[state.tool] || 'default';
    const isSelect = state.tool === 'select';
    for (const pv of pageViews.values()) {
      pv.drawCanvas.style.cursor = cur;
      pv.drawCanvas.style.pointerEvents = isSelect ? 'none' : 'auto';
      pv.drawCanvas.style.touchAction = isSelect ? 'auto' : 'none';
    }
  }

  function getObjectSizePt(obj, el = null) {
    if (typeof obj.w === 'number' && typeof obj.h === 'number') {
      return { w: obj.w, h: obj.h };
    }
    const pv = pageViews.get(obj.page);
    const node = el || pv?.objLayer.querySelector(`.ed-obj[data-obj-id="${obj.id}"]`);
    if (node && node.offsetWidth > 0 && node.offsetHeight > 0) {
      const w = node.offsetWidth / state.scale;
      const h = node.offsetHeight / state.scale;
      obj.boxW = w;
      obj.boxH = h;
      return { w, h };
    }
    return { w: obj.boxW || 80, h: obj.boxH || 24 };
  }

  function getSelectedObject() {
    if (state.selectedId == null) return null;
    return state.objects.find((o) => o.id === state.selectedId) || null;
  }

  function getSelectedElement(sel = getSelectedObject()) {
    if (!sel) return null;
    const pv = pageViews.get(sel.page);
    return pv?.objLayer.querySelector(`.ed-obj[data-obj-id="${sel.id}"]`) || null;
  }

  // ==========================================================================
  // FLOATING CONTEXTUAL TOOLBAR BESIDE SELECTED OBJECT
  // ==========================================================================
  function clearAllFloatingToolbars() {
    for (const pv of pageViews.values()) {
      pv.uiLayer.innerHTML = '';
    }
  }

  function positionFloatingToolbar() {
    const sel = getSelectedObject();
    if (!sel) return;
    const pv = pageViews.get(sel.page);
    const toolbar = pv?.uiLayer.querySelector('#ed-floating-toolbar');
    const el = getSelectedElement(sel);
    if (!pv || !toolbar || !el) return;

    const wrapRect = pv.wrap.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (wrapRect.width === 0 || elRect.width === 0) return;

    const relLeft = elRect.left - wrapRect.left;
    const relTop = elRect.top - wrapRect.top;
    const relRight = elRect.right - wrapRect.left;
    const relBottom = elRect.bottom - wrapRect.top;
    const centerX = (relLeft + relRight) / 2;

    const tbW = toolbar.offsetWidth || 250;
    const tbH = toolbar.offsetHeight || 36;

    // Prefer placing cleanly above the object (clearing the 26px rotation handle);
    // flip below if near top of page, or beside if object spans vertically.
    let top = relTop - tbH - 32;
    let placement = 'above';
    if (top < 8) {
      if (relBottom + tbH + 14 <= wrapRect.height - 6) {
        top = relBottom + 12;
        placement = 'below';
      } else {
        top = Math.max(8, Math.min(wrapRect.height - tbH - 8, relTop + 8));
        placement = 'inside';
      }
    }

    let left = Math.round(centerX - tbW / 2);
    if (placement === 'inside' && relRight + tbW + 16 <= wrapRect.width) {
      left = Math.round(relRight + 12);
    } else {
      left = Math.max(6, Math.min(Math.round(wrapRect.width - tbW - 6), left));
    }

    toolbar.style.left = `${left}px`;
    toolbar.style.top = `${Math.round(top)}px`;
    positionFormPopover();
  }

  function positionFormPopover() {
    if (!formPopover || formPopover.classList.contains('hidden')) return;
    const sel = getSelectedObject();
    if (!sel || sel.type !== 'form') return;
    const el = getSelectedElement(sel);
    if (!el || !editorBody || !stage) return;

    const bodyRect = editorBody.getBoundingClientRect();
    const stageRect = stage.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (bodyRect.width === 0 || elRect.width === 0) return;

    const pad = 10;
    const gap = 12;
    const popW = formPopover.offsetWidth || 264;
    const popH = formPopover.offsetHeight || 220;

    const minX = stageRect.left - bodyRect.left + pad;
    const maxX = stageRect.right - bodyRect.left - pad;
    const minY = stageRect.top - bodyRect.top + pad;
    const maxY = stageRect.bottom - bodyRect.top - pad;

    const elLeft = elRect.left - bodyRect.left;
    const elRight = elRect.right - bodyRect.left;
    const elTop = elRect.top - bodyRect.top;
    const elBottom = elRect.bottom - bodyRect.top;

    let left;
    let top;

    if (elRight + gap + popW <= maxX) {
      // Place to the right of the selected field
      left = elRight + gap;
      top = Math.max(minY, Math.min(Math.max(minY, maxY - popH), elTop));
    } else if (elLeft - gap - popW >= minX) {
      // Otherwise place to the left of the selected field
      left = elLeft - gap - popW;
      top = Math.max(minY, Math.min(Math.max(minY, maxY - popH), elTop));
    } else {
      // Otherwise place below the selected field (never sliding up over the field)
      left = Math.max(minX, Math.min(Math.max(minX, maxX - popW), elLeft));
      top = elBottom + gap;
    }

    formPopover.style.right = 'auto';
    formPopover.style.left = `${Math.round(left)}px`;
    formPopover.style.top = `${Math.round(top)}px`;
  }

  function updateFloatingAngleBadge() {
    const sel = getSelectedObject();
    if (!sel) return;
    const pv = pageViews.get(sel.page);
    const badge = pv?.uiLayer.querySelector('[data-ft-action="rot-reset"]');
    if (badge) {
      const deg = normalizeAngle(sel.rotation || 0);
      badge.textContent = `${deg}°`;
    }
  }

  function renderFloatingToolbar() {
    clearAllFloatingToolbars();
    const sel = getSelectedObject();
    if (!sel) return;
    const pv = pageViews.get(sel.page);
    const el = getSelectedElement(sel);
    if (!pv || !el) return;

    const toolbar = document.createElement('div');
    toolbar.id = 'ed-floating-toolbar';
    toolbar.className = 'ed-floating-toolbar';
    toolbar.setAttribute('role', 'toolbar');
    toolbar.setAttribute('aria-label', 'Selected object actions');

    const rotDeg = normalizeAngle(sel.rotation || 0);
    let contextHtml = '';

    if (sel.type === 'text') {
      const isEditing = typeof el.__isEditing === 'function' && el.__isEditing();
      contextHtml = `
        ${!isEditing ? `<button type="button" class="ft-btn" data-ft-action="edit-text" title="Edit Text (Double-click)">${FT_ICONS.edit}<span>Edit</span></button>` : ''}
        <button type="button" class="ft-btn" data-ft-action="size-dec" title="Decrease Font Size">&minus;</button>
        <span class="ft-badge" data-ft-role="font-size">${Math.round(sel.fontSize)}pt</span>
        <button type="button" class="ft-btn" data-ft-action="size-inc" title="Increase Font Size">+</button>
        <button type="button" class="ft-btn ${sel.bold ? 'active' : ''}" data-ft-action="bold" title="Bold"><strong>B</strong></button>
        <button type="button" class="ft-btn ${sel.italic ? 'active' : ''}" data-ft-action="italic" title="Italic"><em>I</em></button>
        <input type="color" class="ft-color" data-ft-action="color" value="${sel.color || '#111816'}" title="Text Color" />
        <span class="ft-divider"></span>
      `;
    } else if (sel.type === 'rect' || sel.type === 'redact') {
      contextHtml = `
        <input type="color" class="ft-color" data-ft-action="fill-color" value="${sel.fill || '#000000'}" title="Fill Color" />
        <span class="ft-divider"></span>
      `;
    } else if (sel.type === 'stamp') {
      contextHtml = `
        <input type="color" class="ft-color" data-ft-action="stamp-color" value="${sel.color || '#059669'}" title="Stamp Color" />
        <span class="ft-divider"></span>
      `;
    }

    toolbar.innerHTML = `
      ${contextHtml}
      <button type="button" class="ft-btn" data-ft-action="rot-ccw" title="Rotate -15°">${FT_ICONS.rotCcw}</button>
      <button type="button" class="ft-btn ft-angle-btn" data-ft-action="rot-reset" title="Current angle (click to reset to 0°)">${rotDeg}°</button>
      <button type="button" class="ft-btn" data-ft-action="rot-cw" title="Rotate +15°">${FT_ICONS.rotCw}</button>
      <span class="ft-divider"></span>
      <button type="button" class="ft-btn" data-ft-action="duplicate" title="Duplicate (Ctrl+D)">${FT_ICONS.duplicate}</button>
      <button type="button" class="ft-btn" data-ft-action="copy" title="Copy (Ctrl+C)">${FT_ICONS.copy}</button>
      ${state.clipboardObj ? `<button type="button" class="ft-btn" data-ft-action="paste" title="Paste (Ctrl+V)">${FT_ICONS.paste}</button>` : ''}
      <button type="button" class="ft-btn ft-btn-danger" data-ft-action="delete" title="Delete (Del)">${FT_ICONS.trash}</button>
    `;

    // Prevent clicks on toolbar buttons from stealing text editor selection or triggering canvas actions
    toolbar.addEventListener('pointerdown', (e) => {
      e.stopPropagation();
      if (e.target.tagName !== 'INPUT') {
        e.preventDefault();
      }
    });

    toolbar.addEventListener('click', (e) => {
      e.stopPropagation();
      const btn = e.target.closest('[data-ft-action]');
      if (!btn || btn.tagName === 'INPUT') return;
      const action = btn.dataset.ftAction;
      if (action === 'edit-text') {
        el.__enterEditing?.();
        renderFloatingToolbar();
      } else if (action === 'size-dec' || action === 'size-inc') {
        snapshot();
        const delta = action === 'size-inc' ? 2 : -2;
        sel.fontSize = Math.max(6, Math.min(96, (sel.fontSize || 16) + delta));
        state.fontSize = sel.fontSize;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        const badge = toolbar.querySelector('[data-ft-role="font-size"]');
        if (badge) badge.textContent = `${Math.round(sel.fontSize)}pt`;
        const pSize = propbar.querySelector('#p-size');
        if (pSize) pSize.value = String(sel.fontSize);
        positionFloatingToolbar();
      } else if (action === 'bold') {
        snapshot();
        sel.bold = !sel.bold;
        state.fontBold = sel.bold;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        btn.classList.toggle('active', sel.bold);
        renderPropbar();
        positionFloatingToolbar();
      } else if (action === 'italic') {
        snapshot();
        sel.italic = !sel.italic;
        state.fontItalic = sel.italic;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        btn.classList.toggle('active', sel.italic);
        renderPropbar();
        positionFloatingToolbar();
      } else if (action === 'rot-ccw') {
        rotateSelectedBy(-15);
      } else if (action === 'rot-cw') {
        rotateSelectedBy(15);
      } else if (action === 'rot-reset') {
        if ((sel.rotation || 0) !== 0) {
          snapshot();
          applyRotationInPlace(sel, 0);
        }
      } else if (action === 'duplicate') {
        duplicateSelected();
      } else if (action === 'copy') {
        copySelected();
      } else if (action === 'paste') {
        pasteClipboard();
      } else if (action === 'delete') {
        deleteSelected();
      }
    });

    const colorInput = toolbar.querySelector('input[type="color"]');
    if (colorInput) {
      let pushedColorSnap = false;
      colorInput.addEventListener('input', (e) => {
        if (!pushedColorSnap) {
          pushedColorSnap = true;
          snapshot();
        }
        const val = e.target.value;
        if (sel.type === 'text') {
          sel.color = val;
          state.color = val;
          updateTextObjectStylesInPlace(stage, sel, state.scale);
          const pCol = propbar.querySelector('#p-color');
          if (pCol) pCol.value = val;
        } else if (sel.type === 'rect' || sel.type === 'redact') {
          sel.fill = val;
          el.style.background = val;
          const pFill = propbar.querySelector('#p-redact-fill, #p-fill');
          if (pFill) pFill.value = val;
        } else if (sel.type === 'stamp') {
          sel.color = val;
          state.color = val;
          el.style.color = val;
          if (sel.bordered) el.style.borderColor = val;
        }
      });
      colorInput.addEventListener('change', () => {
        pushedColorSnap = false;
      });
    }

    pv.uiLayer.appendChild(toolbar);
    positionFloatingToolbar();
  }

  // ==========================================================================
  // OBJECT ACTIONS: ROTATE, DUPLICATE, COPY, PASTE, NUDGE, DELETE
  // ==========================================================================
  function applyRotationInPlace(obj, angleDeg) {
    const norm = normalizeAngle(angleDeg);
    obj.rotation = norm;
    const el = getSelectedElement(obj);
    if (el) {
      el.style.transformOrigin = 'center center';
      el.style.transform = norm ? `rotate(${norm}deg)` : '';
    }
    updateFloatingAngleBadge();
    positionFloatingToolbar();
  }

  function rotateSelectedBy(deltaDeg) {
    const sel = getSelectedObject();
    if (!sel) return;
    snapshot();
    applyRotationInPlace(sel, (sel.rotation || 0) + deltaDeg);
  }

  function cloneAndPlaceObject(sourceObj, targetPage, offsetX, offsetY) {
    const copy = JSON.parse(JSON.stringify(sourceObj));
    copy.id = nextObjId++;
    copy.page = targetPage;
    if (copy.type === 'link') {
      delete copy.origAnnotIndex;
      copy.dirty = true;
    } else if (copy.type === 'form') {
      const formObjs = state.objects.filter((o) => o.type === 'form');
      if (copy.fieldKind === 'radio') {
        copy.radioValue = generateUniqueRadioOption(copy.fieldName || 'radio_group_1', formObjs);
        copy.checked = false;
      } else {
        copy.fieldName = generateUniqueFieldName(copy.fieldKind || 'field', formObjs, existingFieldNameSet);
      }
    }
    const dim = state.pageDims[targetPage] || { widthPt: 595, heightPt: 842 };
    const { w, h } = getObjectSizePt(sourceObj);
    const maxX = Math.max(0, dim.widthPt - Math.min(dim.widthPt * 0.8, w));
    const maxY = Math.max(0, dim.heightPt - Math.min(dim.heightPt * 0.8, h));
    copy.x = Math.max(0, Math.min(maxX, (sourceObj.x || 0) + offsetX));
    copy.y = Math.max(0, Math.min(maxY, (sourceObj.y || 0) + offsetY));
    return copy;
  }

  function duplicateSelected() {
    const sel = getSelectedObject();
    if (!sel) return;
    snapshot();
    const dup = cloneAndPlaceObject(sel, sel.page, 14, 14);
    state.objects.push(dup);
    state.selectedId = dup.id;
    renderPageObjects(dup.page);
    renderPropbar();
  }

  function copySelected() {
    const sel = getSelectedObject();
    if (!sel) return;
    // Sync latest measured dimensions before cloning
    getObjectSizePt(sel);
    state.clipboardObj = JSON.parse(JSON.stringify(sel));
    state.pasteCount = 0;
    renderFloatingToolbar();
    showToast('Copied object', 'info');
  }

  function pasteClipboard() {
    if (!state.clipboardObj) return;
    snapshot();
    const targetPage = state.currentPage || state.clipboardObj.page || 1;
    state.pasteCount += 1;
    const offset = targetPage === state.clipboardObj.page ? 14 * state.pasteCount : 0;
    const pasted = cloneAndPlaceObject(state.clipboardObj, targetPage, offset, offset);
    state.objects.push(pasted);
    state.selectedId = pasted.id;
    state.tool = 'select';
    renderPageObjects(targetPage);
    updateToolButtons();
  }

  function nudgeSelected(dxPt, dyPt) {
    const sel = getSelectedObject();
    if (!sel) return;
    const now = Date.now();
    if (lastNudgeObjId !== sel.id || now - lastNudgeTime > 600) {
      snapshot();
    }
    lastNudgeObjId = sel.id;
    lastNudgeTime = now;

    const el = getSelectedElement(sel);
    const dim = state.pageDims[sel.page] || { widthPt: 595, heightPt: 842 };
    const { w, h } = getObjectSizePt(sel, el);
    sel.x = Math.max(0, Math.min(Math.max(0, dim.widthPt - w), sel.x + dxPt));
    sel.y = Math.max(0, Math.min(Math.max(0, dim.heightPt - h), sel.y + dyPt));
    if (sel.type === 'link') sel.dirty = true;
    if (el) {
      el.style.left = `${sel.x * state.scale}px`;
      el.style.top = `${sel.y * state.scale}px`;
    }
    positionFloatingToolbar();
  }

  function renderPropbar() {
    const sel = getSelectedObject();
    let html = '';

    if (state.tool === 'text' || sel?.type === 'text') {
      const ff = sel?.fontFamily || state.fontFamily;
      const fs = sel?.fontSize || state.fontSize;
      const col = sel?.color || state.color;
      const bold = sel ? !!sel.bold : state.fontBold;
      const italic = sel ? !!sel.italic : state.fontItalic;
      html = `
        <span class="prop-item"><label>Font</label>
          <select class="prop-select" id="p-font">
            <option value="Helvetica" ${ff === 'Helvetica' ? 'selected' : ''}>Helvetica (Sans)</option>
            <option value="Times" ${ff === 'Times' ? 'selected' : ''}>Times (Serif)</option>
            <option value="Courier" ${ff === 'Courier' ? 'selected' : ''}>Courier (Mono)</option>
          </select>
        </span>
        <span class="prop-item"><label>Size</label>
          <input class="prop-input" id="p-size" type="number" min="6" max="96" value="${fs}" style="width:62px;" />
        </span>
        <span class="prop-item"><label>Color</label>
          <input class="prop-color" id="p-color" type="color" value="${col}" />
        </span>
        <button class="btn btn-sm ${bold ? 'btn-primary' : 'btn-secondary'}" id="p-bold"><strong>B</strong></button>
        <button class="btn btn-sm ${italic ? 'btn-primary' : 'btn-secondary'}" id="p-italic"><em>I</em></button>
        <span style="color:var(--text-muted);margin-left:auto;">${
          sel?.type === 'text'
            ? 'Drag to align • Arrow keys nudge (Shift 10pt) • Double-click to edit'
            : 'Click or tap anywhere on a page to place text'
        }</span>
      `;
    } else if (state.tool === 'whiteout') {
      html = `
        <span class="prop-item"><label>Cover Color</label>
          <input class="prop-color" id="p-fill" type="color" value="${state.fillColor}" />
        </span>
        <button class="btn btn-secondary btn-sm" id="p-white-preset">White (#FFF)</button>
        <span style="color:var(--text-muted);margin-left:auto;">Cover-only — visually hides content without removing underlying text. Use <strong>Redact</strong> to permanently delete text.</span>
      `;
    } else if (state.tool === 'link' || sel?.type === 'link') {
      const lKind = sel?.type === 'link' ? sel.linkKind : state.linkKind;
      const lUrl = sel?.type === 'link' ? sel.url : state.linkUrl;
      const lPage = sel?.type === 'link' ? sel.targetPage : state.linkTargetPage;
      const lBorder = sel?.type === 'link' ? Boolean(sel.showBorder) : Boolean(state.linkShowBorder);
      const urlCheck = lKind === 'web' && lUrl && lUrl !== 'https://'
        ? validateLinkUrl(lUrl)
        : { ok: true };
      html = `
        <span class="prop-item"><label>Link Type</label>
          <select class="prop-select" id="p-link-kind">
            <option value="web" ${lKind === 'web' ? 'selected' : ''}>Web URL (http/https/mailto)</option>
            <option value="page" ${lKind === 'page' ? 'selected' : ''}>Page Link</option>
          </select>
        </span>
        ${lKind === 'web' ? `
          <span class="prop-item"><label>URL</label>
            <input class="prop-input" id="p-link-url" type="text" value="${escapeHtml(lUrl)}" placeholder="https://example.com or mailto:user@example.com" style="width:260px;" />
          </span>
        ` : `
          <span class="prop-item"><label>Target Page</label>
            <input class="prop-input" id="p-link-page" type="number" min="1" max="${state.numPages}" value="${lPage}" style="width:72px;" />
            <span style="color:var(--text-muted);font-size:12px;">of ${state.numPages}</span>
          </span>
        `}
        <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--text-secondary);cursor:pointer;">
          <input type="checkbox" id="p-link-border" ${lBorder ? 'checked' : ''} />
          <span>Border</span>
        </label>
        <span id="p-link-error" style="color:var(--danger);font-weight:600;font-size:12px;${urlCheck.ok ? 'display:none;' : ''}">${urlCheck.ok ? '' : escapeHtml(urlCheck.error)}</span>
        <span style="color:var(--text-muted);margin-left:auto;">${sel?.type === 'link' ? 'Edit selected link or drag to move/resize' : 'Drag on a page to place a clickable link'}</span>
      `;
    } else if (state.tool === 'form' || sel?.type === 'form') {
      const nextKind = state.formFieldKind;
      if (state.tool === 'form') {
        html = `
          <span class="prop-item"><label>Next Field</label>
            <select class="prop-select" id="p-form-kind">
              <option value="text" ${nextKind === 'text' ? 'selected' : ''}>Text Field</option>
              <option value="checkbox" ${nextKind === 'checkbox' ? 'selected' : ''}>Checkbox</option>
              <option value="radio" ${nextKind === 'radio' ? 'selected' : ''}>Radio Button</option>
              <option value="dropdown" ${nextKind === 'dropdown' ? 'selected' : ''}>Dropdown</option>
            </select>
          </span>
          ${nextKind === 'radio' ? `
            <span class="prop-item"><label>Next Group</label>
              <input class="prop-input" id="p-form-group-default" type="text" value="${escapeHtml(state.formRadioGroup)}" style="width:130px;" />
            </span>
          ` : ''}
          <span style="color:var(--text-muted);margin-left:auto;font-size:12px;">Click or drag on a page to place a ${nextKind} field</span>
        `;
      } else {
        html = `<span style="color:var(--text-muted);">Editing selected ${escapeHtml(sel.fieldKind)} field — drag to move or resize</span>`;
      }
    } else if (state.tool === 'redact' || sel?.type === 'redact') {
      const rCol = sel?.type === 'redact' ? sel.fill : state.redactColor;
      html = `
        <span class="prop-item"><label>Redact Color</label>
          <input class="prop-color" id="p-redact-fill" type="color" value="${rCol}" />
        </span>
        <button class="btn btn-secondary btn-sm" id="p-redact-black">Black (#000)</button>
        <span id="p-redact-warning" style="color:var(--danger);font-weight:600;margin-left:auto;">Redacted pages become images; all text on those pages will no longer be selectable.</span>
      `;
    } else if (state.tool === 'highlight') {
      html = `
        <span class="prop-item"><label>Highlight Color</label>
          <input class="prop-color" id="p-hl-color" type="color" value="${state.highlightColor}" />
        </span>
        <button class="btn btn-secondary btn-sm" data-hl="#fde047">Yellow</button>
        <button class="btn btn-secondary btn-sm" data-hl="#86efac">Green</button>
        <button class="btn btn-secondary btn-sm" data-hl="#93c5fd">Blue</button>
        <button class="btn btn-secondary btn-sm" data-hl="#fda4af">Pink</button>
        <span style="color:var(--text-muted);margin-left:auto;">Drag across text to highlight</span>
      `;
    } else if (state.tool === 'draw') {
      html = `
        <span class="prop-item"><label>Ink Color</label>
          <input class="prop-color" id="p-color" type="color" value="${state.color}" />
        </span>
        <span class="prop-item"><label>Thickness</label>
          <input class="prop-input" id="p-stroke" type="number" min="1" max="20" step="0.5" value="${state.strokeWidth}" style="width:62px;" />
        </span>
        <span style="color:var(--text-muted);margin-left:auto;">Draw freehand with mouse, touch, or pen</span>
      `;
    } else if (state.tool === 'shape') {
      html = `
        <span class="prop-item"><label>Shape</label>
          <select class="prop-select" id="p-shape">
            <option value="rect" ${state.shapeKind === 'rect' ? 'selected' : ''}>Rectangle</option>
            <option value="circle" ${state.shapeKind === 'circle' ? 'selected' : ''}>Ellipse / Circle</option>
            <option value="line" ${state.shapeKind === 'line' ? 'selected' : ''}>Line</option>
            <option value="arrow" ${state.shapeKind === 'arrow' ? 'selected' : ''}>Arrow</option>
          </select>
        </span>
        <span class="prop-item"><label>Stroke</label>
          <input class="prop-color" id="p-color" type="color" value="${state.color}" />
        </span>
        <span class="prop-item"><label>Width</label>
          <input class="prop-input" id="p-stroke" type="number" min="1" max="16" value="${state.strokeWidth}" style="width:58px;" />
        </span>
        <span style="color:var(--text-muted);margin-left:auto;">Drag on a page to draw shape</span>
      `;
    } else if (state.tool === 'sign') {
      html = `
        <button class="btn btn-primary btn-sm" id="p-open-sig-modal">+ Create / Choose Signature</button>
        <span style="color:var(--text-muted);">${
          state.pendingImageDataUrl
            ? 'Signature ready — click or tap anywhere on a page to place it!'
            : 'Create or pick a signature, then click on the page to place it.'
        }</span>
      `;
    } else if (state.tool === 'image') {
      html = `
        <button class="btn btn-primary btn-sm" id="p-pick-img">Choose Image (PNG/JPG)</button>
        <span style="color:var(--text-muted);">${
          state.pendingImageDataUrl
            ? 'Image loaded — click or tap anywhere on a page to stamp it!'
            : 'Choose an image or logo to insert onto any page.'
        }</span>
      `;
    } else if (state.tool === 'stamp') {
      const presets = ['APPROVED', 'CONFIDENTIAL', 'DRAFT', 'PAID', '✓', '✗', new Date().toISOString().slice(0, 10)];
      html = `
        <span class="prop-item"><label>Stamp</label>
          <select class="prop-select" id="p-stamp">
            ${presets.map((p) => `<option value="${escapeHtml(p)}" ${state.stampText === p ? 'selected' : ''}>${escapeHtml(p)}</option>`).join('')}
          </select>
        </span>
        <span class="prop-item"><label>Color</label>
          <input class="prop-color" id="p-color" type="color" value="${state.color}" />
        </span>
        <span style="color:var(--text-muted);margin-left:auto;">Click or tap anywhere on a page to place stamp</span>
      `;
    } else {
      html = `
        <span style="color:var(--text-secondary);">Select any element for quick actions • <strong>Arrows</strong> nudge • <strong>Ctrl+D</strong> duplicate • <strong>Ctrl+C/V</strong> copy/paste • <strong>Ctrl+Scroll</strong> zoom</span>
      `;
    }

    if (sel) {
      html += `<button class="btn btn-danger btn-sm" id="p-delete-sel" style="margin-left:8px;">Delete Selected</button>`;
    }

    propbar.innerHTML = html;

    // Bind property listeners
    propbar.querySelector('#p-font')?.addEventListener('change', (e) => {
      state.fontFamily = e.target.value;
      if (sel?.type === 'text') {
        snapshot();
        sel.fontFamily = e.target.value;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        positionFloatingToolbar();
      }
    });
    const applySizeChange = (e, recordSnapshot) => {
      const v = Math.max(6, Math.min(96, parseInt(e.target.value, 10) || 16));
      state.fontSize = v;
      if (sel?.type === 'text') {
        if (recordSnapshot) snapshot();
        sel.fontSize = v;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        const pv = pageViews.get(sel.page);
        const badge = pv?.uiLayer.querySelector('[data-ft-role="font-size"]');
        if (badge) badge.textContent = `${Math.round(v)}pt`;
        positionFloatingToolbar();
      }
    };
    propbar.querySelector('#p-size')?.addEventListener('input', (e) => applySizeChange(e, false));
    propbar.querySelector('#p-size')?.addEventListener('change', (e) => applySizeChange(e, true));
    propbar.querySelector('#p-color')?.addEventListener('input', (e) => {
      state.color = e.target.value;
      if (sel?.type === 'text') {
        sel.color = e.target.value;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        const pv = pageViews.get(sel.page);
        const ftCol = pv?.uiLayer.querySelector('.ft-color');
        if (ftCol) ftCol.value = e.target.value;
      } else if (sel) {
        sel.color = e.target.value;
        renderPageObjects(sel.page);
      }
    });
    const boldBtn = propbar.querySelector('#p-bold');
    boldBtn?.addEventListener('pointerdown', (e) => e.preventDefault());
    boldBtn?.addEventListener('click', () => {
      state.fontBold = !state.fontBold;
      if (sel?.type === 'text') {
        snapshot();
        sel.bold = !sel.bold;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        boldBtn.className = `btn btn-sm ${sel.bold ? 'btn-primary' : 'btn-secondary'}`;
        renderFloatingToolbar();
      } else {
        renderPropbar();
      }
    });
    const italicBtn = propbar.querySelector('#p-italic');
    italicBtn?.addEventListener('pointerdown', (e) => e.preventDefault());
    italicBtn?.addEventListener('click', () => {
      state.fontItalic = !state.fontItalic;
      if (sel?.type === 'text') {
        snapshot();
        sel.italic = !sel.italic;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        italicBtn.className = `btn btn-sm ${sel.italic ? 'btn-primary' : 'btn-secondary'}`;
        renderFloatingToolbar();
      } else {
        renderPropbar();
      }
    });
    propbar.querySelector('#p-fill')?.addEventListener('input', (e) => { state.fillColor = e.target.value; });
    propbar.querySelector('#p-white-preset')?.addEventListener('click', () => { state.fillColor = '#ffffff'; renderPropbar(); });
    propbar.querySelector('#p-redact-fill')?.addEventListener('input', (e) => {
      state.redactColor = e.target.value;
      if (sel?.type === 'redact') { sel.fill = e.target.value; renderPageObjects(sel.page); }
    });
    propbar.querySelector('#p-redact-black')?.addEventListener('click', () => {
      state.redactColor = '#000000';
      if (sel?.type === 'redact') { snapshot(); sel.fill = '#000000'; renderPageObjects(sel.page); }
      renderPropbar();
    });
    propbar.querySelector('#p-link-kind')?.addEventListener('change', (e) => {
      state.linkKind = e.target.value;
      if (sel?.type === 'link') {
        snapshot();
        sel.linkKind = e.target.value;
        if (sel.linkKind === 'page' && (!sel.targetPage || sel.targetPage < 1 || sel.targetPage > state.numPages)) {
          sel.targetPage = Math.min(state.numPages, Math.max(1, state.linkTargetPage || 1));
        }
        if (sel.linkKind === 'web' && !sel.url) {
          sel.url = state.linkUrl || 'https://';
        }
        sel.dirty = true;
        renderPageObjects(sel.page);
      }
      renderPropbar();
    });
    propbar.querySelector('#p-link-url')?.addEventListener('input', (e) => {
      const val = e.target.value;
      state.linkUrl = val;
      const check = validateLinkUrl(val);
      const errEl = propbar.querySelector('#p-link-error');
      if (errEl) {
        if (!check.ok) {
          errEl.textContent = check.error;
          errEl.style.display = '';
        } else {
          errEl.textContent = '';
          errEl.style.display = 'none';
        }
      }
      if (sel?.type === 'link') {
        sel.url = val;
        sel.dirty = true;
        const el = getSelectedElement(sel);
        if (el) {
          el.classList.toggle('invalid', !check.ok);
          const badge = el.querySelector('.ed-link-badge');
          if (badge) badge.textContent = val.trim() || 'URL…';
        }
      }
    });
    propbar.querySelector('#p-link-url')?.addEventListener('change', (e) => {
      const check = validateLinkUrl(e.target.value);
      if (!check.ok) {
        showToast(check.error, 'error');
      }
    });
    propbar.querySelector('#p-link-page')?.addEventListener('change', (e) => {
      const n = Math.max(1, Math.min(state.numPages, parseInt(e.target.value, 10) || 1));
      e.target.value = String(n);
      state.linkTargetPage = n;
      if (sel?.type === 'link') {
        snapshot();
        sel.targetPage = n;
        sel.dirty = true;
        renderPageObjects(sel.page);
      }
    });
    propbar.querySelector('#p-link-border')?.addEventListener('change', (e) => {
      state.linkShowBorder = e.target.checked;
      if (sel?.type === 'link') {
        snapshot();
        sel.showBorder = e.target.checked;
        sel.dirty = true;
        renderPageObjects(sel.page);
      }
    });
    if (formPopover) {
      if (sel?.type === 'form') {
        const selKind = sel.fieldKind;
        const kindLabel =
          selKind === 'text'
            ? 'Text Field'
            : selKind === 'checkbox'
            ? 'Checkbox'
            : selKind === 'radio'
            ? 'Radio Button'
            : 'Dropdown';
        const formObjs = state.objects.filter((o) => o.type === 'form');
        const formCheck = validateFormFieldObjects(formObjs, existingFieldNameSet);
        const showErr = !formCheck.ok && formCheck.obj?.id === sel.id;

        formPopover.innerHTML = `
          <div class="ed-form-popover-head">
            <span>${kindLabel}</span>
            <button type="button" class="icon-btn" id="p-form-pop-close" title="Close properties" aria-label="Close properties" style="width:22px;height:22px;font-size:15px;">&times;</button>
          </div>
          <div class="ed-form-popover-field">
            <label for="p-form-name">${selKind === 'radio' ? 'Group Name' : 'Field Name'}</label>
            <input class="prop-input" id="p-form-name" type="text" value="${escapeHtml(sel.fieldName || '')}" />
          </div>
          ${selKind === 'text' ? `
            <div class="ed-form-popover-field">
              <label for="p-form-default">Default Value</label>
              <input class="prop-input" id="p-form-default" type="text" value="${escapeHtml(sel.defaultValue || '')}" placeholder="Default text (Nepali/English)" />
            </div>
            <div class="ed-form-popover-row">
              <span class="prop-item"><label for="p-form-fontsize">Size</label>
                <input class="prop-input" id="p-form-fontsize" type="number" min="6" max="48" value="${sel.fontSize || 12}" style="width:58px;" />
              </span>
              <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
                <input type="checkbox" id="p-form-multiline" ${sel.multiline ? 'checked' : ''} /><span>Multiline</span>
              </label>
            </div>
          ` : ''}
          ${selKind === 'checkbox' ? `
            <div class="ed-form-popover-row">
              <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
                <input type="checkbox" id="p-form-checked" ${sel.checked ? 'checked' : ''} /><span>Checked</span>
              </label>
            </div>
          ` : ''}
          ${selKind === 'radio' ? `
            <div class="ed-form-popover-field">
              <label for="p-form-radio-val">Option Value</label>
              <input class="prop-input" id="p-form-radio-val" type="text" value="${escapeHtml(sel.radioValue || '')}" />
            </div>
            <div class="ed-form-popover-row">
              <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
                <input type="checkbox" id="p-form-checked" ${sel.checked ? 'checked' : ''} /><span>Selected</span>
              </label>
            </div>
          ` : ''}
          ${selKind === 'dropdown' ? `
            <div class="ed-form-popover-field">
              <label for="p-form-options">Options</label>
              <textarea class="prop-input" id="p-form-options" rows="3" placeholder="One option per line (commas also accepted)" style="min-height:58px;resize:vertical;font-family:inherit;line-height:1.35;">${escapeHtml(sel.optionsText || '')}</textarea>
              <span class="prop-hint" style="font-size:11px;color:var(--text-muted);">One option per line (commas also accepted)</span>
            </div>
            <div class="ed-form-popover-field">
              <label for="p-form-default">Default Selected</label>
              <input class="prop-input" id="p-form-default" type="text" value="${escapeHtml(sel.defaultValue || '')}" />
            </div>
          ` : ''}
          <div class="ed-form-popover-row">
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
              <input type="checkbox" id="p-form-required" ${sel.required ? 'checked' : ''} /><span>Required</span>
            </label>
            <label style="display:inline-flex;align-items:center;gap:4px;font-size:12px;cursor:pointer;">
              <input type="checkbox" id="p-form-readonly" ${sel.readOnly ? 'checked' : ''} /><span>Read-only</span>
            </label>
          </div>
          <span id="p-form-error" style="color:var(--danger);font-weight:600;font-size:12px;${showErr ? '' : 'display:none;'}">${showErr ? escapeHtml(formCheck.error) : ''}</span>
        `;
        formPopover.classList.remove('hidden');
        positionFormPopover();
      } else {
        formPopover.classList.add('hidden');
        formPopover.innerHTML = '';
      }
    }

    const syncFormValidationUI = () => {
      const formObjs = state.objects.filter((o) => o.type === 'form');
      const check = validateFormFieldObjects(formObjs, existingFieldNameSet);
      const errEl = formPopover?.querySelector('#p-form-error') || propbar.querySelector('#p-form-error');
      if (errEl) {
        if (!check.ok) {
          errEl.textContent = check.error;
          errEl.style.display = '';
        } else {
          errEl.textContent = '';
          errEl.style.display = 'none';
        }
      }
      if (sel?.type === 'form') {
        const el = getSelectedElement(sel);
        if (el) {
          el.classList.toggle('invalid', !check.ok && check.obj?.id === sel.id);
          const badge = el.querySelector('.ed-form-badge');
          if (badge) {
            badge.textContent = sel.fieldKind === 'radio'
              ? `${sel.fieldName || '(unnamed)'}: ${sel.radioValue || '?'}`
              : (sel.fieldName || '(unnamed)');
          }
          const prev = el.querySelector('.ed-form-preview');
          if (prev) {
            if (sel.fieldKind === 'text') prev.textContent = sel.defaultValue || 'Text Field';
            else if (sel.fieldKind === 'checkbox') prev.textContent = sel.checked ? '☑' : '☐';
            else if (sel.fieldKind === 'radio') prev.textContent = sel.checked ? '◉' : '○';
            else if (sel.fieldKind === 'dropdown') {
              const opts = parseDropdownOptions(sel.optionsText);
              prev.textContent = `${sel.defaultValue || opts[0] || 'Dropdown'} ▾`;
            }
          }
        }
      }
    };
    propbar.querySelector('#p-form-kind')?.addEventListener('change', (e) => {
      state.formFieldKind = e.target.value;
      renderPropbar();
    });
    propbar.querySelector('#p-form-group-default')?.addEventListener('input', (e) => {
      state.formRadioGroup = e.target.value;
    });
    formPopover?.querySelector('#p-form-pop-close')?.addEventListener('click', () => {
      selectObjectInPlace(null);
    });
    formPopover?.querySelector('#p-form-name')?.addEventListener('input', (e) => {
      if (sel?.type !== 'form') return;
      sel.fieldName = e.target.value;
      if (sel.fieldKind === 'radio') state.formRadioGroup = e.target.value;
      syncFormValidationUI();
    });
    formPopover?.querySelector('#p-form-default')?.addEventListener('input', (e) => {
      if (sel?.type !== 'form') return;
      sel.defaultValue = e.target.value;
      syncFormValidationUI();
    });
    formPopover?.querySelector('#p-form-fontsize')?.addEventListener('change', (e) => {
      if (sel?.type !== 'form') return;
      snapshot();
      sel.fontSize = Math.max(6, Math.min(48, parseInt(e.target.value, 10) || 12));
      state.formFontSize = sel.fontSize;
    });
    formPopover?.querySelector('#p-form-multiline')?.addEventListener('change', (e) => {
      if (sel?.type !== 'form') return;
      snapshot();
      sel.multiline = e.target.checked;
    });
    formPopover?.querySelector('#p-form-checked')?.addEventListener('change', (e) => {
      if (sel?.type !== 'form') return;
      snapshot();
      if (sel.fieldKind === 'radio' && e.target.checked) {
        for (const o of state.objects) {
          if (o.type === 'form' && o.fieldKind === 'radio' && o.fieldName === sel.fieldName && o.id !== sel.id) {
            o.checked = false;
            renderPageObjects(o.page);
          }
        }
      }
      sel.checked = e.target.checked;
      syncFormValidationUI();
    });
    formPopover?.querySelector('#p-form-radio-val')?.addEventListener('input', (e) => {
      if (sel?.type !== 'form') return;
      sel.radioValue = e.target.value;
      syncFormValidationUI();
    });
    formPopover?.querySelector('#p-form-options')?.addEventListener('input', (e) => {
      if (sel?.type !== 'form') return;
      sel.optionsText = e.target.value;
      syncFormValidationUI();
    });
    formPopover?.querySelector('#p-form-required')?.addEventListener('change', (e) => {
      if (sel?.type !== 'form') return;
      snapshot();
      sel.required = e.target.checked;
    });
    formPopover?.querySelector('#p-form-readonly')?.addEventListener('change', (e) => {
      if (sel?.type !== 'form') return;
      snapshot();
      sel.readOnly = e.target.checked;
    });
    propbar.querySelector('#p-hl-color')?.addEventListener('input', (e) => { state.highlightColor = e.target.value; });
    propbar.querySelectorAll('[data-hl]').forEach((b) => b.addEventListener('click', () => { state.highlightColor = b.dataset.hl; renderPropbar(); }));
    propbar.querySelector('#p-stroke')?.addEventListener('change', (e) => { state.strokeWidth = parseFloat(e.target.value) || 2; });
    propbar.querySelector('#p-shape')?.addEventListener('change', (e) => { state.shapeKind = e.target.value; });
    propbar.querySelector('#p-stamp')?.addEventListener('change', (e) => { state.stampText = e.target.value; });
    propbar.querySelector('#p-open-sig-modal')?.addEventListener('click', () => openSignatureModal((dataUrl) => {
      state.pendingImageDataUrl = dataUrl;
      state.tool = 'sign';
      updateToolButtons();
      showToast('Signature ready — click anywhere on a page to place it!', 'success');
    }));
    propbar.querySelector('#p-pick-img')?.addEventListener('click', () => imgInput.click());
    propbar.querySelector('#p-delete-sel')?.addEventListener('click', () => deleteSelected());
  }

  function deleteSelected() {
    if (!state.selectedId) return;
    const obj = state.objects.find((o) => o.id === state.selectedId);
    if (!obj) return;
    snapshot();
    state.objects = state.objects.filter((o) => o.id !== state.selectedId);
    state.selectedId = null;
    renderPageObjects(obj.page);
    renderPropbar();
  }

  // ==========================================================================
  // VIRTUALIZED / VISIBLE-ONLY PAGE RENDERING + ZOOM + FIT-TO-WIDTH
  // ==========================================================================
  function syncPageWrapGeometry(p, pv) {
    const cssW = Math.max(1, Math.floor(pv.widthPt * state.scale));
    const cssH = Math.max(1, Math.floor(pv.heightPt * state.scale));
    pv.wrap.style.width = `${cssW}px`;
    pv.wrap.style.height = `${cssH}px`;
    pv.drawCanvas.width = cssW;
    pv.drawCanvas.height = cssH;
    pv.drawCanvas.style.width = `${cssW}px`;
    pv.drawCanvas.style.height = `${cssH}px`;
    if (pv.pdfCanvas.width > 0) {
      pv.pdfCanvas.style.width = `${cssW}px`;
      pv.pdfCanvas.style.height = `${cssH}px`;
    }
  }

  async function ensurePageRendered(p) {
    const pv = pageViews.get(p);
    if (!pv) return;
    if (pv.renderedScale === state.scale && !pv.renderingPromise) return;
    if (pv.renderingPromise) {
      pv.needsRerender = true;
      await pv.renderingPromise;
      if (pv.renderedScale === state.scale) return;
    }

    pv.needsRerender = false;
    pv.renderingPromise = (async () => {
      const targetScale = state.scale;
      const tmpCanvas = document.createElement('canvas');
      const { page } = await renderPageToCanvas(pdfJsDoc, p, tmpCanvas, targetScale);
      const baseVp = page.getViewport({ scale: 1 });

      if (
        !state.pageDims[p]?.exact ||
        state.pageDims[p].widthPt !== baseVp.width ||
        state.pageDims[p].heightPt !== baseVp.height
      ) {
        state.pageDims[p] = { widthPt: baseVp.width, heightPt: baseVp.height, exact: true };
        pv.widthPt = baseVp.width;
        pv.heightPt = baseVp.height;
        syncPageWrapGeometry(p, pv);
      }

      const cssW = Math.max(1, Math.floor(pv.widthPt * state.scale));
      const cssH = Math.max(1, Math.floor(pv.heightPt * state.scale));
      pv.pdfCanvas.width = tmpCanvas.width;
      pv.pdfCanvas.height = tmpCanvas.height;
      pv.pdfCanvas.style.width = `${cssW}px`;
      pv.pdfCanvas.style.height = `${cssH}px`;
      const pctx = pv.pdfCanvas.getContext('2d');
      pctx.drawImage(tmpCanvas, 0, 0);

      pv.renderedScale = targetScale;
      pv.wrap.dataset.rendered = 'true';
      pv.wrap.classList.remove('is-placeholder');
    })();

    try {
      await pv.renderingPromise;
    } finally {
      pv.renderingPromise = null;
    }

    if (pv.needsRerender && pv.isVisible && pv.renderedScale !== state.scale) {
      await ensurePageRendered(p);
    }
  }

  function evictFarOffscreenCanvases() {
    for (const [p, pv] of pageViews.entries()) {
      if (!pv.isVisible && pv.renderedScale > 0 && Math.abs(p - state.currentPage) > 4) {
        pv.pdfCanvas.width = 0;
        pv.pdfCanvas.height = 0;
        pv.renderedScale = 0;
        pv.wrap.dataset.rendered = 'false';
        pv.wrap.classList.add('is-placeholder');
      }
    }
  }

  function setCurrentPageIndicator(pageNum) {
    if (state.currentPage === pageNum) return;
    state.currentPage = pageNum;
    sidebar.querySelectorAll('.editor-side-thumb').forEach((el) => {
      el.classList.toggle('active', Number(el.dataset.page) === pageNum);
    });
    if (findState.open) {
      void updateFindNotice();
    }
  }

  async function renderVisiblePages() {
    const tasks = [];
    for (const [p, pv] of pageViews.entries()) {
      if (pv.isVisible) {
        tasks.push(ensurePageRendered(p));
      }
    }
    if (tasks.length === 0 && pageViews.has(state.currentPage)) {
      tasks.push(ensurePageRendered(state.currentPage));
    }
    await Promise.all(tasks);
    evictFarOffscreenCanvases();
  }

  function updateZoomUI() {
    if (zoomLabelEl) zoomLabelEl.textContent = `${Math.round(state.scale * 100)}%`;
    if (fitWidthBtn) {
      const isFit = state.fitMode === 'width';
      fitWidthBtn.classList.toggle('active', isFit);
      fitWidthBtn.setAttribute('aria-pressed', isFit ? 'true' : 'false');
    }
  }

  function setZoomScale(nextScale, { fitMode = null, anchorClientX = null, anchorClientY = null, debounceRender = false } = {}) {
    const clamped = Math.max(0.25, Math.min(3.0, +Number(nextScale).toFixed(3)));
    const prevScale = state.scale;
    state.fitMode = fitMode;

    if (Math.abs(clamped - prevScale) < 0.001) {
      updateZoomUI();
      return;
    }

    const stageRect = stage.getBoundingClientRect();
    const relX = anchorClientX != null ? anchorClientX - stageRect.left : stageRect.width / 2;
    const relY = anchorClientY != null ? anchorClientY - stageRect.top : stageRect.height / 2;
    const contentX = stage.scrollLeft + relX;
    const contentY = stage.scrollTop + relY;
    const ratio = clamped / prevScale;

    state.scale = clamped;
    updateZoomUI();

    for (const [p, pv] of pageViews.entries()) {
      syncPageWrapGeometry(p, pv);
      if (state.objects.some((o) => o.page === p) || pv.uiLayer.childElementCount > 0) {
        renderPageObjects(p);
      }
    }

    stage.scrollLeft = Math.max(0, contentX * ratio - relX);
    stage.scrollTop = Math.max(0, contentY * ratio - relY);
    positionFormPopover();
    requestAnimationFrame(() => positionFormPopover());

    if (zoomRenderTimer) {
      clearTimeout(zoomRenderTimer);
      zoomRenderTimer = null;
    }
    if (debounceRender) {
      zoomRenderTimer = setTimeout(() => {
        zoomRenderTimer = null;
        renderVisiblePages();
      }, 95);
    } else {
      renderVisiblePages();
    }
  }

  function applyFitToWidth() {
    const stageStyle = getComputedStyle(stage);
    const padX = (parseFloat(stageStyle.paddingLeft) || 24) + (parseFloat(stageStyle.paddingRight) || 24);
    const availW = Math.max(220, stage.clientWidth - padX - 8);
    const refW = state.pageDims[state.currentPage]?.widthPt || state.pageDims[1]?.widthPt || 595;
    const target = availW / refW;
    setZoomScale(target, { fitMode: 'width' });
  }

  async function initStagePages() {
    stage.innerHTML = '';
    pageViews.clear();

    const firstPage = await pdfJsDoc.getPage(1);
    const firstVp = firstPage.getViewport({ scale: 1 });
    for (let p = 1; p <= state.numPages; p++) {
      state.pageDims[p] = {
        widthPt: firstVp.width,
        heightPt: firstVp.height,
        exact: p === 1,
      };
    }

    updateZoomUI();

    pageObserver = new IntersectionObserver(
      (entries) => {
        let bestPage = null;
        let bestRatio = 0;
        for (const entry of entries) {
          const p = Number(entry.target.dataset.page);
          const pv = pageViews.get(p);
          if (!pv) continue;
          pv.isVisible = entry.isIntersecting;
          if (entry.isIntersecting) {
            ensurePageRendered(p);
            if (entry.intersectionRatio >= bestRatio) {
              bestRatio = entry.intersectionRatio;
              bestPage = p;
            }
          }
        }
        if (bestPage != null) {
          setCurrentPageIndicator(bestPage);
        }
        evictFarOffscreenCanvases();
      },
      {
        root: stage,
        rootMargin: '260px 0px',
        threshold: [0, 0.2, 0.55],
      }
    );

    for (let p = 1; p <= state.numPages; p++) {
      const wrap = document.createElement('div');
      wrap.className = 'editor-page-wrap is-placeholder';
      wrap.dataset.page = String(p);
      wrap.dataset.rendered = 'false';
      wrap.dataset.pageLabel = `Page ${p}`;

      const pdfCanvas = document.createElement('canvas');
      pdfCanvas.className = 'editor-pdf-canvas';
      pdfCanvas.width = 0;
      pdfCanvas.height = 0;

      const drawCanvas = document.createElement('canvas');
      drawCanvas.className = 'editor-overlay-canvas';

      const findLayer = document.createElement('div');
      findLayer.className = 'editor-find-layer';

      const objLayer = document.createElement('div');
      objLayer.className = 'editor-objects-layer';

      const guidesLayer = document.createElement('div');
      guidesLayer.className = 'editor-guides-layer';

      const uiLayer = document.createElement('div');
      uiLayer.className = 'editor-ui-layer';

      wrap.appendChild(pdfCanvas);
      wrap.appendChild(drawCanvas);
      wrap.appendChild(findLayer);
      wrap.appendChild(objLayer);
      wrap.appendChild(guidesLayer);
      wrap.appendChild(uiLayer);
      stage.appendChild(wrap);

      const pv = {
        wrap,
        pdfCanvas,
        drawCanvas,
        findLayer,
        objLayer,
        guidesLayer,
        uiLayer,
        widthPt: firstVp.width,
        heightPt: firstVp.height,
        isVisible: false,
        renderedScale: 0,
        renderingPromise: null,
        needsRerender: false,
      };
      syncPageWrapGeometry(p, pv);
      pageViews.set(p, pv);
      attachPageInteractions(p, pv);

      // Clicking/tapping empty page background in Select mode deselects active object
      wrap.addEventListener('pointerdown', (e) => {
        if (state.tool === 'select' && (e.target === wrap || e.target === pdfCanvas)) {
          setCurrentPageIndicator(p);
          selectObjectInPlace(null);
        }
      });

      pageObserver.observe(wrap);
    }

    updateCursors();

    stage.addEventListener('pointerdown', (e) => {
      if (state.tool === 'select' && e.target === stage) {
        selectObjectInPlace(null);
      }
    });

    // Keep active page indicator & paste target synced with the page centered in the stage viewport
    let scrollRaf = null;
    stage.addEventListener(
      'scroll',
      () => {
        if (scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = null;
          const midY = stage.scrollTop + stage.clientHeight / 2;
          let closestPage = state.currentPage;
          let closestDist = Infinity;
          for (const [p, pv] of pageViews.entries()) {
            const top = pv.wrap.offsetTop;
            const bottom = top + pv.wrap.offsetHeight;
            const dist = midY < top ? top - midY : midY > bottom ? midY - bottom : 0;
            if (dist < closestDist) {
              closestDist = dist;
              closestPage = p;
            }
          }
          setCurrentPageIndicator(closestPage);
          positionFormPopover();
        });
      },
      { passive: true }
    );

    // Synchronously render only the pages initially inside the stage viewport (+260px buffer)
    const stageHeight = stage.clientHeight || 800;
    const initialVisible = [];
    for (const [p, pv] of pageViews.entries()) {
      if (p === 1 || pv.wrap.offsetTop < stageHeight + 260) {
        pv.isVisible = true;
        initialVisible.push(ensurePageRendered(p));
      }
    }
    await Promise.all(initialVisible);
  }

  function initSidebar() {
    sidebar.innerHTML = '';
    const renderedThumbs = new Set();

    thumbObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target;
          const p = Number(card.dataset.page);
          if (renderedThumbs.has(p)) continue;
          renderedThumbs.add(p);
          const holder = card.querySelector('.editor-thumb-holder');
          renderThumbnailCanvas(pdfJsDoc, p, 128)
            .then((thumbCanvas) => {
              if (holder) {
                holder.innerHTML = '';
                holder.appendChild(thumbCanvas);
              }
            })
            .catch(() => {});
        }
      },
      {
        root: sidebar,
        rootMargin: '220px 0px',
      }
    );

    const firstDim = state.pageDims[1] || { widthPt: 595, heightPt: 842 };
    const aspectPct = Math.round((firstDim.heightPt / Math.max(1, firstDim.widthPt)) * 100);

    for (let p = 1; p <= state.numPages; p++) {
      const card = document.createElement('div');
      card.className = `editor-side-thumb ${p === 1 ? 'active' : ''}`;
      card.dataset.page = String(p);

      const holder = document.createElement('div');
      holder.className = 'editor-thumb-holder';
      holder.style.aspectRatio = `${Math.round(firstDim.widthPt)} / ${Math.round(firstDim.heightPt)}`;
      if (!CSS.supports?.('aspect-ratio', '1 / 1')) {
        holder.style.paddingTop = `${aspectPct}%`;
      }

      const lbl = document.createElement('span');
      lbl.textContent = `Page ${p}`;

      card.appendChild(holder);
      card.appendChild(lbl);
      card.addEventListener('click', () => {
        setCurrentPageIndicator(p);
        const target = pageViews.get(p)?.wrap;
        if (target) {
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          ensurePageRendered(p);
        }
      });
      sidebar.appendChild(card);
      thumbObserver.observe(card);
    }
  }

  // ==========================================================================
  // POINTER EVENTS FOR CANVAS DRAWING & PLACEMENT (MOUSE, TOUCH, PEN)
  // ==========================================================================
  function attachPageInteractions(pageNum, pv) {
    const { drawCanvas } = pv;
    const ctx = drawCanvas.getContext('2d');
    let isDrawing = false;
    let activePointerId = null;
    let startPt = null;
    let freePoints = [];

    const toPt = (e) => {
      const rect = drawCanvas.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left) / state.scale,
        y: (e.clientY - rect.top) / state.scale,
      };
    };

    drawCanvas.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      setCurrentPageIndicator(pageNum);
      const pt = toPt(e);

      if (state.tool === 'text') {
        e.preventDefault();
        snapshot();
        const obj = createTextObject({
          id: nextObjId++,
          page: pageNum,
          x: pt.x,
          y: Math.max(0, pt.y - state.fontSize * 0.6),
          fontFamily: state.fontFamily,
          fontSize: state.fontSize,
          color: state.color,
          bold: state.fontBold,
          italic: state.fontItalic,
        });
        state.objects.push(obj);
        state.selectedId = obj.id;
        renderPageObjects(pageNum, obj.id);
        updateToolButtons();
        return;
      }

      if (state.tool === 'sign' || state.tool === 'image') {
        if (!state.pendingImageDataUrl) {
          if (state.tool === 'sign') {
            openSignatureModal((dataUrl) => {
              state.pendingImageDataUrl = dataUrl;
              updateToolButtons();
            });
          } else {
            imgInput.click();
          }
          return;
        }
        e.preventDefault();
        snapshot();
        const img = new Image();
        img.onload = () => {
          const maxW = state.tool === 'sign' ? 170 : 200;
          const ratio = img.height / Math.max(1, img.width);
          const w = Math.min(maxW, img.width);
          const h = w * ratio;
          const obj = {
            id: nextObjId++,
            page: pageNum,
            type: 'image',
            x: Math.max(0, pt.x - w / 2),
            y: Math.max(0, pt.y - h / 2),
            w,
            h,
            rotation: 0,
            dataUrl: state.pendingImageDataUrl,
          };
          state.objects.push(obj);
          state.selectedId = obj.id;
          state.tool = 'select';
          renderPageObjects(pageNum);
          updateToolButtons();
        };
        img.src = state.pendingImageDataUrl;
        return;
      }

      if (state.tool === 'stamp') {
        e.preventDefault();
        snapshot();
        const isSymbol = state.stampText === '✓' || state.stampText === '✗';
        const stampCol = state.stampText === 'APPROVED' || state.stampText === '✓'
          ? '#059669'
          : state.stampText === 'CONFIDENTIAL' || state.stampText === '✗'
          ? '#dc2626'
          : state.color;
        const obj = {
          id: nextObjId++,
          page: pageNum,
          type: 'stamp',
          x: Math.max(0, pt.x - 45),
          y: Math.max(0, pt.y - 14),
          text: state.stampText,
          color: stampCol,
          fontSize: isSymbol ? 24 : 16,
          bordered: !isSymbol && !/^\d{4}-/.test(state.stampText),
          rotation: 0,
        };
        state.objects.push(obj);
        state.selectedId = obj.id;
        state.tool = 'select';
        renderPageObjects(pageNum);
        updateToolButtons();
        return;
      }

      if (['whiteout', 'redact', 'link', 'form', 'highlight', 'draw', 'shape'].includes(state.tool)) {
        e.preventDefault();
        isDrawing = true;
        activePointerId = e.pointerId;
        startPt = pt;
        freePoints = [pt];
        try {
          drawCanvas.setPointerCapture?.(e.pointerId);
        } catch {
          // Synthetic events may not have an active pointer capture session
        }
      }
    });

    drawCanvas.addEventListener('pointermove', (e) => {
      if (!isDrawing || !startPt) return;
      if (activePointerId != null && e.pointerId !== activePointerId) return;
      const pt = toPt(e);
      ctx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);

      if (state.tool === 'draw') {
        freePoints.push(pt);
        ctx.strokeStyle = state.color;
        ctx.lineWidth = state.strokeWidth * state.scale;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.beginPath();
        freePoints.forEach((p, idx) => {
          if (idx === 0) ctx.moveTo(p.x * state.scale, p.y * state.scale);
          else ctx.lineTo(p.x * state.scale, p.y * state.scale);
        });
        ctx.stroke();
        return;
      }

      const x = Math.min(startPt.x, pt.x) * state.scale;
      const y = Math.min(startPt.y, pt.y) * state.scale;
      const w = Math.abs(pt.x - startPt.x) * state.scale;
      const h = Math.abs(pt.y - startPt.y) * state.scale;

      if (state.tool === 'whiteout') {
        ctx.fillStyle = state.fillColor;
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = '#0f766e';
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
      } else if (state.tool === 'redact') {
        ctx.fillStyle = state.redactColor;
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = '#dc2626';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
      } else if (state.tool === 'link') {
        ctx.fillStyle = 'rgba(37, 99, 235, 0.14)';
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = '#2563eb';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([5, 3]);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
      } else if (state.tool === 'form') {
        ctx.fillStyle = 'rgba(13, 148, 136, 0.14)';
        ctx.fillRect(x, y, w, h);
        ctx.strokeStyle = '#0d9488';
        ctx.lineWidth = 1.5;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(x, y, w, h);
        ctx.setLineDash([]);
      } else if (state.tool === 'highlight') {
        ctx.fillStyle = state.highlightColor;
        ctx.globalAlpha = 0.42;
        ctx.fillRect(x, y, w, h);
        ctx.globalAlpha = 1;
      } else if (state.tool === 'shape') {
        ctx.strokeStyle = state.color;
        ctx.lineWidth = state.strokeWidth * state.scale;
        if (state.shapeKind === 'rect') {
          ctx.strokeRect(x, y, w, h);
        } else if (state.shapeKind === 'circle') {
          ctx.beginPath();
          ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
          ctx.stroke();
        } else {
          drawLineOrArrow(ctx, startPt.x * state.scale, startPt.y * state.scale, pt.x * state.scale, pt.y * state.scale, state.shapeKind === 'arrow');
        }
      }
    });

    const finishDraw = (e) => {
      if (!isDrawing || !startPt) return;
      if (activePointerId != null && e.pointerId !== activePointerId) return;
      isDrawing = false;
      try {
        drawCanvas.releasePointerCapture?.(e.pointerId);
      } catch {
        // ignore
      }
      activePointerId = null;
      ctx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
      const pt = toPt(e);

      if (state.tool === 'draw' && freePoints.length > 1) {
        snapshot();
        const xs = freePoints.map((p) => p.x);
        const ys = freePoints.map((p) => p.y);
        const pad = state.strokeWidth * 2;
        const minX = Math.max(0, Math.min(...xs) - pad);
        const minY = Math.max(0, Math.min(...ys) - pad);
        const maxX = Math.max(...xs) + pad;
        const maxY = Math.max(...ys) + pad;
        const w = Math.max(10, maxX - minX);
        const h = Math.max(10, maxY - minY);

        const hi = 3;
        const off = document.createElement('canvas');
        off.width = Math.ceil(w * hi);
        off.height = Math.ceil(h * hi);
        const octx = off.getContext('2d');
        octx.scale(hi, hi);
        octx.strokeStyle = state.color;
        octx.lineWidth = state.strokeWidth;
        octx.lineCap = 'round';
        octx.lineJoin = 'round';
        octx.beginPath();
        freePoints.forEach((p, idx) => {
          if (idx === 0) octx.moveTo(p.x - minX, p.y - minY);
          else octx.lineTo(p.x - minX, p.y - minY);
        });
        octx.stroke();

        const obj = {
          id: nextObjId++,
          page: pageNum,
          type: 'image',
          x: minX,
          y: minY,
          w,
          h,
          rotation: 0,
          dataUrl: off.toDataURL('image/png'),
        };
        state.objects.push(obj);
        state.selectedId = obj.id;
        renderPageObjects(pageNum);
        renderPropbar();
        return;
      }

      let x = Math.min(startPt.x, pt.x);
      let y = Math.min(startPt.y, pt.y);
      let w = Math.abs(pt.x - startPt.x);
      let h = Math.abs(pt.y - startPt.y);

      if (state.tool === 'form') {
        const fKind = state.formFieldKind || 'text';
        const isSmallClick = w < 6 && h < 6;
        if (isSmallClick) {
          w = fKind === 'checkbox' || fKind === 'radio' ? 20 : 180;
          h = fKind === 'checkbox' || fKind === 'radio' ? 20 : 26;
          x = Math.max(0, startPt.x - (fKind === 'checkbox' || fKind === 'radio' ? w / 2 : 0));
          y = Math.max(0, startPt.y - h / 2);
        } else {
          w = Math.max(16, w);
          h = Math.max(16, h);
        }
        snapshot();
        const formObjs = state.objects.filter((o) => o.type === 'form');
        let fieldName;
        let radioValue = '';
        if (fKind === 'radio') {
          fieldName = (state.formRadioGroup || '').trim() || generateUniqueFieldName('radio_group', formObjs, existingFieldNameSet);
          state.formRadioGroup = fieldName;
          radioValue = generateUniqueRadioOption(fieldName, formObjs);
        } else {
          fieldName = generateUniqueFieldName(fKind, formObjs, existingFieldNameSet);
        }
        const obj = {
          id: nextObjId++,
          page: pageNum,
          type: 'form',
          fieldKind: fKind,
          fieldName,
          x,
          y,
          w,
          h,
          rotation: 0,
          defaultValue: '',
          fontSize: state.formFontSize || 12,
          multiline: false,
          checked: false,
          radioValue,
          optionsText: fKind === 'dropdown' ? state.formDropdownOptions : '',
          required: false,
          readOnly: false,
        };
        state.objects.push(obj);
        state.selectedId = obj.id;
        renderPageObjects(pageNum);
        renderPropbar();
        return;
      }

      if (w < 4 && h < 4) return;

      snapshot();
      if (state.tool === 'whiteout') {
        const obj = { id: nextObjId++, page: pageNum, type: 'rect', x, y, w, h, fill: state.fillColor, opacity: 1, rotation: 0 };
        state.objects.push(obj);
        state.selectedId = obj.id;
      } else if (state.tool === 'redact') {
        const obj = { id: nextObjId++, page: pageNum, type: 'redact', x, y, w, h, fill: state.redactColor, opacity: 1, rotation: 0 };
        state.objects.push(obj);
        state.selectedId = obj.id;
      } else if (state.tool === 'link') {
        const obj = {
          id: nextObjId++,
          page: pageNum,
          type: 'link',
          x,
          y,
          w,
          h,
          rotation: 0,
          linkKind: state.linkKind,
          url: state.linkUrl || 'https://',
          targetPage: Math.max(1, Math.min(state.numPages, state.linkTargetPage || 1)),
          showBorder: Boolean(state.linkShowBorder),
          dirty: true,
        };
        state.objects.push(obj);
        state.selectedId = obj.id;
      } else if (state.tool === 'highlight') {
        const obj = { id: nextObjId++, page: pageNum, type: 'rect', x, y, w, h, fill: state.highlightColor, opacity: 0.38, rotation: 0 };
        state.objects.push(obj);
        state.selectedId = obj.id;
      } else if (state.tool === 'shape') {
        const pad = state.strokeWidth * 3 + 12;
        const bx = Math.max(0, x - pad);
        const by = Math.max(0, y - pad);
        const bw = w + pad * 2;
        const bh = h + pad * 2;
        const hi = 3;
        const off = document.createElement('canvas');
        off.width = Math.ceil(bw * hi);
        off.height = Math.ceil(bh * hi);
        const octx = off.getContext('2d');
        octx.scale(hi, hi);
        octx.strokeStyle = state.color;
        octx.lineWidth = state.strokeWidth;
        octx.lineCap = 'round';
        octx.lineJoin = 'round';
        if (state.shapeKind === 'rect') {
          octx.strokeRect(x - bx, y - by, w, h);
        } else if (state.shapeKind === 'circle') {
          octx.beginPath();
          octx.ellipse(x - bx + w / 2, y - by + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
          octx.stroke();
        } else {
          drawLineOrArrow(octx, startPt.x - bx, startPt.y - by, pt.x - bx, pt.y - by, state.shapeKind === 'arrow');
        }
        const obj = {
          id: nextObjId++,
          page: pageNum,
          type: 'image',
          x: bx,
          y: by,
          w: bw,
          h: bh,
          rotation: 0,
          dataUrl: off.toDataURL('image/png'),
        };
        state.objects.push(obj);
        state.selectedId = obj.id;
      }

      renderPageObjects(pageNum);
      renderPropbar();
    };

    const cancelDraw = (e) => {
      if (!isDrawing) return;
      if (activePointerId != null && e.pointerId !== activePointerId) return;
      isDrawing = false;
      activePointerId = null;
      startPt = null;
      ctx.clearRect(0, 0, drawCanvas.width, drawCanvas.height);
    };

    drawCanvas.addEventListener('pointerup', finishDraw);
    drawCanvas.addEventListener('pointercancel', cancelDraw);
  }

  // ==========================================================================
  // ALIGNMENT GUIDES, DRAGGING, ROTATING, AND RESIZING (POINTER EVENTS)
  // ==========================================================================
  function clearAlignmentGuides(pageNum) {
    const pv = pageViews.get(pageNum);
    if (pv) pv.guidesLayer.innerHTML = '';
  }

  function applyAlignmentSnapAndGuides(pageNum, el, obj, candX, candY, bypassSnap) {
    const pv = pageViews.get(pageNum);
    if (!pv) return { x: candX, y: candY };
    pv.guidesLayer.innerHTML = '';
    if (bypassSnap) return { x: candX, y: candY };

    const dim = state.pageDims[pageNum] || { widthPt: pv.widthPt, heightPt: pv.heightPt };
    const { w, h } = getObjectSizePt(obj, el);
    const tolPt = SNAP_TOLERANCE_PX / state.scale;

    const vTargets = [
      { pos: dim.widthPt / 2, kind: 'page-center' },
      { pos: PAGE_MARGIN_GUIDE_PT, kind: 'margin' },
      { pos: dim.widthPt - PAGE_MARGIN_GUIDE_PT, kind: 'margin' },
    ];
    const hTargets = [
      { pos: dim.heightPt / 2, kind: 'page-center' },
      { pos: PAGE_MARGIN_GUIDE_PT, kind: 'margin' },
      { pos: dim.heightPt - PAGE_MARGIN_GUIDE_PT, kind: 'margin' },
    ];

    for (const other of state.objects) {
      if (other.page !== pageNum || other.id === obj.id) continue;
      const { w: ow, h: oh } = getObjectSizePt(other);
      vTargets.push(
        { pos: other.x, kind: 'object' },
        { pos: other.x + ow / 2, kind: 'object' },
        { pos: other.x + ow, kind: 'object' }
      );
      hTargets.push(
        { pos: other.y, kind: 'object' },
        { pos: other.y + oh / 2, kind: 'object' },
        { pos: other.y + oh, kind: 'object' }
      );
    }

    const candXEdges = [
      { val: candX, offset: 0 },
      { val: candX + w / 2, offset: w / 2 },
      { val: candX + w, offset: w },
    ];
    const candYEdges = [
      { val: candY, offset: 0 },
      { val: candY + h / 2, offset: h / 2 },
      { val: candY + h, offset: h },
    ];

    let bestX = null;
    let bestDx = tolPt + 0.001;
    for (const edge of candXEdges) {
      for (const t of vTargets) {
        const d = Math.abs(edge.val - t.pos);
        if (d <= tolPt && d < bestDx) {
          bestDx = d;
          bestX = { x: t.pos - edge.offset, guide: t.pos, kind: t.kind };
        }
      }
    }

    let bestY = null;
    let bestDy = tolPt + 0.001;
    for (const edge of candYEdges) {
      for (const t of hTargets) {
        const d = Math.abs(edge.val - t.pos);
        if (d <= tolPt && d < bestDy) {
          bestDy = d;
          bestY = { y: t.pos - edge.offset, guide: t.pos, kind: t.kind };
        }
      }
    }

    if (bestX) {
      const vLine = document.createElement('div');
      vLine.className = `ed-align-guide ed-align-guide-v ${bestX.kind === 'page-center' ? 'is-center' : ''}`;
      vLine.style.left = `${Math.round(bestX.guide * state.scale)}px`;
      pv.guidesLayer.appendChild(vLine);
    }
    if (bestY) {
      const hLine = document.createElement('div');
      hLine.className = `ed-align-guide ed-align-guide-h ${bestY.kind === 'page-center' ? 'is-center' : ''}`;
      hLine.style.top = `${Math.round(bestY.guide * state.scale)}px`;
      pv.guidesLayer.appendChild(hLine);
    }

    return {
      x: bestX ? Math.max(0, bestX.x) : candX,
      y: bestY ? Math.max(0, bestY.y) : candY,
    };
  }

  function selectObjectInPlace(objId) {
    if (state.selectedId === objId) {
      if (objId != null) {
        const sel = getSelectedObject();
        const pv = sel ? pageViews.get(sel.page) : null;
        if (pv && !pv.uiLayer.querySelector('#ed-floating-toolbar')) {
          renderFloatingToolbar();
        } else {
          positionFloatingToolbar();
        }
      }
      return;
    }
    state.selectedId = objId;
    for (const p of pageViews.keys()) {
      pageViews.get(p).objLayer.querySelectorAll('.ed-obj').forEach((n) => {
        n.classList.toggle('selected', objId != null && n.dataset.objId === String(objId));
      });
    }
    renderPropbar();
    renderFloatingToolbar();
  }

  function startObjectDrag(e, el, obj) {
    setCurrentPageIndicator(obj.page);
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = obj.x;
    const origY = obj.y;
    let moved = false;

    const onMove = (ev) => {
      if (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId) return;
      const dxPx = ev.clientX - startX;
      const dyPx = ev.clientY - startY;
      if (!moved && Math.hypot(dxPx, dyPx) > 3) {
        moved = true;
        snapshot();
      }
      if (moved) {
        const rawX = Math.max(0, origX + dxPx / state.scale);
        const rawY = Math.max(0, origY + dyPx / state.scale);
        const snapped = applyAlignmentSnapAndGuides(obj.page, el, obj, rawX, rawY, ev.altKey);
        obj.x = snapped.x;
        obj.y = snapped.y;
        if (obj.type === 'link') obj.dirty = true;
        el.style.left = `${obj.x * state.scale}px`;
        el.style.top = `${obj.y * state.scale}px`;
        positionFloatingToolbar();
      }
    };

    const onUp = (ev) => {
      if (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId) return;
      clearAlignmentGuides(obj.page);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function startObjectRotate(e, el, obj) {
    setCurrentPageIndicator(obj.page);
    const pointerId = e.pointerId;
    const rect = el.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const startRad = Math.atan2(e.clientY - cy, e.clientX - cx);
    const origRot = Number(obj.rotation || 0);
    let pushedSnap = false;

    const onMove = (ev) => {
      if (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId) return;
      if (!pushedSnap) {
        pushedSnap = true;
        snapshot();
      }
      const curRad = Math.atan2(ev.clientY - cy, ev.clientX - cx);
      const deltaDeg = ((curRad - startRad) * 180) / Math.PI;
      let nextDeg = origRot + deltaDeg;
      if (ev.shiftKey) {
        nextDeg = Math.round(nextDeg / 15) * 15;
      } else {
        const norm = normalizeAngle(nextDeg);
        for (const cardinal of [-180, -90, 0, 90, 180]) {
          if (Math.abs(norm - cardinal) <= 2) {
            nextDeg = cardinal;
            break;
          }
        }
      }
      applyRotationInPlace(obj, nextDeg);
    };

    const onUp = (ev) => {
      if (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId) return;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  }

  function renderPageObjects(pageNum, focusTextId = null) {
    const pv = pageViews.get(pageNum);
    if (!pv) return;
    pv.objLayer.innerHTML = '';

    const pageObjs = state.objects.filter((o) => o.page === pageNum);
    for (const obj of pageObjs) {
      if (obj.type === 'text') {
        const textEl = createTextObjectElement({
          obj,
          scale: state.scale,
          isSelected: obj.id === state.selectedId,
          startEditing: focusTextId === obj.id,
          getSnapshot: () => JSON.stringify(state.objects),
          onPushUndoSnapshot: (snap) => {
            state.undoStack.push(snap);
            if (state.undoStack.length > 60) state.undoStack.shift();
            state.redoStack = [];
          },
          onSelect: (id) => selectObjectInPlace(id),
          onDelete: (id) => {
            state.selectedId = id;
            deleteSelected();
          },
          onRemoveEmpty: (id) => {
            state.objects = state.objects.filter((o) => o.id !== id);
            if (state.selectedId === id) state.selectedId = null;
            renderPageObjects(pageNum);
            renderPropbar();
          },
          onStartDrag: (e, wrapEl, targetObj) => startObjectDrag(e, wrapEl, targetObj),
          onStartRotate: (e, wrapEl, targetObj) => startObjectRotate(e, wrapEl, targetObj),
          onTextMutated: () => {
            if (state.selectedId === obj.id) {
              positionFloatingToolbar();
            }
          },
        });
        pv.objLayer.appendChild(textEl);
        continue;
      }

      const el = document.createElement('div');
      el.className = `ed-obj ${obj.id === state.selectedId ? 'selected' : ''}`;
      el.dataset.objId = String(obj.id);
      el.dataset.objType = obj.type;
      el.style.left = `${obj.x * state.scale}px`;
      el.style.top = `${obj.y * state.scale}px`;
      el.style.transformOrigin = 'center center';
      if (obj.rotation) {
        el.style.transform = `rotate(${obj.rotation}deg)`;
      }

      if (obj.type === 'rect' || obj.type === 'redact') {
        el.style.width = `${obj.w * state.scale}px`;
        el.style.height = `${obj.h * state.scale}px`;
        el.style.background = obj.fill;
        el.style.opacity = String(obj.opacity ?? 1);
        if (obj.type === 'redact') {
          el.style.border = '2px dashed #dc2626';
          el.style.boxSizing = 'border-box';
        }
      } else if (obj.type === 'link') {
        el.classList.add('ed-obj-link');
        el.style.width = `${obj.w * state.scale}px`;
        el.style.height = `${obj.h * state.scale}px`;
        const isWebInvalid = obj.linkKind === 'web' && (obj.origAnnotIndex == null || obj.dirty) && !validateLinkUrl(obj.url).ok;
        if (isWebInvalid) el.classList.add('invalid');
        const badge = document.createElement('span');
        badge.className = 'ed-link-badge';
        badge.textContent = obj.linkKind === 'page'
          ? `→ Page ${obj.targetPage}`
          : (obj.url && obj.url !== 'https://' ? obj.url : 'Link URL…');
        el.title = obj.linkKind === 'page'
          ? `Page link to Page ${obj.targetPage}`
          : `Web link: ${obj.url || '(empty)'}`;
        el.appendChild(badge);
      } else if (obj.type === 'form') {
        el.classList.add('ed-obj-form');
        el.dataset.fieldKind = obj.fieldKind;
        el.style.width = `${obj.w * state.scale}px`;
        el.style.height = `${obj.h * state.scale}px`;
        const formObjs = state.objects.filter((o) => o.type === 'form');
        const check = validateFormFieldObjects(formObjs, existingFieldNameSet);
        if (!check.ok && check.obj?.id === obj.id) el.classList.add('invalid');
        const badge = document.createElement('span');
        badge.className = 'ed-form-badge';
        badge.textContent = obj.fieldKind === 'radio'
          ? `${obj.fieldName || '(unnamed)'}: ${obj.radioValue || '?'}`
          : (obj.fieldName || '(unnamed)');
        el.appendChild(badge);
        const prev = document.createElement('span');
        prev.className = 'ed-form-preview';
        if (obj.fieldKind === 'text') prev.textContent = obj.defaultValue || 'Text Field';
        else if (obj.fieldKind === 'checkbox') prev.textContent = obj.checked ? '☑' : '☐';
        else if (obj.fieldKind === 'radio') prev.textContent = obj.checked ? '◉' : '○';
        else if (obj.fieldKind === 'dropdown') {
          const opts = parseDropdownOptions(obj.optionsText);
          prev.textContent = `${obj.defaultValue || opts[0] || 'Dropdown'} ▾`;
        }
        el.appendChild(prev);
      } else if (obj.type === 'image') {
        el.style.width = `${obj.w * state.scale}px`;
        el.style.height = `${obj.h * state.scale}px`;
        const img = document.createElement('img');
        img.src = obj.dataUrl;
        img.draggable = false;
        img.style.width = '100%';
        img.style.height = '100%';
        img.style.display = 'block';
        el.appendChild(img);
      } else if (obj.type === 'stamp') {
        el.style.color = obj.color;
        el.style.fontWeight = '800';
        el.style.fontSize = `${obj.fontSize * state.scale}px`;
        el.style.letterSpacing = '0.06em';
        el.style.padding = obj.bordered ? `${3 * state.scale}px ${8 * state.scale}px` : '2px';
        if (obj.bordered) {
          el.style.border = `${2 * state.scale}px solid ${obj.color}`;
          el.style.borderRadius = `${4 * state.scale}px`;
        }
        el.textContent = obj.text;
        requestAnimationFrame(() => {
          if (el.offsetWidth > 0 && el.offsetHeight > 0) {
            obj.boxW = el.offsetWidth / state.scale;
            obj.boxH = el.offsetHeight / state.scale;
          }
        });
      }

      // Rotation handle (not applicable to PDF /Link or AcroForm /Rect annotations)
      if (obj.type !== 'link' && obj.type !== 'form') {
        const rotBtn = document.createElement('div');
        rotBtn.className = 'ed-obj-rotate';
        rotBtn.title = 'Drag to rotate (Shift snaps 15°)';
        rotBtn.innerHTML = FT_ICONS.rotateHandle;
        rotBtn.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          selectObjectInPlace(obj.id);
          startObjectRotate(e, el, obj);
        });
        el.appendChild(rotBtn);
      }

      // Delete handle
      const delBtn = document.createElement('button');
      delBtn.className = 'ed-obj-del';
      delBtn.type = 'button';
      delBtn.title = 'Delete';
      delBtn.textContent = '×';
      delBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.selectedId = obj.id;
        deleteSelected();
      });
      el.appendChild(delBtn);

      // Resize handle for rect, redact, link, form & image (Pointer Events)
      if (obj.type === 'rect' || obj.type === 'redact' || obj.type === 'link' || obj.type === 'form' || obj.type === 'image') {
        const resizer = document.createElement('div');
        resizer.className = 'ed-obj-resize';
        resizer.addEventListener('pointerdown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          selectObjectInPlace(obj.id);
          snapshot();
          const pointerId = e.pointerId;
          const startX = e.clientX;
          const startY = e.clientY;
          const origW = obj.w;
          const origH = obj.h;
          const onMove = (ev) => {
            if (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId) return;
            obj.w = Math.max(12, origW + (ev.clientX - startX) / state.scale);
            obj.h = Math.max(12, origH + (ev.clientY - startY) / state.scale);
            if (obj.type === 'link') obj.dirty = true;
            el.style.width = `${obj.w * state.scale}px`;
            el.style.height = `${obj.h * state.scale}px`;
            positionFloatingToolbar();
          };
          const onUp = (ev) => {
            if (pointerId != null && ev.pointerId != null && ev.pointerId !== pointerId) return;
            window.removeEventListener('pointermove', onMove);
            window.removeEventListener('pointerup', onUp);
            window.removeEventListener('pointercancel', onUp);
          };
          window.addEventListener('pointermove', onMove);
          window.addEventListener('pointerup', onUp);
          window.addEventListener('pointercancel', onUp);
        });
        el.appendChild(resizer);
      }

      // Select & Drag to move (Pointer Events)
      el.addEventListener('pointerdown', (e) => {
        if (e.pointerType === 'mouse' && e.button !== 0) return;
        if (
          e.target.closest?.('.ed-obj-resize') ||
          e.target.closest?.('.ed-obj-del') ||
          e.target.closest?.('.ed-obj-rotate')
        ) {
          return;
        }
        e.stopPropagation();
        selectObjectInPlace(obj.id);
        startObjectDrag(e, el, obj);
      });

      pv.objLayer.appendChild(el);
    }

    const sel = getSelectedObject();
    if (sel && sel.page === pageNum) {
      renderFloatingToolbar();
    } else {
      pv.uiLayer.innerHTML = '';
    }
  }

  // Toolbar bindings
  root.querySelector('#ed-exit-btn').addEventListener('click', () => {
    cleanupObserversAndListeners();
    root.classList.remove('editor-full');
    onBack();
  });

  root.querySelectorAll('[data-ed-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prevTool = state.tool;
      state.tool = btn.dataset.edTool;
      if (state.tool === 'link' || state.tool === 'form') {
        selectObjectInPlace(null);
      } else if (prevTool !== state.tool && getSelectedObject()?.type === 'form') {
        selectObjectInPlace(null);
      }
      updateToolButtons();
      if (state.tool === 'sign' && !state.pendingImageDataUrl) {
        openSignatureModal((dataUrl) => {
          state.pendingImageDataUrl = dataUrl;
          updateToolButtons();
          showToast('Signature ready — click anywhere on a page to place it!', 'success');
        });
      } else if (state.tool === 'image' && !state.pendingImageDataUrl) {
        imgInput.click();
      }
    });
  });

  imgInput.addEventListener('change', () => {
    const file = imgInput.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      state.pendingImageDataUrl = reader.result;
      state.tool = 'image';
      updateToolButtons();
      showToast('Image ready — click anywhere on a page to insert it!', 'success');
    };
    reader.readAsDataURL(file);
    imgInput.value = '';
  });

  root.querySelector('#ed-undo-btn').addEventListener('click', () => {
    if (!state.undoStack.length) return;
    state.redoStack.push(JSON.stringify(state.objects));
    state.objects = JSON.parse(state.undoStack.pop());
    state.selectedId = null;
    for (const p of pageViews.keys()) renderPageObjects(p);
    renderPropbar();
  });

  root.querySelector('#ed-redo-btn').addEventListener('click', () => {
    if (!state.redoStack.length) return;
    state.undoStack.push(JSON.stringify(state.objects));
    state.objects = JSON.parse(state.redoStack.pop());
    state.selectedId = null;
    for (const p of pageViews.keys()) renderPageObjects(p);
    renderPropbar();
  });

  root.querySelector('#ed-zoom-in').addEventListener('click', () => {
    setZoomScale(+(state.scale + 0.2).toFixed(2), { fitMode: null });
  });

  root.querySelector('#ed-zoom-out').addEventListener('click', () => {
    setZoomScale(+(state.scale - 0.2).toFixed(2), { fitMode: null });
  });

  fitWidthBtn.addEventListener('click', () => {
    applyFitToWidth();
  });

  // Ctrl+Scroll / trackpad pinch zoom on stage
  stage.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const clampedDelta = Math.max(-120, Math.min(120, e.deltaY));
      const factor = Math.exp(-clampedDelta * 0.0022);
      setZoomScale(state.scale * factor, {
        fitMode: null,
        anchorClientX: e.clientX,
        anchorClientY: e.clientY,
        debounceRender: true,
      });
    },
    { passive: false }
  );

  // Keep Fit-to-Width and #ed-form-popover responsive when viewport resizes
  function onWindowResize() {
    positionFormPopover();
  }
  window.addEventListener('resize', onWindowResize);

  if (typeof ResizeObserver !== 'undefined') {
    let resizeTimer = null;
    stageResizeObserver = new ResizeObserver(() => {
      positionFormPopover();
      const isNarrow = window.innerWidth < 900;
      if (state.fitMode !== 'width' && !isNarrow) return;
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (state.fitMode === 'width' || window.innerWidth < 900) applyFitToWidth();
        positionFormPopover();
      }, 80);
    });
    stageResizeObserver.observe(stage);
  }

  // Export & Apply Edits using pdf-lib
  root.querySelector('#ed-apply-btn').addEventListener('click', async () => {
    const btn = root.querySelector('#ed-apply-btn');
    const linkObjects = state.objects.filter((o) => o.type === 'link');
    const linkCheck = validateLinkObjects(linkObjects, state.numPages);
    if (!linkCheck.ok) {
      if (linkCheck.obj) {
        selectObjectInPlace(linkCheck.obj.id);
      }
      showToast(linkCheck.error, 'error');
      const errEl = propbar.querySelector('#p-link-error');
      if (errEl) {
        errEl.textContent = linkCheck.error;
        errEl.style.display = '';
      }
      return;
    }

    const formObjects = state.objects.filter((o) => o.type === 'form');
    const formCheck = validateFormFieldObjects(formObjects, existingFieldNameSet);
    if (!formCheck.ok) {
      if (formCheck.obj) {
        selectObjectInPlace(formCheck.obj.id);
      }
      showToast(formCheck.error, 'error');
      const errEl = propbar.querySelector('#p-form-error');
      if (errEl) {
        errEl.textContent = formCheck.error;
        errEl.style.display = '';
      }
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Saving PDF…';
    try {
      const redactedPages = new Set(
        state.objects.filter((o) => o.type === 'redact').map((o) => o.page)
      );
      const redactionsByPage = new Map();
      for (const o of state.objects) {
        if (o.type === 'redact') {
          if (!redactionsByPage.has(o.page)) redactionsByPage.set(o.page, []);
          redactionsByPage.get(o.page).push(o);
        }
      }
      const hasRedactions = redactedPages.size > 0;

      let outDoc;
      if (hasRedactions) {
        // Build a brand-new PDF so original page content, annotations, bookmarks,
        // metadata, and unused objects from redacted pages are never carried over.
        outDoc = await PDFDocument.create();
        const hasUnredactedPages = redactedPages.size < state.numPages;
        const srcDoc = hasUnredactedPages
          ? await PDFDocument.load(bytes)
          : null;
        const copiedPageMap = [];

        const redactScale = 200 / 72; // 200 DPI lossless PNG rasterization
        for (let p = 1; p <= state.numPages; p++) {
          if (redactedPages.has(p)) {
            const pdfPage = await pdfJsDoc.getPage(p);
            const baseVp = pdfPage.getViewport({ scale: 1 });
            const vp = pdfPage.getViewport({ scale: redactScale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.ceil(vp.width));
            canvas.height = Math.max(1, Math.ceil(vp.height));
            const rctx = canvas.getContext('2d');
            rctx.fillStyle = '#ffffff';
            rctx.fillRect(0, 0, canvas.width, canvas.height);
            await pdfPage.render({ canvasContext: rctx, viewport: vp }).promise;

            // Burn redaction boxes (including any rotation) directly into the rasterized page pixels
            const pageRedactions = state.objects.filter(
              (o) => o.page === p && o.type === 'redact'
            );
            for (const r of pageRedactions) {
              rctx.save();
              const rcx = (r.x + r.w / 2) * redactScale;
              const rcy = (r.y + r.h / 2) * redactScale;
              rctx.translate(rcx, rcy);
              if (r.rotation) {
                rctx.rotate((r.rotation * Math.PI) / 180);
              }
              rctx.fillStyle = r.fill || '#000000';
              rctx.fillRect(
                (-r.w / 2) * redactScale,
                (-r.h / 2) * redactScale,
                r.w * redactScale,
                r.h * redactScale
              );
              rctx.restore();
            }

            const pngBuf = await new Promise((resolve, reject) => {
              canvas.toBlob((blob) => {
                if (!blob) return reject(new Error('Failed to rasterize redacted page'));
                blob.arrayBuffer().then(resolve, reject);
              }, 'image/png');
            });
            const embeddedPng = await outDoc.embedPng(pngBuf);
            const newPage = outDoc.addPage([baseVp.width, baseVp.height]);
            newPage.drawImage(embeddedPng, {
              x: 0,
              y: 0,
              width: baseVp.width,
              height: baseVp.height,
            });
            copiedPageMap.push({ srcDoc, srcPageIndex: p - 1, outPageIndex: p - 1 });
          } else {
            const [copied] = await outDoc.copyPages(srcDoc, [p - 1]);
            outDoc.addPage(copied);
            copiedPageMap.push({ srcDoc, srcPageIndex: p - 1, outPageIndex: p - 1 });
          }
        }

        if (srcDoc) {
          remapInternalLinksAfterPageCopy(outDoc, copiedPageMap);
        }

        // Clear all document metadata (and new PDFDocument has no bookmarks/outlines)
        outDoc.setTitle('');
        outDoc.setAuthor('');
        outDoc.setSubject('');
        outDoc.setKeywords([]);
        outDoc.setCreator('');
        outDoc.setProducer('');
      } else {
        outDoc = await PDFDocument.load(bytes);
      }

      const missingChars = new Set();
      const pages = outDoc.getPages();
      for (const obj of state.objects) {
        if (obj.type === 'redact' || obj.type === 'link' || obj.type === 'form') continue; // Redacts rasterized; links & form fields written as /Annot below
        const page = pages[obj.page - 1];
        if (!page) continue;
        const { width: pW, height: pH } = page.getSize();
        const dim = state.pageDims[obj.page] || { widthPt: pW, heightPt: pH };
        const sx = pW / dim.widthPt;
        const sy = pH / dim.heightPt;

        if (obj.type === 'rect') {
          const box = computeRotatedPdfBox(obj.x, obj.y, obj.w, obj.h, obj.rotation, sx, sy, pH);
          const drawOpts = {
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
            color: hexToRgb(obj.fill),
            opacity: obj.opacity ?? 1,
          };
          if (box.rotateOpt) drawOpts.rotate = box.rotateOpt;
          page.drawRectangle(drawOpts);
        } else if (obj.type === 'text') {
          const res = await drawTextObjectToPdfPage({ outDoc, page, obj, dim });
          if (res?.missingChars) {
            for (const ch of res.missingChars) missingChars.add(ch);
          }
        } else if (obj.type === 'stamp') {
          const stampPng = renderStampToPng(obj.text, obj.color, obj.fontSize, obj.bordered);
          const embedded = await outDoc.embedPng(stampPng.dataUrl);
          const box = computeRotatedPdfBox(obj.x, obj.y, stampPng.w, stampPng.h, obj.rotation, sx, sy, pH);
          const drawOpts = {
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
          };
          if (box.rotateOpt) drawOpts.rotate = box.rotateOpt;
          page.drawImage(embedded, drawOpts);
        } else if (obj.type === 'image') {
          const isJpg = obj.dataUrl.startsWith('data:image/jpeg') || obj.dataUrl.startsWith('data:image/jpg');
          const imgBytes = await fetch(obj.dataUrl).then((r) => r.arrayBuffer());
          const embedded = isJpg ? await outDoc.embedJpg(imgBytes) : await outDoc.embedPng(imgBytes);
          const box = computeRotatedPdfBox(obj.x, obj.y, obj.w, obj.h, obj.rotation, sx, sy, pH);
          const drawOpts = {
            x: box.x,
            y: box.y,
            width: box.width,
            height: box.height,
          };
          if (box.rotateOpt) drawOpts.rotate = box.rotateOpt;
          page.drawImage(embedded, drawOpts);
        }
      }

      await applyLinksToPdfDoc({
        outDoc,
        pdfJsDoc,
        linkObjects,
        initialLinkIndicesByPage,
        redactedPages,
        redactionsByPage,
      });

      const formRes = await applyFormFieldsToPdfDoc({
        outDoc,
        pdfJsDoc,
        formObjects,
        existingFormFields: formFields,
        formValues: state.formValues,
        redactedPages,
        redactionsByPage,
      });
      if (formRes?.missingChars) {
        for (const ch of formRes.missingChars) missingChars.add(ch);
      }

      if (missingChars.size > 0) {
        warnUnsupportedChars(Array.from(missingChars), showToast);
      }

      const savedBytes = await outDoc.save({ updateFieldAppearances: false });
      const suffix = hasRedactions ? 'redacted' : mode === 'sign' ? 'signed' : 'edited';
      const outName = `${stripPdfExt(filename)}-${suffix}.pdf`;
      const blob = new Blob([savedBytes], { type: 'application/pdf' });
      downloadBlob(blob, outName);
      showToast(`Saved ${outName} (${formatBytes(blob.size)})`, 'success');

      openPostSaveModal({
        bytes: savedBytes,
        blob,
        filename: outName,
        redactedCount: redactedPages.size,
        onChainTool: (t, payload) => {
          cleanupObserversAndListeners();
          root.classList.remove('editor-full');
          onChainTool(t, payload);
        },
      });
    } catch (err) {
      showToast('Failed to export PDF: ' + err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.innerHTML = `${ICONS.download} Apply &amp; Save PDF`;
    }
  });

  // ============================================================================
  // FIND TEXT ACROSS PAGES
  // ============================================================================
  async function ensurePageTextIndexed(pageNum) {
    if (findIndexCache.has(pageNum)) return findIndexCache.get(pageNum);
    const pdfPage = await pdfJsDoc.getPage(pageNum);
    try {
      const data = await extractPageTextIndex(pdfPage, pageNum);
      findIndexCache.set(pageNum, data);
      return data;
    } finally {
      pdfPage.cleanup();
    }
  }

  function clearFindHighlights() {
    for (const pv of pageViews.values()) {
      if (pv.findLayer) pv.findLayer.innerHTML = '';
    }
  }

  function renderFindHighlights() {
    clearFindHighlights();
    if (!findState.open || findState.matches.length === 0) return;

    const byPage = new Map();
    findState.matches.forEach((m, idx) => {
      if (!byPage.has(m.page)) byPage.set(m.page, []);
      byPage.get(m.page).push({ match: m, idx });
    });

    for (const [pageNum, entries] of byPage.entries()) {
      const pv = pageViews.get(pageNum);
      if (!pv?.findLayer) continue;
      const frag = document.createDocumentFragment();
      for (const { match, idx } of entries) {
        const isActive = idx === findState.activeIdx;
        for (const r of match.rects) {
          const hit = document.createElement('div');
          hit.className = isActive ? 'ed-find-hit active' : 'ed-find-hit';
          hit.dataset.matchIndex = String(idx);
          hit.style.left = `${(r.x * 100).toFixed(4)}%`;
          hit.style.top = `${(r.y * 100).toFixed(4)}%`;
          hit.style.width = `${(r.w * 100).toFixed(4)}%`;
          hit.style.height = `${(r.h * 100).toFixed(4)}%`;
          frag.appendChild(hit);
        }
      }
      pv.findLayer.appendChild(frag);
    }
  }

  async function updateFindNotice() {
    if (!findState.open) {
      findNoticeEl.classList.add('hidden');
      findNoticeEl.textContent = '';
      return;
    }
    const curPage = state.currentPage || 1;
    const curData = await ensurePageTextIndexed(curPage);
    if (!curData.hasSearchableText) {
      let anySearchable = false;
      if (findIndexCache.size === state.numPages) {
        for (const d of findIndexCache.values()) {
          if (d.hasSearchableText) {
            anySearchable = true;
            break;
          }
        }
      }
      if (findIndexCache.size === state.numPages && !anySearchable) {
        findNoticeEl.textContent = 'No searchable text on this page (scanned PDF — run OCR PDF first).';
      } else {
        findNoticeEl.textContent = 'No searchable text on this page.';
      }
      findNoticeEl.classList.remove('hidden');
      return;
    }
    findNoticeEl.classList.add('hidden');
    findNoticeEl.textContent = '';
  }

  function updateFindCountUI() {
    const hasQuery = normalizeQuery(findState.query, { exact: findState.exact }).length > 0;
    if (!hasQuery) {
      findCountEl.textContent = '';
      findPrevBtn.disabled = true;
      findNextBtn.disabled = true;
      return;
    }
    const total = findState.matches.length;
    findCountEl.textContent = total > 0 ? `${findState.activeIdx + 1} / ${total}` : '0 / 0';
    findPrevBtn.disabled = total === 0;
    findNextBtn.disabled = total === 0;
  }

  async function goToFindMatch(index) {
    const total = findState.matches.length;
    if (total === 0) {
      findState.activeIdx = -1;
      updateFindCountUI();
      renderFindHighlights();
      return;
    }
    const wrapped = ((index % total) + total) % total;
    findState.activeIdx = wrapped;
    updateFindCountUI();
    renderFindHighlights();

    const match = findState.matches[wrapped];
    const pv = pageViews.get(match.page);
    if (pv) {
      const firstRect = match.rects[0];
      const pageTop = pv.wrap.offsetTop;
      const targetY = pageTop + (firstRect ? firstRect.y * pv.wrap.offsetHeight : 0);
      const desiredTop = Math.max(0, targetY - stage.clientHeight * 0.35);
      stage.scrollTo({ top: desiredTop, behavior: 'auto' });
      pv.isVisible = true;
      setCurrentPageIndicator(match.page);
      await ensurePageRendered(match.page);
    }
    await updateFindNotice();
  }

  async function runFind() {
    const myRunId = ++findState.runId;
    const rawQuery = findInput.value;
    const exact = findExactEl.checked;
    findState.query = rawQuery;
    findState.exact = exact;

    const normQ = normalizeQuery(rawQuery, { exact });
    if (!normQ) {
      findState.matches = [];
      findState.activeIdx = -1;
      clearFindHighlights();
      updateFindCountUI();
      await updateFindNotice();
      return;
    }

    const allMatches = [];
    for (let p = 1; p <= state.numPages; p++) {
      if (myRunId !== findState.runId) return;
      const pageData = await ensurePageTextIndexed(p);
      if (myRunId !== findState.runId) return;
      const pageMatches = findMatchesInPage(pageData, rawQuery, { exact });
      if (pageMatches.length > 0) {
        allMatches.push(...pageMatches);
      }
      if (p % 10 === 0) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    if (myRunId !== findState.runId) return;

    findState.matches = allMatches;
    if (allMatches.length === 0) {
      findState.activeIdx = -1;
      clearFindHighlights();
      updateFindCountUI();
      await updateFindNotice();
      return;
    }

    await goToFindMatch(0);
  }

  function openFindBar() {
    findState.open = true;
    findBar.classList.remove('hidden');
    findBtn.classList.add('active');
    findInput.focus();
    findInput.select();
    void updateFindNotice();
    if (findInput.value.trim()) {
      void runFind();
    } else {
      updateFindCountUI();
    }
  }

  function closeFindBar() {
    findState.open = false;
    findState.runId++;
    findState.matches = [];
    findState.activeIdx = -1;
    findBar.classList.add('hidden');
    findBtn.classList.remove('active');
    findNoticeEl.classList.add('hidden');
    findNoticeEl.textContent = '';
    clearFindHighlights();
    updateFindCountUI();
  }

  findBtn.addEventListener('click', () => {
    if (findState.open) {
      findInput.focus();
      findInput.select();
    } else {
      openFindBar();
    }
  });
  findCloseBtn.addEventListener('click', closeFindBar);
  findInput.addEventListener('input', () => void runFind());
  findExactEl.addEventListener('change', () => void runFind());
  findPrevBtn.addEventListener('click', () => void goToFindMatch(findState.activeIdx - 1));
  findNextBtn.addEventListener('click', () => void goToFindMatch(findState.activeIdx + 1));
  findInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (findState.matches.length > 0) {
        void goToFindMatch(findState.activeIdx + (e.shiftKey ? -1 : 1));
      } else {
        void runFind();
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeFindBar();
    }
  });

  // Keyboard shortcuts (Find, Undo, Redo, Duplicate, Copy, Paste, Delete, Arrow-key Nudge)
  function onKeyDown(e) {
    if (!document.body.contains(root.querySelector('.editor-shell'))) {
      cleanupObserversAndListeners();
      return;
    }
    const activeEl = document.activeElement;
    const isTyping = activeEl && (activeEl.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName));
    const mod = e.ctrlKey || e.metaKey;
    const keyLower = e.key.toLowerCase();

    // Ctrl+F / Cmd+F: do NOT hijack browser find when focus is inside another text box
    // (such as a contenteditable text annotation or form field).
    if (mod && keyLower === 'f') {
      if (activeEl === findInput) {
        e.preventDefault();
        findInput.select();
        return;
      }
      if (isTyping) {
        return;
      }
      e.preventDefault();
      openFindBar();
      return;
    }

    if (e.key === 'Escape' && findState.open && !isTyping) {
      e.preventDefault();
      closeFindBar();
      return;
    }

    if (
      e.key === 'Escape' &&
      formPopover &&
      !formPopover.classList.contains('hidden') &&
      (!isTyping || formPopover.contains(activeEl))
    ) {
      e.preventDefault();
      if (formPopover.contains(activeEl)) activeEl.blur();
      selectObjectInPlace(null);
      return;
    }

    if (isTyping) return;

    if (e.key === 'Escape' && state.tool !== 'select') {
      e.preventDefault();
      state.tool = 'select';
      updateToolButtons();
      return;
    }

    if (mod && keyLower === 'z' && !e.shiftKey) {
      e.preventDefault();
      root.querySelector('#ed-undo-btn').click();
    } else if ((mod && keyLower === 'y') || (mod && keyLower === 'z' && e.shiftKey)) {
      e.preventDefault();
      root.querySelector('#ed-redo-btn').click();
    } else if (mod && keyLower === 'd' && state.selectedId) {
      e.preventDefault();
      duplicateSelected();
    } else if (mod && keyLower === 'c' && state.selectedId) {
      e.preventDefault();
      copySelected();
    } else if (mod && keyLower === 'v' && state.clipboardObj) {
      e.preventDefault();
      pasteClipboard();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selectedId) {
      e.preventDefault();
      deleteSelected();
    } else if (state.selectedId && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
      const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
      nudgeSelected(dx, dy);
    }
  }
  window.addEventListener('keydown', onKeyDown);

  const sidebarToggleBtn = root.querySelector('#ed-sidebar-toggle');
  if (sidebarToggleBtn) {
    sidebarToggleBtn.addEventListener('click', () => {
      const isOpen = sidebar.classList.toggle('open');
      sidebarToggleBtn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
    });
    sidebar.addEventListener('click', (e) => {
      if (window.innerWidth < 900 && e.target.closest('.editor-side-thumb')) {
        sidebar.classList.remove('open');
        sidebarToggleBtn.setAttribute('aria-expanded', 'false');
      }
    });
  }

  updateToolButtons();
  await initStagePages();
  if (window.innerWidth < 900) {
    applyFitToWidth();
  }
  try {
    const extracted = await extractExistingLinks(pdfLibDoc, pdfJsDoc);
    initialLinkIndicesByPage = extracted.initialLinkIndicesByPage;
    const pagesWithLinks = new Set();
    for (const link of extracted.links) {
      state.objects.push({
        id: nextObjId++,
        type: 'link',
        rotation: 0,
        ...link,
      });
      pagesWithLinks.add(link.page);
    }
    for (const p of pagesWithLinks) {
      renderPageObjects(p);
    }
  } catch (err) {
    console.warn('Could not parse existing links:', err);
  }
  initSidebar();

  if (mode === 'sign') {
    openSignatureModal((dataUrl) => {
      state.pendingImageDataUrl = dataUrl;
      state.tool = 'sign';
      updateToolButtons();
      showToast('Signature ready — click anywhere on the document to place it!', 'success');
    });
  }
}

function drawLineOrArrow(ctx, x1, y1, x2, y2, isArrow) {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  if (isArrow) {
    const angle = Math.atan2(y2 - y1, x2 - x1);
    const head = Math.max(10, ctx.lineWidth * 4);
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
    ctx.stroke();
  }
}

function renderStampToPng(text, color, fontSize, bordered) {
  const hi = 3;
  const padX = bordered ? 14 : 6;
  const padY = bordered ? 8 : 4;
  const tmp = document.createElement('canvas');
  const tctx = tmp.getContext('2d');
  tctx.font = `800 ${fontSize}px "Segoe UI", Arial, sans-serif`;
  const textW = Math.ceil(tctx.measureText(text).width);
  const w = textW + padX * 2;
  const h = fontSize * 1.35 + padY * 2;

  const c = document.createElement('canvas');
  c.width = Math.ceil(w * hi);
  c.height = Math.ceil(h * hi);
  const ctx = c.getContext('2d');
  ctx.scale(hi, hi);
  if (bordered) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.strokeRect(2, 2, w - 4, h - 4);
  }
  ctx.fillStyle = color;
  ctx.font = `800 ${fontSize}px "Segoe UI", Arial, sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, padX, h / 2 + 1);
  return { dataUrl: c.toDataURL('image/png'), w, h };
}

function openSignatureModal(onComplete) {
  const modalRoot = document.getElementById('modal-root');
  const saved = loadSavedSignatures();
  let activeTab = 'draw';
  let inkColor = '#111816';
  let typedFont = '"Brush Script MT", "Segoe Script", cursive';

  modalRoot.innerHTML = `
    <div class="modal-backdrop" id="sig-backdrop">
      <div class="modal-card">
        <div class="modal-header">
          <h3>Create or Select Signature</h3>
          <button class="icon-btn" id="sig-close-btn">&times;</button>
        </div>

        <div class="sig-tabs">
          <button class="btn btn-sm btn-primary" data-sig-tab="draw">Draw</button>
          <button class="btn btn-sm btn-secondary" data-sig-tab="type">Type</button>
          <button class="btn btn-sm btn-secondary" data-sig-tab="upload">Upload</button>
          ${saved.length ? `<button class="btn btn-sm btn-secondary" data-sig-tab="saved">Saved (${saved.length})</button>` : ''}
        </div>

        <div id="sig-pane-draw">
          <canvas id="sig-pad" class="sig-canvas" width="510" height="170" style="touch-action:none;"></canvas>
          <div style="display:flex;align-items:center;justify-content:space-between;margin-top:10px;">
            <div style="display:flex;align-items:center;gap:8px;">
              <label style="font-size:12.5px;font-weight:600;">Ink:</label>
              <button class="btn btn-sm btn-secondary" data-ink="#111816">Black</button>
              <button class="btn btn-sm btn-secondary" data-ink="#1d4ed8">Blue</button>
              <button class="btn btn-sm btn-secondary" data-ink="#0f766e">Teal</button>
            </div>
            <button class="btn btn-sm btn-ghost" id="sig-clear-btn">Clear</button>
          </div>
        </div>

        <div id="sig-pane-type" class="hidden">
          <div class="form-field" style="margin-bottom:12px;">
            <label>Your Name or Initials</label>
            <input class="form-input" id="sig-type-input" type="text" placeholder="e.g. Sushan Dhewaju" value="Sushan" />
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;" id="sig-style-grid">
            <button class="sig-style-btn active" data-sfont='"Brush Script MT", "Segoe Script", cursive' style="font-family:'Brush Script MT','Segoe Script',cursive;">Sushan</button>
            <button class="sig-style-btn" data-sfont='Georgia, serif' style="font-family:Georgia,serif;font-style:italic;">Sushan</button>
            <button class="sig-style-btn" data-sfont='"Lucida Handwriting", cursive' style="font-family:'Lucida Handwriting',cursive;">Sushan</button>
            <button class="sig-style-btn" data-sfont='"Courier New", monospace' style="font-family:'Courier New',monospace;font-weight:700;">Sushan</button>
          </div>
        </div>

        <div id="sig-pane-upload" class="hidden">
          <input type="file" id="sig-upload-input" accept="image/png,image/jpeg,image/webp" class="form-input" />
          <p style="font-size:12px;color:var(--text-muted);margin-top:8px;">Upload a transparent PNG or scan of your signature.</p>
        </div>

        <div id="sig-pane-saved" class="hidden">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;" id="sig-saved-grid"></div>
        </div>

        <div class="action-bar" style="margin-top:16px;padding-top:14px;">
          <button class="btn btn-secondary" id="sig-cancel-btn">Cancel</button>
          <button class="btn btn-primary" id="sig-use-btn">Use Signature</button>
        </div>
      </div>
    </div>
  `;

  const close = () => { modalRoot.innerHTML = ''; };
  modalRoot.querySelector('#sig-close-btn').addEventListener('click', close);
  modalRoot.querySelector('#sig-cancel-btn').addEventListener('click', close);

  // Draw pad logic using Pointer Events (mouse, touch, pen)
  const canvas = modalRoot.querySelector('#sig-pad');
  const ctx = canvas.getContext('2d');
  let drawing = false;
  let activePointerId = null;
  let hasDrawn = false;
  const getPos = (e) => {
    const r = canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * canvas.width,
      y: ((e.clientY - r.top) / r.height) * canvas.height,
    };
  };
  canvas.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    drawing = true;
    activePointerId = e.pointerId;
    hasDrawn = true;
    try { canvas.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    const p = getPos(e);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!drawing || (activePointerId != null && e.pointerId !== activePointerId)) return;
    e.preventDefault();
    const p = getPos(e);
    ctx.strokeStyle = inkColor;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  });
  const stopSigDraw = (e) => {
    if (activePointerId != null && e.pointerId !== activePointerId) return;
    drawing = false;
    activePointerId = null;
  };
  canvas.addEventListener('pointerup', stopSigDraw);
  canvas.addEventListener('pointercancel', stopSigDraw);

  modalRoot.querySelector('#sig-clear-btn').addEventListener('click', () => {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    hasDrawn = false;
  });
  modalRoot.querySelectorAll('[data-ink]').forEach((b) => b.addEventListener('click', () => { inkColor = b.dataset.ink; }));

  // Type tab logic
  const typeInput = modalRoot.querySelector('#sig-type-input');
  const styleBtns = modalRoot.querySelectorAll('.sig-style-btn');
  typeInput.addEventListener('input', () => {
    const txt = typeInput.value || 'Signature';
    styleBtns.forEach((b) => { b.textContent = txt; });
  });
  styleBtns.forEach((b) => b.addEventListener('click', () => {
    styleBtns.forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    typedFont = b.dataset.sfont;
  }));

  // Saved signatures
  const savedGrid = modalRoot.querySelector('#sig-saved-grid');
  if (savedGrid) {
    saved.forEach((url) => {
      const btn = document.createElement('button');
      btn.className = 'sig-style-btn';
      btn.innerHTML = `<img src="${url}" style="max-height:54px;max-width:100%;" />`;
      btn.addEventListener('click', () => {
        close();
        onComplete(url);
      });
      savedGrid.appendChild(btn);
    });
  }

  // Tabs switch
  modalRoot.querySelectorAll('[data-sig-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      activeTab = tabBtn.dataset.sigTab;
      modalRoot.querySelectorAll('[data-sig-tab]').forEach((b) => {
        b.className = `btn btn-sm ${b.dataset.sigTab === activeTab ? 'btn-primary' : 'btn-secondary'}`;
      });
      ['draw', 'type', 'upload', 'saved'].forEach((t) => {
        modalRoot.querySelector(`#sig-pane-${t}`)?.classList.toggle('hidden', t !== activeTab);
      });
    });
  });

  modalRoot.querySelector('#sig-use-btn').addEventListener('click', () => {
    if (activeTab === 'draw') {
      if (!hasDrawn) { showToast('Please draw your signature first', 'error'); return; }
      const url = canvas.toDataURL('image/png');
      saveSignatureToStorage(url);
      close();
      onComplete(url);
    } else if (activeTab === 'type') {
      const txt = (typeInput.value || '').trim();
      if (!txt) { showToast('Please type a signature', 'error'); return; }
      const c = document.createElement('canvas');
      c.width = 480;
      c.height = 130;
      const tctx = c.getContext('2d');
      tctx.fillStyle = inkColor;
      tctx.font = `italic 56px ${typedFont}`;
      tctx.textBaseline = 'middle';
      tctx.fillText(txt, 18, 68);
      const url = c.toDataURL('image/png');
      saveSignatureToStorage(url);
      close();
      onComplete(url);
    } else if (activeTab === 'upload') {
      const f = modalRoot.querySelector('#sig-upload-input').files?.[0];
      if (!f) { showToast('Please select a signature image file', 'error'); return; }
      const reader = new FileReader();
      reader.onload = () => {
        saveSignatureToStorage(reader.result);
        close();
        onComplete(reader.result);
      };
      reader.readAsDataURL(f);
    }
  });
}

function openPostSaveModal({ bytes, blob, filename, redactedCount = 0, onChainTool }) {
  const modalRoot = document.getElementById('modal-root');
  modalRoot.innerHTML = `
    <div class="modal-backdrop">
      <div class="modal-card">
        <div class="modal-header">
          <h3>PDF Saved Successfully</h3>
          <button class="icon-btn" id="ps-close">&times;</button>
        </div>
        <p style="margin:0 0 12px;color:var(--text-secondary);">
          <strong>${escapeHtml(filename)}</strong> (${formatBytes(blob.size)}) has been downloaded.
          Want to continue processing it with another tool?
        </p>
        ${redactedCount > 0 ? `
          <p id="ps-redact-note" style="margin:0 0 14px;padding:10px 12px;border-radius:var(--radius-sm);background:var(--danger-soft);color:var(--danger);font-size:12.5px;font-weight:600;">
            ${redactedCount} redacted page${redactedCount === 1 ? '' : 's'} rasterized to image${redactedCount === 1 ? '' : 's'} (selectable text removed on redacted pages), and document metadata &amp; bookmarks were stripped.
          </p>
        ` : ''}
        <div style="display:flex;flex-wrap:wrap;gap:8px;margin-bottom:16px;">
          ${redactedCount > 0 ? '<button class="btn btn-primary btn-sm" id="ps-ocr-btn" data-ps="ocr">Run OCR on Result</button>' : ''}
          <button class="btn btn-secondary btn-sm" data-ps="compress">Compress PDF</button>
          <button class="btn btn-secondary btn-sm" data-ps="protect">Protect with Password</button>
          <button class="btn btn-secondary btn-sm" data-ps="flatten">Flatten Forms</button>
          <button class="btn btn-secondary btn-sm" data-ps="watermark">Add Watermark</button>
          <button class="btn btn-secondary btn-sm" data-ps="page-numbers">Add Page Numbers</button>
          <button class="btn btn-secondary btn-sm" data-ps="organize">Organize Pages</button>
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px;">
          <button class="btn btn-secondary" id="ps-redownload">Download Again</button>
          <button class="btn btn-primary" id="ps-stay">Keep Editing</button>
        </div>
      </div>
    </div>
  `;
  const close = () => { modalRoot.innerHTML = ''; };
  modalRoot.querySelector('#ps-close').addEventListener('click', close);
  modalRoot.querySelector('#ps-stay').addEventListener('click', close);
  modalRoot.querySelector('#ps-redownload').addEventListener('click', () => downloadBlob(blob, filename));
  modalRoot.querySelectorAll('[data-ps]').forEach((b) => {
    b.addEventListener('click', () => {
      close();
      onChainTool(b.dataset.ps, { bytes, filename });
    });
  });
}
