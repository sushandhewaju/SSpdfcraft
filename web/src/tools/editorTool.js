import { PDFDocument } from 'pdf-lib';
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
} from '../utils/pdfEngine.js';
import { ICONS } from '../utils/icons.js';
import {
  createTextObject,
  createTextObjectElement,
  updateTextObjectStylesInPlace,
  drawTextObjectToPdfPage,
} from './editorText.js';
import { warnUnsupportedChars } from '../utils/pdfFonts.js';

const SAVED_SIGS_KEY = 'sspdfcraft_saved_signatures_v1';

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

export function mountEditorTool(root, { mode = 'edit', initialPdf = null, onBack, onChainTool }) {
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
      <div class="workspace-card" id="ed-drop-card"></div>
    `;
    root.querySelector('#ed-back-home').addEventListener('click', onBack);
    const dropCard = root.querySelector('#ed-drop-card');
    dropCard.appendChild(
      createDropzone({
        title: mode === 'sign' ? 'Drop a PDF to Fill & Sign' : 'Drop a PDF to Edit Visually',
        subtitle: 'Unlimited pages, zero watermarks, 100% local & private',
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
    pdfJsDoc = await loadPdfJs(bytes);
  } catch (err) {
    root.classList.remove('editor-full');
    showToast('Failed to open PDF: ' + err.message, 'error');
    onBack();
    return;
  }

  // Detect AcroForm fields if present
  let formFields = [];
  try {
    const form = pdfLibDoc.getForm();
    formFields = form.getFields().map((f) => {
      const typeName = f.constructor.name;
      let val = '';
      if (typeName === 'PDFTextField') val = f.getText() || '';
      else if (typeName === 'PDFCheckBox') val = f.isChecked();
      else if (typeName === 'PDFDropdown' || typeName === 'PDFOptionList') val = (f.getSelected() || [])[0] || '';
      return { name: f.getName(), type: typeName, value: val };
    });
  } catch {
    formFields = [];
  }

  const state = {
    tool: mode === 'sign' ? 'sign' : 'text',
    scale: 1.25,
    numPages: pdfJsDoc.numPages,
    currentPage: 1,
    objects: [], // { id, page, type, x, y, w, h, ... } normalized to unscaled PDF points (top-left origin!)
    selectedId: null,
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
    pendingImageDataUrl: null,
    pageDims: {}, // pageNum -> { widthPt, heightPt }
    formValues: Object.fromEntries(formFields.map((f) => [f.name, f.value])),
  };

  let nextObjId = 1;
  const pageViews = new Map(); // pageNum -> { wrap, pdfCanvas, drawCanvas, objLayer, widthPt, heightPt }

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
          <span style="font-weight:700;font-size:13px;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="${escapeHtml(filename)}">${escapeHtml(filename)}</span>
          <span class="editor-divider"></span>

          <button class="ed-tool-btn" data-ed-tool="select" title="Select & Move (V)">Select</button>
          <button class="ed-tool-btn" data-ed-tool="text" title="Add Text (T)">Text</button>
          <button class="ed-tool-btn" data-ed-tool="whiteout" title="Whiteout (cover-only — does not remove underlying text)">Whiteout (Cover)</button>
          <button class="ed-tool-btn" data-ed-tool="redact" title="Permanently redact — rasterizes redacted pages and removes underlying text">Redact</button>
          <button class="ed-tool-btn" data-ed-tool="highlight" title="Highlight Area (H)">Highlight</button>
          <button class="ed-tool-btn" data-ed-tool="draw" title="Freehand Pen (P)">Draw</button>
          <button class="ed-tool-btn" data-ed-tool="shape" title="Shapes: Rect, Circle, Line, Arrow">Shapes</button>
          <button class="ed-tool-btn" data-ed-tool="sign" title="Add Signature / Initials (S)">Sign</button>
          <button class="ed-tool-btn" data-ed-tool="image" title="Insert Image / Logo (I)">Image</button>
          <button class="ed-tool-btn" data-ed-tool="stamp" title="Stamps, Checkmarks, Dates">Stamp</button>
        </div>

        <div class="editor-tool-group">
          <button class="btn btn-ghost btn-sm" id="ed-undo-btn" title="Undo (Ctrl+Z)">Undo</button>
          <button class="btn btn-ghost btn-sm" id="ed-redo-btn" title="Redo (Ctrl+Y)">Redo</button>
          <span class="editor-divider"></span>
          <button class="btn btn-secondary btn-sm" id="ed-zoom-out" title="Zoom Out">&minus;</button>
          <span id="ed-zoom-label" style="font-size:12.5px;font-weight:700;min-width:44px;text-align:center;">125%</span>
          <button class="btn btn-secondary btn-sm" id="ed-zoom-in" title="Zoom In">+</button>
          <span class="editor-divider"></span>
          <button class="btn btn-primary btn-sm" id="ed-apply-btn">${ICONS.download} Apply &amp; Save PDF</button>
        </div>
      </div>

      <div class="editor-propbar" id="ed-propbar"></div>

      <div class="editor-body">
        <aside class="editor-sidebar" id="ed-sidebar"></aside>
        <section class="editor-stage" id="ed-stage"></section>
        ${formFields.length > 0 ? `<aside class="editor-form-panel" id="ed-form-panel"></aside>` : ''}
      </div>
    </div>
    <input type="file" id="ed-img-input" accept="image/png,image/jpeg,image/webp" class="hidden" />
  `;

  const propbar = root.querySelector('#ed-propbar');
  const sidebar = root.querySelector('#ed-sidebar');
  const stage = root.querySelector('#ed-stage');
  const imgInput = root.querySelector('#ed-img-input');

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
            <input type="checkbox" ${state.formValues[f.name] ? 'checked' : ''} />
            <span>${escapeHtml(f.name)}</span>
          </label>
        `;
        wrap.querySelector('input').addEventListener('change', (e) => {
          state.formValues[f.name] = e.target.checked;
        });
      } else {
        wrap.innerHTML = `
          <label>${escapeHtml(f.name)}</label>
          <input class="form-input" type="text" value="${escapeHtml(state.formValues[f.name])}" />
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
      highlight: 'crosshair',
      draw: 'crosshair',
      shape: 'crosshair',
      sign: 'copy',
      image: 'copy',
      stamp: 'copy',
    };
    const cur = cursorMap[state.tool] || 'default';
    for (const pv of pageViews.values()) {
      pv.drawCanvas.style.cursor = cur;
      pv.drawCanvas.style.pointerEvents = state.tool === 'select' ? 'none' : 'auto';
    }
  }

  function renderPropbar() {
    const sel = state.objects.find((o) => o.id === state.selectedId);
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
        <span style="color:var(--text-muted);margin-left:auto;">Click anywhere on a page to place text</span>
      `;
    } else if (state.tool === 'whiteout') {
      html = `
        <span class="prop-item"><label>Cover Color</label>
          <input class="prop-color" id="p-fill" type="color" value="${state.fillColor}" />
        </span>
        <button class="btn btn-secondary btn-sm" id="p-white-preset">White (#FFF)</button>
        <span style="color:var(--text-muted);margin-left:auto;">Cover-only — visually hides content without removing underlying text. Use <strong>Redact</strong> to permanently delete text.</span>
      `;
    } else if (state.tool === 'redact' || sel?.type === 'redact') {
      const rCol = sel?.type === 'redact' ? sel.fill : state.redactColor;
      html = `
        <span class="prop-item"><label>Redact Color</label>
          <input class="prop-color" id="p-redact-fill" type="color" value="${rCol}" />
        </span>
        <button class="btn btn-secondary btn-sm" id="p-redact-black">Black (#000)</button>
        <span id="p-redact-warning" style="color:var(--danger);font-weight:600;margin-left:auto;">Permanent redaction: redacted pages lose selectable text (rasterized on save) and metadata/bookmarks are removed.</span>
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
        <span style="color:var(--text-muted);margin-left:auto;">Click &amp; drag on any page to draw freehand</span>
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
        <span style="color:var(--text-muted);margin-left:auto;">Click &amp; drag on a page to draw shape</span>
      `;
    } else if (state.tool === 'sign') {
      html = `
        <button class="btn btn-primary btn-sm" id="p-open-sig-modal">+ Create / Choose Signature</button>
        <span style="color:var(--text-muted);">${
          state.pendingImageDataUrl
            ? 'Signature ready — click anywhere on a page to place it!'
            : 'Create or pick a signature, then click on the page to place it.'
        }</span>
      `;
    } else if (state.tool === 'image') {
      html = `
        <button class="btn btn-primary btn-sm" id="p-pick-img">Choose Image (PNG/JPG)</button>
        <span style="color:var(--text-muted);">${
          state.pendingImageDataUrl
            ? 'Image loaded — click anywhere on a page to stamp it!'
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
        <span style="color:var(--text-muted);margin-left:auto;">Click anywhere on a page to place stamp</span>
      `;
    } else {
      html = `
        <span style="color:var(--text-secondary);">Select any added element to move, resize, edit, or press <strong>Delete</strong> to remove it.</span>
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
      }
    });
    const applySizeChange = (e, recordSnapshot) => {
      const v = Math.max(6, Math.min(96, parseInt(e.target.value, 10) || 16));
      state.fontSize = v;
      if (sel?.type === 'text') {
        if (recordSnapshot) snapshot();
        sel.fontSize = v;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
      }
    };
    propbar.querySelector('#p-size')?.addEventListener('input', (e) => applySizeChange(e, false));
    propbar.querySelector('#p-size')?.addEventListener('change', (e) => applySizeChange(e, true));
    propbar.querySelector('#p-color')?.addEventListener('input', (e) => {
      state.color = e.target.value;
      if (sel?.type === 'text') {
        sel.color = e.target.value;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
      } else if (sel) {
        sel.color = e.target.value;
        renderPageObjects(sel.page);
      }
    });
    const boldBtn = propbar.querySelector('#p-bold');
    boldBtn?.addEventListener('mousedown', (e) => e.preventDefault());
    boldBtn?.addEventListener('click', () => {
      state.fontBold = !state.fontBold;
      if (sel?.type === 'text') {
        snapshot();
        sel.bold = !sel.bold;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        boldBtn.className = `btn btn-sm ${sel.bold ? 'btn-primary' : 'btn-secondary'}`;
      } else {
        renderPropbar();
      }
    });
    const italicBtn = propbar.querySelector('#p-italic');
    italicBtn?.addEventListener('mousedown', (e) => e.preventDefault());
    italicBtn?.addEventListener('click', () => {
      state.fontItalic = !state.fontItalic;
      if (sel?.type === 'text') {
        snapshot();
        sel.italic = !sel.italic;
        updateTextObjectStylesInPlace(stage, sel, state.scale);
        italicBtn.className = `btn btn-sm ${sel.italic ? 'btn-primary' : 'btn-secondary'}`;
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

  // Render thumbnails in sidebar + all pages in stage
  async function renderAllPages() {
    stage.innerHTML = '';
    pageViews.clear();
    document.getElementById('ed-zoom-label').textContent = `${Math.round(state.scale * 100)}%`;

    for (let p = 1; p <= state.numPages; p++) {
      const wrap = document.createElement('div');
      wrap.className = 'editor-page-wrap';
      wrap.dataset.page = p;

      const pdfCanvas = document.createElement('canvas');
      pdfCanvas.className = 'editor-pdf-canvas';

      const drawCanvas = document.createElement('canvas');
      drawCanvas.className = 'editor-overlay-canvas';

      const objLayer = document.createElement('div');
      objLayer.className = 'editor-objects-layer';

      wrap.appendChild(pdfCanvas);
      wrap.appendChild(drawCanvas);
      wrap.appendChild(objLayer);
      stage.appendChild(wrap);

      const { width, height, page } = await renderPageToCanvas(pdfJsDoc, p, pdfCanvas, state.scale);
      const baseVp = page.getViewport({ scale: 1 });
      state.pageDims[p] = { widthPt: baseVp.width, heightPt: baseVp.height };

      wrap.style.width = `${Math.floor(width)}px`;
      wrap.style.height = `${Math.floor(height)}px`;
      drawCanvas.width = Math.floor(width);
      drawCanvas.height = Math.floor(height);
      drawCanvas.style.width = `${Math.floor(width)}px`;
      drawCanvas.style.height = `${Math.floor(height)}px`;

      const pv = { wrap, pdfCanvas, drawCanvas, objLayer, widthPt: baseVp.width, heightPt: baseVp.height };
      pageViews.set(p, pv);
      attachPageInteractions(p, pv);
      renderPageObjects(p);
    }
    updateCursors();
  }

  async function renderSidebar() {
    sidebar.innerHTML = '';
    for (let p = 1; p <= state.numPages; p++) {
      const card = document.createElement('div');
      card.className = `editor-side-thumb ${p === 1 ? 'active' : ''}`;
      card.dataset.page = p;
      const thumb = await renderThumbnailCanvas(pdfJsDoc, p, 128);
      card.appendChild(thumb);
      const lbl = document.createElement('span');
      lbl.textContent = `Page ${p}`;
      card.appendChild(lbl);
      card.addEventListener('click', () => {
        sidebar.querySelectorAll('.editor-side-thumb').forEach((el) => el.classList.remove('active'));
        card.classList.add('active');
        const target = pageViews.get(p)?.wrap;
        if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      sidebar.appendChild(card);
    }
  }

  function attachPageInteractions(pageNum, pv) {
    const { drawCanvas } = pv;
    const ctx = drawCanvas.getContext('2d');
    let isDrawing = false;
    let startPt = null;
    let freePoints = [];

    const toPt = (e) => {
      const rect = drawCanvas.getBoundingClientRect();
      return {
        x: (e.clientX - rect.left) / state.scale,
        y: (e.clientY - rect.top) / state.scale,
      };
    };

    drawCanvas.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      const pt = toPt(e);

      if (state.tool === 'text') {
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
        state.tool = 'select';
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
        };
        state.objects.push(obj);
        state.selectedId = obj.id;
        state.tool = 'select';
        renderPageObjects(pageNum);
        updateToolButtons();
        return;
      }

      if (['whiteout', 'redact', 'highlight', 'draw', 'shape'].includes(state.tool)) {
        isDrawing = true;
        startPt = pt;
        freePoints = [pt];
      }
    });

    drawCanvas.addEventListener('mousemove', (e) => {
      if (!isDrawing || !startPt) return;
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
      isDrawing = false;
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

        // Render high-res transparent PNG for crisp export & easy drag/resize!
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
          dataUrl: off.toDataURL('image/png'),
        };
        state.objects.push(obj);
        state.selectedId = obj.id;
        renderPageObjects(pageNum);
        return;
      }

      const x = Math.min(startPt.x, pt.x);
      const y = Math.min(startPt.y, pt.y);
      const w = Math.abs(pt.x - startPt.x);
      const h = Math.abs(pt.y - startPt.y);
      if (w < 4 && h < 4) return;

      snapshot();
      if (state.tool === 'whiteout') {
        const obj = { id: nextObjId++, page: pageNum, type: 'rect', x, y, w, h, fill: state.fillColor, opacity: 1 };
        state.objects.push(obj);
        state.selectedId = obj.id;
      } else if (state.tool === 'redact') {
        const obj = { id: nextObjId++, page: pageNum, type: 'redact', x, y, w, h, fill: state.redactColor, opacity: 1 };
        state.objects.push(obj);
        state.selectedId = obj.id;
      } else if (state.tool === 'highlight') {
        const obj = { id: nextObjId++, page: pageNum, type: 'rect', x, y, w, h, fill: state.highlightColor, opacity: 0.38 };
        state.objects.push(obj);
        state.selectedId = obj.id;
      } else if (state.tool === 'shape') {
        // Rasterize shapes to transparent high-res PNG so circles/arrows/lines look identical in editor & PDF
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
          dataUrl: off.toDataURL('image/png'),
        };
        state.objects.push(obj);
        state.selectedId = obj.id;
      }

      renderPageObjects(pageNum);
      renderPropbar();
    };

    drawCanvas.addEventListener('mouseup', finishDraw);
  }

  function selectObjectInPlace(objId) {
    if (state.selectedId === objId) return;
    state.selectedId = objId;
    for (const p of pageViews.keys()) {
      pageViews.get(p).objLayer.querySelectorAll('.ed-obj').forEach((n) => {
        n.classList.toggle('selected', n.dataset.objId === String(objId));
      });
    }
    renderPropbar();
  }

  function startObjectDrag(e, el, obj) {
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = obj.x;
    const origY = obj.y;
    let moved = false;
    const onMove = (ev) => {
      const dx = (ev.clientX - startX) / state.scale;
      const dy = (ev.clientY - startY) / state.scale;
      if (!moved && Math.hypot(dx, dy) > 3) {
        moved = true;
        snapshot();
      }
      if (moved) {
        obj.x = Math.max(0, origX + dx);
        obj.y = Math.max(0, origY + dy);
        el.style.left = `${obj.x * state.scale}px`;
        el.style.top = `${obj.y * state.scale}px`;
      }
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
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
        });
        pv.objLayer.appendChild(textEl);
        continue;
      }

      const el = document.createElement('div');
      el.className = `ed-obj ${obj.id === state.selectedId ? 'selected' : ''}`;
      el.dataset.objId = String(obj.id);
      el.style.left = `${obj.x * state.scale}px`;
      el.style.top = `${obj.y * state.scale}px`;

      if (obj.type === 'rect' || obj.type === 'redact') {
        el.style.width = `${obj.w * state.scale}px`;
        el.style.height = `${obj.h * state.scale}px`;
        el.style.background = obj.fill;
        el.style.opacity = String(obj.opacity ?? 1);
        if (obj.type === 'redact') {
          el.dataset.objType = 'redact';
          el.style.border = '2px dashed #dc2626';
          el.style.boxSizing = 'border-box';
        }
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
      }

      // Delete handle
      const delBtn = document.createElement('button');
      delBtn.className = 'ed-obj-del';
      delBtn.type = 'button';
      delBtn.textContent = '×';
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state.selectedId = obj.id;
        deleteSelected();
      });
      el.appendChild(delBtn);

      // Resize handle for rect, redact & image
      if (obj.type === 'rect' || obj.type === 'redact' || obj.type === 'image') {
        const resizer = document.createElement('div');
        resizer.className = 'ed-obj-resize';
        resizer.addEventListener('mousedown', (e) => {
          e.stopPropagation();
          e.preventDefault();
          snapshot();
          const startX = e.clientX;
          const startY = e.clientY;
          const origW = obj.w;
          const origH = obj.h;
          const onMove = (ev) => {
            obj.w = Math.max(12, origW + (ev.clientX - startX) / state.scale);
            obj.h = Math.max(12, origH + (ev.clientY - startY) / state.scale);
            el.style.width = `${obj.w * state.scale}px`;
            el.style.height = `${obj.h * state.scale}px`;
          };
          const onUp = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        });
        el.appendChild(resizer);
      }

      // Select & Drag to move
      el.addEventListener('mousedown', (e) => {
        if (e.target.classList.contains('ed-obj-resize') || e.target.classList.contains('ed-obj-del')) return;
        e.stopPropagation();
        selectObjectInPlace(obj.id);
        startObjectDrag(e, el, obj);
      });

      pv.objLayer.appendChild(el);
    }
  }

  // Toolbar bindings
  root.querySelector('#ed-exit-btn').addEventListener('click', () => {
    root.classList.remove('editor-full');
    onBack();
  });

  root.querySelectorAll('[data-ed-tool]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.tool = btn.dataset.edTool;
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
    state.scale = Math.min(2.5, +(state.scale + 0.2).toFixed(2));
    renderAllPages();
  });

  root.querySelector('#ed-zoom-out').addEventListener('click', () => {
    state.scale = Math.max(0.6, +(state.scale - 0.2).toFixed(2));
    renderAllPages();
  });

  // Export & Apply Edits using pdf-lib
  root.querySelector('#ed-apply-btn').addEventListener('click', async () => {
    const btn = root.querySelector('#ed-apply-btn');
    btn.disabled = true;
    btn.textContent = 'Saving PDF…';
    try {
      const redactedPages = new Set(
        state.objects.filter((o) => o.type === 'redact').map((o) => o.page)
      );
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

            // Burn redaction boxes directly into the rasterized page pixels
            const pageRedactions = state.objects.filter(
              (o) => o.page === p && o.type === 'redact'
            );
            for (const r of pageRedactions) {
              rctx.fillStyle = r.fill || '#000000';
              rctx.fillRect(
                r.x * redactScale,
                r.y * redactScale,
                r.w * redactScale,
                r.h * redactScale
              );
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
          } else {
            const [copied] = await outDoc.copyPages(srcDoc, [p - 1]);
            outDoc.addPage(copied);
          }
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

        // Apply AcroForm field edits
        if (formFields.length > 0) {
          try {
            const form = outDoc.getForm();
            for (const f of formFields) {
              const val = state.formValues[f.name];
              if (f.type === 'PDFCheckBox') {
                const cb = form.getCheckBox(f.name);
                if (val) cb.check(); else cb.uncheck();
              } else if (f.type === 'PDFTextField') {
                form.getTextField(f.name).setText(String(val || ''));
              }
            }
          } catch (err) {
            console.warn('Form field write warning:', err);
          }
        }
      }

      const missingChars = new Set();
      const pages = outDoc.getPages();
      for (const obj of state.objects) {
        if (obj.type === 'redact') continue; // Already burned into rasterized page image
        const page = pages[obj.page - 1];
        if (!page) continue;
        const { width: pW, height: pH } = page.getSize();
        const dim = state.pageDims[obj.page] || { widthPt: pW, heightPt: pH };
        const sx = pW / dim.widthPt;
        const sy = pH / dim.heightPt;

        if (obj.type === 'rect') {
          const rx = obj.x * sx;
          const rw = obj.w * sx;
          const rh = obj.h * sy;
          const ry = pH - (obj.y * sy) - rh;
          page.drawRectangle({
            x: rx,
            y: ry,
            width: rw,
            height: rh,
            color: hexToRgb(obj.fill),
            opacity: obj.opacity ?? 1,
          });
        } else if (obj.type === 'text') {
          const res = await drawTextObjectToPdfPage({ outDoc, page, obj, dim });
          if (res?.missingChars) {
            for (const ch of res.missingChars) missingChars.add(ch);
          }
        } else if (obj.type === 'stamp') {
          // Render stamp cleanly to PNG so unicode checkmarks/borders render 100% faithfully
          const stampPng = renderStampToPng(obj.text, obj.color, obj.fontSize, obj.bordered);
          const embedded = await outDoc.embedPng(stampPng.dataUrl);
          const sw = stampPng.w * sx;
          const sh = stampPng.h * sy;
          page.drawImage(embedded, {
            x: obj.x * sx,
            y: pH - (obj.y * sy) - sh,
            width: sw,
            height: sh,
          });
        } else if (obj.type === 'image') {
          const isJpg = obj.dataUrl.startsWith('data:image/jpeg') || obj.dataUrl.startsWith('data:image/jpg');
          const imgBytes = await fetch(obj.dataUrl).then((r) => r.arrayBuffer());
          const embedded = isJpg ? await outDoc.embedJpg(imgBytes) : await outDoc.embedPng(imgBytes);
          const iw = obj.w * sx;
          const ih = obj.h * sy;
          page.drawImage(embedded, {
            x: obj.x * sx,
            y: pH - (obj.y * sy) - ih,
            width: iw,
            height: ih,
          });
        }
      }

      if (missingChars.size > 0) {
        warnUnsupportedChars(Array.from(missingChars), showToast);
      }

      const savedBytes = await outDoc.save();
      const suffix = hasRedactions ? 'redacted' : mode === 'sign' ? 'signed' : 'edited';
      const outName = `${stripPdfExt(filename)}-${suffix}.pdf`;
      const blob = new Blob([savedBytes], { type: 'application/pdf' });
      downloadBlob(blob, outName);
      showToast(`Saved ${outName} (${formatBytes(blob.size)})`, 'success');

      // Offer quick continue-with modal
      openPostSaveModal({
        bytes: savedBytes,
        blob,
        filename: outName,
        redactedCount: redactedPages.size,
        onChainTool: (t, payload) => {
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

  // Keyboard shortcuts
  const onKeyDown = (e) => {
    if (!document.body.contains(root.querySelector('.editor-shell'))) {
      window.removeEventListener('keydown', onKeyDown);
      return;
    }
    const activeEl = document.activeElement;
    const isTyping = activeEl && (activeEl.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(activeEl.tagName));
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      if (!isTyping) { e.preventDefault(); root.querySelector('#ed-undo-btn').click(); }
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
      if (!isTyping) { e.preventDefault(); root.querySelector('#ed-redo-btn').click(); }
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && !isTyping && state.selectedId) {
      e.preventDefault();
      deleteSelected();
    }
  };
  window.addEventListener('keydown', onKeyDown);

  updateToolButtons();
  await Promise.all([renderSidebar(), renderAllPages()]);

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
          <canvas id="sig-pad" class="sig-canvas" width="510" height="170"></canvas>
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

  // Draw pad logic
  const canvas = modalRoot.querySelector('#sig-pad');
  const ctx = canvas.getContext('2d');
  let drawing = false;
  let hasDrawn = false;
  const getPos = (e) => {
    const r = canvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return { x: ((clientX - r.left) / r.width) * canvas.width, y: ((clientY - r.top) / r.height) * canvas.height };
  };
  const start = (e) => {
    drawing = true;
    hasDrawn = true;
    const p = getPos(e);
    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
  };
  const move = (e) => {
    if (!drawing) return;
    e.preventDefault();
    const p = getPos(e);
    ctx.strokeStyle = inkColor;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
  };
  const stop = () => { drawing = false; };
  canvas.addEventListener('mousedown', start);
  canvas.addEventListener('mousemove', move);
  window.addEventListener('mouseup', stop);
  canvas.addEventListener('touchstart', start);
  canvas.addEventListener('touchmove', move);
  canvas.addEventListener('touchend', stop);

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
