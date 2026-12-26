import { PDFDocument, rgb } from 'pdf-lib';
import JSZip from 'jszip';
import {
  loadPdfJs,
  preparePdfBytes,
  createDropzone,
  renderWorkspaceShell,
  renderResultBanner,
  fileToUint8Array,
  formatBytes,
  showToast,
  stripPdfExt,
  downloadBlob,
  parsePageRanges,
  createProgressUI,
  escapeHtml,
  confirmLargeFileIfNeeded,
  yieldToUi,
  errorBannerHtml,
} from '../utils/pdfEngine.js';
import {
  getFontSet,
  wrapShapedText,
  drawShapedText,
  warnUnsupportedChars,
} from '../utils/pdfFonts.js';

// ============================================================================
// 1. IMAGES TO PDF (JPG / PNG / WebP -> PDF)
// ============================================================================
export function mountImagesToPdfTool(root, { tool, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);
  const images = []; // { id, name, dataUrl, file }
  let nextId = 1;

  body.innerHTML = `
    <div id="i2p-error"></div>
    <div class="workspace-card">
      <div id="i2p-drop"></div>
      <div class="thumb-grid" id="i2p-grid"></div>
      <div id="i2p-opts" class="hidden">
        <div class="form-grid">
          <div class="form-field">
            <label>Page Size</label>
            <select class="form-select" id="i2p-size">
              <option value="fit" selected>Fit Page to Each Image</option>
              <option value="a4">A4 (210 × 297 mm)</option>
              <option value="letter">US Letter (8.5 × 11 in)</option>
            </select>
          </div>
          <div class="form-field">
            <label>Orientation (for fixed paper size)</label>
            <select class="form-select" id="i2p-orient">
              <option value="auto" selected>Auto (Match Image Aspect)</option>
              <option value="portrait">Portrait</option>
              <option value="landscape">Landscape</option>
            </select>
          </div>
          <div class="form-field">
            <label>Margin (pt)</label>
            <input class="form-input" id="i2p-margin" type="number" min="0" max="100" value="18" />
          </div>
        </div>
        <div class="action-bar">
          <button class="btn btn-ghost" id="i2p-clear">Clear Images</button>
          <button class="btn btn-primary btn-lg" id="i2p-run">Create PDF</button>
        </div>
      </div>
      <div id="i2p-output"></div>
    </div>
  `;

  const errSlot = body.querySelector('#i2p-error');
  const grid = body.querySelector('#i2p-grid');
  const optsEl = body.querySelector('#i2p-opts');
  const outEl = body.querySelector('#i2p-output');

  const renderGrid = () => {
    optsEl.classList.toggle('hidden', images.length === 0);
    grid.innerHTML = '';
    images.forEach((item, idx) => {
      const card = document.createElement('div');
      card.className = 'thumb-card';
      card.draggable = true;
      card.innerHTML = `
        <div class="thumb-canvas-wrap"><img src="${item.dataUrl}" alt="${escapeHtml(item.name)}" /></div>
        <div class="thumb-footer">
          <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:95px;" title="${escapeHtml(item.name)}">${idx + 1}. ${escapeHtml(item.name)}</span>
          <button class="thumb-mini-btn danger" title="Remove">×</button>
        </div>
      `;
      card.querySelector('button').addEventListener('click', (e) => {
        e.stopPropagation();
        images.splice(idx, 1);
        renderGrid();
      });
      card.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', String(idx)));
      card.addEventListener('dragover', (e) => e.preventDefault());
      card.addEventListener('drop', (e) => {
        e.preventDefault();
        const from = parseInt(e.dataTransfer.getData('text/plain'), 10);
        if (!isNaN(from) && from !== idx) {
          const [moved] = images.splice(from, 1);
          images.splice(idx, 0, moved);
          renderGrid();
        }
      });
      grid.appendChild(card);
    });
  };

  const verifyImageDataUrl = (dataUrl) =>
    new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => (img.width > 0 && img.height > 0 ? resolve() : reject(new Error('Image has zero dimensions')));
      img.onerror = () => reject(new Error('File is not a supported image'));
      img.src = dataUrl;
    });

  body.querySelector('#i2p-drop').appendChild(
    createDropzone({
      accept: 'image/png,image/jpeg,image/webp,image/gif,image/bmp',
      multiple: true,
      title: 'Drop JPG, PNG, or WebP images here',
      subtitle: 'Add images — drag thumbnails to reorder pages',
      buttonText: 'Select Images',
      onFiles: async (files) => {
        const errors = [];
        for (const f of files) {
          if (!f.size) {
            errors.push(`"${f.name}" is empty (0 bytes) and cannot be added.`);
            continue;
          }
          try {
            const dataUrl = await new Promise((res, rej) => {
              const r = new FileReader();
              r.onload = () => res(r.result);
              r.onerror = () => rej(new Error('Could not read file'));
              r.readAsDataURL(f);
            });
            await verifyImageDataUrl(dataUrl);
            images.push({ id: nextId++, name: f.name, dataUrl, file: f });
          } catch {
            errors.push(`"${f.name}" is not a valid image file (JPG, PNG, WebP, GIF, or BMP).`);
          }
        }
        if (errors.length) {
          const msg = errors.join(' ');
          errSlot.innerHTML = errorBannerHtml(msg);
          showToast(msg, 'error');
        } else {
          errSlot.innerHTML = '';
        }
        renderGrid();
      },
    })
  );

  body.querySelector('#i2p-clear').addEventListener('click', () => {
    images.length = 0;
    outEl.innerHTML = '';
    renderGrid();
  });

  body.querySelector('#i2p-run').addEventListener('click', async () => {
    if (!images.length) return;
    const totalBytes = images.reduce((sum, img) => sum + (img.file?.size || 0), 0);
    const ok = await confirmLargeFileIfNeeded({
      bytesLength: totalBytes,
      pageCount: images.length,
      filename: `${images.length} images`,
    });
    if (!ok) return;

    const prog = createProgressUI(outEl, 'Building PDF from images…');
    try {
      const doc = await PDFDocument.create();
      const sizeKey = body.querySelector('#i2p-size').value;
      const orient = body.querySelector('#i2p-orient').value;
      const margin = parseFloat(body.querySelector('#i2p-margin').value) || 0;

      for (let i = 0; i < images.length; i++) {
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Image conversion cancelled.', 'info');
          return;
        }
        prog.update(((i + 1) / images.length) * 92, `Embedding image ${i + 1}/${images.length}…`);
        await yieldToUi();
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Image conversion cancelled.', 'info');
          return;
        }
        const item = images[i];
        // Normalize WebP/GIF/BMP via canvas to PNG/JPEG so pdf-lib embeds 100% of browser-supported images!
        let embedded;
        if (item.file.type === 'image/jpeg') {
          embedded = await doc.embedJpg(await item.file.arrayBuffer());
        } else if (item.file.type === 'image/png') {
          embedded = await doc.embedPng(await item.file.arrayBuffer());
        } else {
          const pngBuf = await convertImageToPngBuffer(item.dataUrl);
          embedded = await doc.embedPng(pngBuf);
        }

        const iw = embedded.width;
        const ih = embedded.height;
        let pw, ph;
        if (sizeKey === 'fit') {
          pw = iw + margin * 2;
          ph = ih + margin * 2;
        } else {
          const base = sizeKey === 'letter' ? [612, 792] : [595.28, 841.89];
          const useLand = orient === 'landscape' || (orient === 'auto' && iw > ih);
          pw = useLand ? base[1] : base[0];
          ph = useLand ? base[0] : base[1];
        }
        const availW = Math.max(10, pw - margin * 2);
        const availH = Math.max(10, ph - margin * 2);
        const scale = Math.min(availW / iw, availH / ih);
        const dw = iw * scale;
        const dh = ih * scale;
        const pg = doc.addPage([pw, ph]);
        pg.drawImage(embedded, {
          x: (pw - dw) / 2,
          y: (ph - dh) / 2,
          width: dw,
          height: dh,
        });
      }

      if (prog.isCancelled()) {
        prog.remove();
        showToast('Image conversion cancelled.', 'info');
        return;
      }
      const outBytes = await doc.save();
      prog.remove();
      const blob = new Blob([outBytes], { type: 'application/pdf' });
      renderResultBanner(outEl, {
        blob,
        bytes: outBytes,
        filename: 'images-combined.pdf',
        stats: `Created ${images.length}-page PDF (${formatBytes(blob.size)})`,
        onChainTool,
      });
    } catch (err) {
      prog.remove();
      showToast('Conversion failed: ' + err.message, 'error');
    }
  });
}

function convertImageToPngBuffer(dataUrl) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      c.getContext('2d').drawImage(img, 0, 0);
      c.toBlob((blob) => {
        if (!blob) return reject(new Error('Failed to rasterize image'));
        blob.arrayBuffer().then(resolve, reject);
      }, 'image/png');
    };
    img.onerror = () => reject(new Error('Invalid image file'));
    img.src = dataUrl;
  });
}

// ============================================================================
// 2. HTML / MARKDOWN / TEXT TO PDF
// ============================================================================
export function mountHtmlToPdfTool(root, { tool, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);
  body.innerHTML = `
    <div id="h2p-error"></div>
    <div class="workspace-card">
      <div class="form-grid" style="margin-top:0;">
        <div class="form-field">
          <label>Document Title</label>
          <input class="form-input" id="h2p-title" value="Untitled Document" />
        </div>
        <div class="form-field">
          <label>Upload .txt, .md, or .html File (Optional)</label>
          <input class="form-input" id="h2p-file" type="file" accept=".txt,.md,.markdown,.html,.htm" />
        </div>
        <div class="form-field">
          <label>Page Size</label>
          <select class="form-select" id="h2p-size">
            <option value="a4" selected>A4</option>
            <option value="letter">US Letter</option>
          </select>
        </div>
        <div class="form-field">
          <label>Font Size (pt)</label>
          <input class="form-input" id="h2p-fsize" type="number" min="8" max="24" value="11" />
        </div>
      </div>

      <div class="form-field">
        <label>Content (Markdown headings # / ##, plain text, or HTML)</label>
        <textarea class="form-textarea" id="h2p-content" style="min-height:240px;" placeholder="# Project Notes&#10;&#10;Write or paste text, Markdown, or HTML here…"># Sample Document

SSpdfcraft converts your Markdown, HTML, or plain text into a clean multi-page PDF completely offline.

## Key Highlights
- 100% offline local processing
- No file uploads or watermarks
- Supports Latin and Devanagari text</textarea>
      </div>

      <div class="action-bar">
        <span style="font-size:12.5px;color:var(--text-muted);">Supports automatic word wrapping, headings (# / ##), and multi-page pagination.</span>
        <button class="btn btn-primary btn-lg" id="h2p-run">Convert to PDF</button>
      </div>
      <div id="h2p-output"></div>
    </div>
  `;

  const errSlot = body.querySelector('#h2p-error');
  const titleIn = body.querySelector('#h2p-title');
  const contentIn = body.querySelector('#h2p-content');
  const outEl = body.querySelector('#h2p-output');

  body.querySelector('#h2p-file').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    if (!f.size) {
      const msg = `"${f.name}" is empty (0 bytes) and cannot be loaded.`;
      errSlot.innerHTML = errorBannerHtml(msg);
      showToast(msg, 'error');
      e.target.value = '';
      return;
    }
    const bytes = await fileToUint8Array(f);
    const hasBinaryPdf = bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
    if (hasBinaryPdf || bytes.includes(0)) {
      const msg = `"${f.name}" is a binary file. Upload a plain .txt, .md, or .html file instead.`;
      errSlot.innerHTML = errorBannerHtml(msg);
      showToast(msg, 'error');
      e.target.value = '';
      return;
    }
    errSlot.innerHTML = '';
    titleIn.value = f.name.replace(/\.[^.]+$/, '');
    contentIn.value = await f.text();
  });

  body.querySelector('#h2p-run').addEventListener('click', async () => {
    try {
      let raw = contentIn.value || '';
      if (/<[a-z][\s\S]*>/i.test(raw)) {
        // Convert HTML tags into structured readable lines
        const parser = new DOMParser();
        const htmlDoc = parser.parseFromString(raw, 'text/html');
        htmlDoc.querySelectorAll('h1').forEach((el) => { el.textContent = `# ${el.textContent}\n`; });
        htmlDoc.querySelectorAll('h2, h3').forEach((el) => { el.textContent = `## ${el.textContent}\n`; });
        htmlDoc.querySelectorAll('li').forEach((el) => { el.textContent = `• ${el.textContent}\n`; });
        htmlDoc.querySelectorAll('p, div, br').forEach((el) => { if (el.tagName === 'BR') el.replaceWith('\n'); else el.append('\n'); });
        raw = htmlDoc.body.textContent || raw;
      }

      const doc = await PDFDocument.create();
      const [fontSetReg, fontSetBold] = await Promise.all([
        getFontSet(doc, { bold: false }),
        getFontSet(doc, { bold: true }),
      ]);
      const [pw, ph] = body.querySelector('#h2p-size').value === 'letter' ? [612, 792] : [595.28, 841.89];
      const baseSize = parseFloat(body.querySelector('#h2p-fsize').value) || 11;
      const margin = 52;
      const maxW = pw - margin * 2;
      const textColor = rgb(0.08, 0.1, 0.1);

      let page = doc.addPage([pw, ph]);
      let y = ph - margin;

      const ensureSpace = (needed) => {
        if (y - needed < margin) {
          page = doc.addPage([pw, ph]);
          y = ph - margin;
        }
      };

      const missingChars = new Set();
      const rawLines = raw.replace(/\r\n/g, '\n').split('\n');
      for (const rawLine of rawLines) {
        // Normalize tabs to spaces and strip only ASCII control chars; never strip Unicode text
        const clean = rawLine
          .replace(/\t/g, '    ')
          .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
        if (!clean.trim()) {
          y -= baseSize * 0.9;
          ensureSpace(baseSize);
          continue;
        }

        let fontSet = fontSetReg;
        let size = baseSize;
        let text = clean;
        if (clean.startsWith('# ')) {
          fontSet = fontSetBold;
          size = baseSize + 8;
          text = clean.slice(2).trim();
          y -= 6;
        } else if (clean.startsWith('## ')) {
          fontSet = fontSetBold;
          size = baseSize + 4;
          text = clean.slice(3).trim();
          y -= 4;
        } else if (clean.startsWith('### ')) {
          fontSet = fontSetBold;
          size = baseSize + 2;
          text = clean.slice(4).trim();
        } else if (clean.startsWith('- ') || clean.startsWith('* ')) {
          text = '  • ' + clean.slice(2).trim();
        }

        const { lines: wrapped, missingChars: lineMissing } = wrapShapedText(fontSet, text, size, maxW);
        for (const ch of lineMissing) missingChars.add(ch);
        for (const wline of wrapped) {
          ensureSpace(size * 1.45);
          const res = drawShapedText(page, fontSet, wline, {
            x: margin,
            y: y - size,
            size,
            color: textColor,
            align: 'left',
            actualText: true,
          });
          for (const ch of res.missingChars) missingChars.add(ch);
          y -= size * 1.45;
        }
      }

      if (missingChars.size > 0) {
        warnUnsupportedChars(Array.from(missingChars), showToast);
      }

      doc.setTitle(titleIn.value || 'Document');
      const outBytes = await doc.save();
      const blob = new Blob([outBytes], { type: 'application/pdf' });
      const safeStem = (titleIn.value || 'document').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'document';
      renderResultBanner(outEl, {
        blob,
        bytes: outBytes,
        filename: `${safeStem}.pdf`,
        stats: `Generated ${doc.getPageCount()}-page PDF (${formatBytes(blob.size)})`,
        onChainTool,
      });
    } catch (err) {
      showToast('Convert to PDF failed: ' + err.message, 'error');
    }
  });
}

// ============================================================================
// 3. PDF TO IMAGES (JPG / PNG)
// ============================================================================
export function mountPdfToImagesTool(root, { tool, initialPdf, onBack }) {
  const body = renderWorkspaceShell(root, tool, onBack);

  const loadFile = async (filename, rawBytes) => {
    let bytes = rawBytes;
    let pdfJsDoc;
    try {
      const prepared = await preparePdfBytes(rawBytes, filename);
      bytes = prepared.bytes;
      const ok = await confirmLargeFileIfNeeded({
        bytesLength: bytes.length,
        pageCount: prepared.doc.getPageCount(),
        filename,
      });
      if (!ok) {
        showDrop();
        return;
      }
      pdfJsDoc = await loadPdfJs(bytes);
    } catch (err) {
      const msg = err?.message || `Could not open "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
      return;
    }
    const total = pdfJsDoc.numPages;

    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)} (${total} pages)</strong>
        <div class="form-grid">
          <div class="form-field">
            <label>Image Format</label>
            <select class="form-select" id="p2i-fmt">
              <option value="png" selected>PNG (Lossless Sharp Text)</option>
              <option value="jpeg">JPG (Smaller File Size)</option>
            </select>
          </div>
          <div class="form-field">
            <label>Resolution (DPI)</label>
            <select class="form-select" id="p2i-dpi">
              <option value="100">100 DPI (Web Preview)</option>
              <option value="150" selected>150 DPI (Standard)</option>
              <option value="200">200 DPI (High Quality)</option>
              <option value="300">300 DPI (Print Quality)</option>
            </select>
          </div>
          <div class="form-field">
            <label>Pages to Export</label>
            <input class="form-input" id="p2i-range" value="all" placeholder="all or 1-3, 5" />
          </div>
        </div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="p2i-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="p2i-run">Render &amp; Export Images</button>
        </div>
        <div id="p2i-output"></div>
        <div class="thumb-grid" id="p2i-gallery"></div>
      </div>
    `;

    const outEl = body.querySelector('#p2i-output');
    const gallery = body.querySelector('#p2i-gallery');
    body.querySelector('#p2i-new').addEventListener('click', () => showDrop());

    body.querySelector('#p2i-run').addEventListener('click', async () => {
      const fmt = body.querySelector('#p2i-fmt').value;
      const dpi = parseInt(body.querySelector('#p2i-dpi').value, 10) || 150;
      const pages = parsePageRanges(body.querySelector('#p2i-range').value, total);
      if (!pages.length) { showToast('No valid pages selected', 'error'); return; }

      gallery.innerHTML = '';
      outEl.innerHTML = '';
      const prog = createProgressUI(outEl, 'Rendering pages…');
      try {
        const zip = new JSZip();
        const stem = stripPdfExt(filename);
        const ext = fmt === 'png' ? 'png' : 'jpg';
        const mime = fmt === 'png' ? 'image/png' : 'image/jpeg';
        const scale = dpi / 72;

        for (let i = 0; i < pages.length; i++) {
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Image export cancelled.', 'info');
            return;
          }
          const p = pages[i];
          prog.update(((i + 1) / pages.length) * 90, `Rendering page ${p} (${i + 1}/${pages.length})…`);
          await yieldToUi();
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Image export cancelled.', 'info');
            return;
          }
          const page = await pdfJsDoc.getPage(p);
          const vp = page.getViewport({ scale });
          const c = document.createElement('canvas');
          c.width = Math.floor(vp.width);
          c.height = Math.floor(vp.height);
          const cctx = c.getContext('2d');
          cctx.fillStyle = '#ffffff';
          cctx.fillRect(0, 0, c.width, c.height);
          await page.render({ canvasContext: cctx, viewport: vp }).promise;
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Image export cancelled.', 'info');
            return;
          }

          const dataUrl = c.toDataURL(mime, 0.92);
          const blob = await fetch(dataUrl).then((r) => r.blob());
          const imgName = `${stem}-page-${String(p).padStart(3, '0')}.${ext}`;
          zip.file(imgName, blob);

          const card = document.createElement('div');
          card.className = 'thumb-card';
          card.innerHTML = `
            <div class="thumb-canvas-wrap"><img src="${dataUrl}" /></div>
            <div class="thumb-footer">
              <span>Page ${p}</span>
              <button class="btn btn-secondary btn-sm">Save</button>
            </div>
          `;
          card.querySelector('button').addEventListener('click', (e) => {
            e.stopPropagation();
            downloadBlob(blob, imgName);
          });
          gallery.appendChild(card);
        }

        if (prog.isCancelled()) {
          prog.remove();
          showToast('Image export cancelled.', 'info');
          return;
        }
        prog.update(96, 'Packaging ZIP…');
        await yieldToUi();
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Image export cancelled.', 'info');
          return;
        }
        prog.remove();
        renderResultBanner(outEl, {
          blob: zipBlob,
          filename: `${stem}-${ext}-images.zip`,
          stats: `Exported ${pages.length} ${ext.toUpperCase()} images at ${dpi} DPI (${formatBytes(zipBlob.size)} ZIP)`,
          isPdf: false,
        });
      } catch (err) {
        prog.remove();
        if (err?.name === 'AbortError' || prog.isCancelled()) {
          showToast('Image export cancelled.', 'info');
        } else {
          showToast('Render failed: ' + err.message, 'error');
        }
      }
    });
  };

  const showDrop = (errorMessage = '') => {
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="p2i-drop"></div>`;
    body.querySelector('#p2i-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Convert Pages to JPG or PNG',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 4. PDF TO TEXT
// ============================================================================
export function mountPdfToTextTool(root, { tool, initialPdf, onBack }) {
  const body = renderWorkspaceShell(root, tool, onBack);

  const loadFile = async (filename, rawBytes) => {
    body.innerHTML = `<div class="workspace-card" id="p2t-load-card"><p style="margin:0 0 8px;">Opening PDF…</p></div>`;
    let prog = null;
    try {
      const prepared = await preparePdfBytes(rawBytes, filename);
      const ok = await confirmLargeFileIfNeeded({
        bytesLength: prepared.bytes.length,
        pageCount: prepared.doc.getPageCount(),
        filename,
      });
      if (!ok) {
        showDrop();
        return;
      }
      const pdfJsDoc = await loadPdfJs(prepared.bytes);
      prog = createProgressUI(body.querySelector('#p2t-load-card'), 'Extracting text from pages…');
      const chunks = [];
      for (let p = 1; p <= pdfJsDoc.numPages; p++) {
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Text extraction cancelled.', 'info');
          showDrop();
          return;
        }
        prog.update((p / pdfJsDoc.numPages) * 100, `Extracting text from page ${p}/${pdfJsDoc.numPages}…`);
        const lines = await extractPageLines(pdfJsDoc, p);
        chunks.push(`--- Page ${p} ---\n${lines.join('\n')}`);
        if (p % 5 === 0) await yieldToUi();
      }
      prog.remove();
      const fullText = chunks.join('\n\n');

      body.innerHTML = `
        <div class="workspace-card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;">
            <strong>${escapeHtml(filename)} (${pdfJsDoc.numPages} pages, ${fullText.length.toLocaleString()} chars)</strong>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button class="btn btn-secondary btn-sm" id="p2t-copy">Copy All Text</button>
              <button class="btn btn-primary btn-sm" id="p2t-dl-txt">Download .TXT</button>
              <button class="btn btn-secondary btn-sm" id="p2t-dl-md">Download .MD</button>
              <button class="btn btn-ghost btn-sm" id="p2t-new">Open Another PDF</button>
            </div>
          </div>
          <textarea class="form-textarea" id="p2t-area" style="min-height:420px;">${escapeHtml(fullText)}</textarea>
        </div>
      `;

      const area = body.querySelector('#p2t-area');
      const stem = stripPdfExt(filename);
      body.querySelector('#p2t-copy').addEventListener('click', () => {
        navigator.clipboard?.writeText(area.value);
        showToast('Copied extracted text to clipboard', 'success');
      });
      body.querySelector('#p2t-dl-txt').addEventListener('click', () => {
        downloadBlob(new Blob([area.value], { type: 'text/plain;charset=utf-8' }), `${stem}.txt`);
      });
      body.querySelector('#p2t-dl-md').addEventListener('click', () => {
        downloadBlob(new Blob([area.value], { type: 'text/markdown;charset=utf-8' }), `${stem}.md`);
      });
      body.querySelector('#p2t-new').addEventListener('click', () => showDrop());
    } catch (err) {
      if (prog) prog.remove();
      const msg = err?.message || `Could not extract text from "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
    }
  };

  const showDrop = (errorMessage = '') => {
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="p2t-drop"></div>`;
    body.querySelector('#p2t-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Extract Searchable Text',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 5. EXTRACT EMBEDDED IMAGES (Powered by Go pdfcpu /api/extract-images)
// ============================================================================
export function mountExtractImagesTool(root, { tool, initialPdf, onBack }) {
  const body = renderWorkspaceShell(root, tool, onBack);

  const loadFile = async (filename, rawBytes) => {
    body.innerHTML = `<div class="workspace-card" id="ei-load-card"><p style="margin:0 0 8px;">Scanning PDF for embedded raster images via Go pdfcpu…</p></div>`;
    let prog = null;
    try {
      const prepared = await preparePdfBytes(rawBytes, filename);
      const bytes = prepared.bytes;
      const ok = await confirmLargeFileIfNeeded({
        bytesLength: bytes.length,
        pageCount: prepared.doc.getPageCount(),
        filename,
      });
      if (!ok) {
        showDrop();
        return;
      }
      prog = createProgressUI(body.querySelector('#ei-load-card'), 'Scanning embedded images…');
      prog.update(50, 'Scanning embedded images…');
      const fd = new FormData();
      fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
      const resp = await fetch('/api/extract-images', { method: 'POST', body: fd, signal: prog.signal });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data.error || `HTTP ${resp.status}`);
      prog.remove();

      body.innerHTML = `
        <div class="workspace-card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
            <div>
              <strong>${escapeHtml(filename)}</strong>
              <span style="color:var(--text-muted);margin-left:8px;">Found ${data.count} embedded image${data.count === 1 ? '' : 's'}</span>
            </div>
            <div style="display:flex;gap:8px;">
              <button class="btn btn-secondary btn-sm" id="ei-new">Choose Different PDF</button>
              ${data.count > 0 ? `<button class="btn btn-primary btn-sm" id="ei-zip">Download All as ZIP</button>` : ''}
            </div>
          </div>
          ${data.count === 0 ? `<p style="color:var(--text-muted);">No embedded raster images were detected in this PDF (it may contain only vector text/graphics — try <strong>PDF to Images</strong> to render pages as PNG/JPG instead).</p>` : ''}
          <div class="thumb-grid" id="ei-grid"></div>
        </div>
      `;

      body.querySelector('#ei-new').addEventListener('click', () => showDrop());
      body.querySelector('#ei-zip')?.addEventListener('click', async () => {
        const zfd = new FormData();
        zfd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
        const zresp = await fetch('/api/extract-images?format=zip', { method: 'POST', body: zfd });
        if (!zresp.ok) { showToast('ZIP download failed', 'error'); return; }
        downloadBlob(await zresp.blob(), `${stripPdfExt(filename)}-images.zip`);
      });

      const grid = body.querySelector('#ei-grid');
      for (const img of data.images || []) {
        const card = document.createElement('div');
        card.className = 'thumb-card';
        card.innerHTML = `
          <div class="thumb-canvas-wrap"><img src="${img.dataUrl}" alt="${escapeHtml(img.filename)}" /></div>
          <div class="thumb-footer">
            <span>p.${img.page} (${img.width}×${img.height})</span>
            <button class="btn btn-secondary btn-sm">Save</button>
          </div>
        `;
        card.querySelector('button').addEventListener('click', async () => {
          const b = await fetch(img.dataUrl).then((r) => r.blob());
          downloadBlob(b, img.filename);
        });
        grid.appendChild(card);
      }
    } catch (err) {
      if (prog) prog.remove();
      if (err?.name === 'AbortError' || prog?.isCancelled()) {
        showToast('Image scan cancelled.', 'info');
        showDrop();
      } else {
        const msg = err?.message || `Could not scan "${filename}".`;
        showToast(msg, 'error');
        showDrop(msg);
      }
    }
  };

  const showDrop = (errorMessage = '') => {
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="ei-drop"></div>`;
    body.querySelector('#ei-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Extract All Embedded Photos & Images',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 6. PDF TO WORD (.DOCX — Structured pdf.js Extraction + Go OOXML Builder)
// ============================================================================
export function mountPdfToWordTool(root, { tool, initialPdf, onBack }) {
  const body = renderWorkspaceShell(root, tool, onBack);

  const loadFile = async (filename, rawBytes) => {
    let bytes = rawBytes;
    try {
      const prepared = await preparePdfBytes(rawBytes, filename);
      bytes = prepared.bytes;
      const ok = await confirmLargeFileIfNeeded({
        bytesLength: bytes.length,
        pageCount: prepared.doc.getPageCount(),
        filename,
      });
      if (!ok) {
        showDrop();
        return;
      }
    } catch (err) {
      const msg = err?.message || `Could not open "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
      return;
    }
    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)}</strong>
        <p style="color:var(--text-secondary);margin:8px 0 16px;">
          Extracts structured text and page breaks from every page and builds a genuine Microsoft Word (<code>.docx</code>) document offline.
        </p>
        <div class="action-bar">
          <button class="btn btn-secondary" id="p2w-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="p2w-run">Convert to Word (.docx)</button>
        </div>
        <div id="p2w-output"></div>
      </div>
    `;
    const outEl = body.querySelector('#p2w-output');
    body.querySelector('#p2w-new').addEventListener('click', () => showDrop());

    body.querySelector('#p2w-run').addEventListener('click', async () => {
      const prog = createProgressUI(outEl, 'Extracting structured text…');
      try {
        const pdfJsDoc = await loadPdfJs(bytes);
        const pages = [];
        for (let p = 1; p <= pdfJsDoc.numPages; p++) {
          if (prog.isCancelled()) {
            prog.remove();
            showToast('PDF to Word cancelled.', 'info');
            return;
          }
          prog.update((p / pdfJsDoc.numPages) * 80, `Reading page ${p}/${pdfJsDoc.numPages}…`);
          const lines = await extractPageLines(pdfJsDoc, p);
          pages.push({ pageNumber: p, lines });
          if (p % 5 === 0) await yieldToUi();
        }
        if (prog.isCancelled()) {
          prog.remove();
          showToast('PDF to Word cancelled.', 'info');
          return;
        }
        prog.update(90, 'Generating .docx package…');
        const resp = await fetch('/api/export-docx', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: stripPdfExt(filename), filename, pages }),
          signal: prog.signal,
        });
        if (!resp.ok) {
          const e = await resp.json().catch(() => ({}));
          throw new Error(e.error || `HTTP ${resp.status}`);
        }
        const blob = await resp.blob();
        prog.remove();
        renderResultBanner(outEl, {
          blob,
          filename: `${stripPdfExt(filename)}.docx`,
          stats: `Converted ${pdfJsDoc.numPages} pages into editable Word document (${formatBytes(blob.size)})`,
          isPdf: false,
        });
      } catch (err) {
        prog.remove();
        if (err?.name === 'AbortError' || prog.isCancelled()) {
          showToast('PDF to Word cancelled.', 'info');
        } else {
          showToast('PDF to Word failed: ' + err.message, 'error');
        }
      }
    });
  };

  const showDrop = (errorMessage = '') => {
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="p2w-drop"></div>`;
    body.querySelector('#p2w-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Convert to Editable Word (.docx)',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

/**
 * Reconstructs clean reading-order lines from pdf.js text items by grouping Y coordinates.
 */
export async function extractPageLines(pdfJsDoc, pageNum) {
  const page = await pdfJsDoc.getPage(pageNum);
  const content = await page.getTextContent();
  const rows = [];
  for (const item of content.items) {
    if (!item.str) continue;
    const x = item.transform?.[4] ?? 0;
    const y = Math.round((item.transform?.[5] ?? 0) / 3) * 3;
    let row = rows.find((r) => Math.abs(r.y - y) <= 4);
    if (!row) {
      row = { y, items: [] };
      rows.push(row);
    }
    row.items.push({ x, str: item.str });
  }
  rows.sort((a, b) => b.y - a.y);
  return rows.map((r) => {
    r.items.sort((a, b) => a.x - b.x);
    return r.items.map((it) => it.str).join(' ').replace(/\s{2,}/g, ' ').trim();
  }).filter(Boolean);
}
