import { PDFDocument, degrees } from 'pdf-lib';
import {
  loadPdfJs,
  preparePdfBytes,
  renderPageToCanvas,
  renderThumbnailCanvas,
  createDropzone,
  renderWorkspaceShell,
  renderResultBanner,
  fileToUint8Array,
  formatBytes,
  showToast,
  stripPdfExt,
  hexToRgb,
  parsePageRanges,
  createProgressUI,
  escapeHtml,
  confirmLargeFileIfNeeded,
  yieldToUi,
} from '../utils/pdfEngine.js';
import {
  getFontSet,
  measureShapedText,
  wrapShapedText,
  drawShapedText,
  warnUnsupportedChars,
} from '../utils/pdfFonts.js';

// Helper for single-PDF tools
function singlePdfFlow(root, { tool, initialPdf, onBack }, onReady) {
  const body = renderWorkspaceShell(root, tool, onBack);
  const showDrop = (errorMessage = '') => {
    body.innerHTML = `
      ${errorMessage ? `<div class="workspace-card" id="sp-error-banner" style="margin-bottom:14px;border-color:var(--danger);background:var(--danger-soft);color:var(--danger);font-weight:600;">${escapeHtml(errorMessage)}</div>` : ''}
      <div class="workspace-card" id="sp-single-drop"></div>
    `;
    body.querySelector('#sp-single-drop').appendChild(
      createDropzone({
        title: `Drop a PDF for ${tool.name}`,
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => handleBytes(f.name, await fileToUint8Array(f)),
      })
    );
  };
  const handleBytes = async (filename, rawBytes) => {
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
      await onReady(body, filename, prepared.bytes, () => showDrop(), prepared);
    } catch (err) {
      const msg = err?.message || `Could not open "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
    }
  };
  if (initialPdf) handleBytes(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 1. COMPRESS PDF (Lossless Go pdfcpu + Visual Image Quality Compression)
// ============================================================================
export function mountCompressTool(root, ctx) {
  singlePdfFlow(root, ctx, (body, filename, bytes, reset) => {
    body.innerHTML = `
      <div class="workspace-card">
        <div style="margin-bottom:14px;">
          <strong>${escapeHtml(filename)}</strong>
          <span style="color:var(--text-muted);margin-left:8px;">Original size: ${formatBytes(bytes.length)}</span>
        </div>

        <div class="form-grid">
          <div class="form-field">
            <label>Compression Mode</label>
            <select class="form-select" id="cmp-mode">
              <option value="lossless" selected>Lossless Optimization (Keeps vector text sharp via pdfcpu)</option>
              <option value="balanced">Smaller file (lower quality) — Balanced (150 DPI, 72% JPEG)</option>
              <option value="strong">Smaller file (lower quality) — Strong (120 DPI, 55% JPEG)</option>
              <option value="extreme">Smaller file (lower quality) — Maximum (96 DPI, 42% JPEG)</option>
            </select>
          </div>
          <div class="form-field">
            <label>Custom DPI (for lower-quality modes)</label>
            <input class="form-input" id="cmp-dpi" type="number" min="72" max="300" value="150" />
          </div>
          <div class="form-field">
            <label>JPEG Quality (0.20 – 0.95)</label>
            <input class="form-input" id="cmp-qual" type="number" min="0.2" max="0.95" step="0.05" value="0.72" />
          </div>
        </div>

        <div id="cmp-lossy-warning" class="hidden" style="margin:10px 0 12px;padding:8px 12px;border-radius:var(--radius-sm);background:var(--danger-soft);color:var(--danger);font-size:12.5px;font-weight:600;">
          Lower-quality compression converts pages to JPEG images; text on those pages will become non-selectable.
        </div>

        <div class="action-bar">
          <button class="btn btn-secondary" id="cmp-reset">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="cmp-run">Compress PDF</button>
        </div>
        <div id="cmp-output"></div>
      </div>
    `;

    const modeSel = body.querySelector('#cmp-mode');
    const dpiIn = body.querySelector('#cmp-dpi');
    const qualIn = body.querySelector('#cmp-qual');
    const lossyWarn = body.querySelector('#cmp-lossy-warning');
    const outEl = body.querySelector('#cmp-output');

    modeSel.addEventListener('change', () => {
      const isLossy = modeSel.value !== 'lossless';
      lossyWarn.classList.toggle('hidden', !isLossy);
      if (modeSel.value === 'balanced') { dpiIn.value = 150; qualIn.value = 0.72; }
      else if (modeSel.value === 'strong') { dpiIn.value = 120; qualIn.value = 0.55; }
      else if (modeSel.value === 'extreme') { dpiIn.value = 96; qualIn.value = 0.42; }
    });

    body.querySelector('#cmp-reset').addEventListener('click', reset);

    body.querySelector('#cmp-run').addEventListener('click', async () => {
      outEl.innerHTML = '';
      const prog = createProgressUI(outEl, 'Compressing PDF…');
      try {
        let outBytes;
        if (modeSel.value === 'lossless') {
          prog.update(45, 'Optimizing PDF object streams with Go pdfcpu…');
          await yieldToUi();
          const fd = new FormData();
          fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
          const resp = await fetch('/api/optimize', { method: 'POST', body: fd, signal: prog.signal });
          if (!resp.ok) {
            const errJson = await resp.json().catch(() => ({}));
            throw new Error(errJson.error || `HTTP ${resp.status}`);
          }
          outBytes = new Uint8Array(await resp.arrayBuffer());
        } else {
          const dpi = Math.max(72, Math.min(300, parseInt(dpiIn.value, 10) || 150));
          const qual = Math.max(0.2, Math.min(0.95, parseFloat(qualIn.value) || 0.72));
          const pdfJsDoc = await loadPdfJs(bytes);
          const outDoc = await PDFDocument.create();
          const scale = dpi / 72;

          for (let p = 1; p <= pdfJsDoc.numPages; p++) {
            if (prog.isCancelled()) {
              prog.remove();
              showToast('Compression cancelled.', 'info');
              return;
            }
            prog.update((p / pdfJsDoc.numPages) * 88, `Compressing page ${p} of ${pdfJsDoc.numPages}…`);
            await yieldToUi();
            if (prog.isCancelled()) {
              prog.remove();
              showToast('Compression cancelled.', 'info');
              return;
            }
            const page = await pdfJsDoc.getPage(p);
            const baseVp = page.getViewport({ scale: 1 });
            const vp = page.getViewport({ scale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.floor(vp.width);
            canvas.height = Math.floor(vp.height);
            const cctx = canvas.getContext('2d');
            cctx.fillStyle = '#ffffff';
            cctx.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvasContext: cctx, viewport: vp }).promise;

            const dataUrl = canvas.toDataURL('image/jpeg', qual);
            const jpgBytes = await fetch(dataUrl).then((r) => r.arrayBuffer());
            const img = await outDoc.embedJpg(jpgBytes);
            const newPage = outDoc.addPage([baseVp.width, baseVp.height]);
            newPage.drawImage(img, { x: 0, y: 0, width: baseVp.width, height: baseVp.height });
          }
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Compression cancelled.', 'info');
            return;
          }
          prog.update(95, 'Saving compressed PDF…');
          await yieldToUi();
          outBytes = await outDoc.save({ useObjectStreams: true });
        }

        if (prog.isCancelled()) {
          prog.remove();
          showToast('Compression cancelled.', 'info');
          return;
        }

        // Never return a file larger than (or degraded for equal size to) the input
        let keptOriginal = false;
        if (outBytes.length >= bytes.length) {
          outBytes = new Uint8Array(bytes);
          keptOriginal = true;
        }

        prog.remove();
        const savedPct = Math.round(((bytes.length - outBytes.length) / Math.max(1, bytes.length)) * 100);
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        const stats = !keptOriginal && outBytes.length < bytes.length
          ? `Reduced from ${formatBytes(bytes.length)} → ${formatBytes(outBytes.length)} (${Math.max(1, savedPct)}% smaller!)`
          : modeSel.value === 'lossless'
          ? `No further savings possible without lowering quality (kept original ${formatBytes(bytes.length)})`
          : `No further savings possible at this quality setting (kept original ${formatBytes(bytes.length)})`;
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-compressed.pdf`,
          stats,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        prog.remove();
        if (err?.name === 'AbortError' || prog.isCancelled()) {
          showToast('Compression cancelled.', 'info');
        } else {
          showToast('Compression failed: ' + err.message, 'error');
        }
      }
    });
  });
}

// ============================================================================
// 2. ROTATE PDF
// ============================================================================
export function mountRotateTool(root, ctx) {
  singlePdfFlow(root, ctx, async (body, filename, bytes, reset) => {
    body.innerHTML = `<div class="workspace-card"><p>Loading pages…</p></div>`;
    const pdfJsDoc = await loadPdfJs(bytes);
    const total = pdfJsDoc.numPages;
    const angles = Array(total).fill(0);

    body.innerHTML = `
      <div class="workspace-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px;">
          <strong>${escapeHtml(filename)} (${total} pages)</strong>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button class="btn btn-secondary btn-sm" id="rot-all-cw">All +90° CW</button>
            <button class="btn btn-secondary btn-sm" id="rot-all-ccw">All 90° CCW</button>
            <button class="btn btn-secondary btn-sm" id="rot-odd">Odd +90°</button>
            <button class="btn btn-secondary btn-sm" id="rot-even">Even +90°</button>
            <button class="btn btn-ghost btn-sm" id="rot-reset-angles">Reset</button>
          </div>
        </div>
        <div id="rot-thumb-progress"></div>
        <div class="thumb-grid" id="rot-grid"></div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="rot-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="rot-save">Apply Rotation &amp; Save</button>
        </div>
        <div id="rot-output"></div>
      </div>
    `;

    const grid = body.querySelector('#rot-grid');
    const thumbProgSlot = body.querySelector('#rot-thumb-progress');
    const outEl = body.querySelector('#rot-output');
    const canvases = [];
    const badges = [];

    const sync = () => {
      angles.forEach((deg, idx) => {
        if (canvases[idx]) canvases[idx].style.transform = `rotate(${deg}deg)`;
        if (badges[idx]) badges[idx].textContent = `${deg}°`;
      });
    };

    const thumbProg = createProgressUI(thumbProgSlot, `Rendering thumbnails (0/${total})…`);

    body.querySelector('#rot-all-cw').addEventListener('click', () => { for (let i = 0; i < total; i++) angles[i] = (angles[i] + 90) % 360; sync(); });
    body.querySelector('#rot-all-ccw').addEventListener('click', () => { for (let i = 0; i < total; i++) angles[i] = (angles[i] + 270) % 360; sync(); });
    body.querySelector('#rot-odd').addEventListener('click', () => { for (let i = 0; i < total; i += 2) angles[i] = (angles[i] + 90) % 360; sync(); });
    body.querySelector('#rot-even').addEventListener('click', () => { for (let i = 1; i < total; i += 2) angles[i] = (angles[i] + 90) % 360; sync(); });
    body.querySelector('#rot-reset-angles').addEventListener('click', () => { angles.fill(0); sync(); });
    body.querySelector('#rot-new').addEventListener('click', () => { thumbProg.cancel(); reset(); });

    body.querySelector('#rot-save').addEventListener('click', async () => {
      thumbProg.cancel();
      try {
        const doc = await PDFDocument.load(bytes);
        doc.getPages().forEach((pg, i) => {
          if (angles[i]) {
            const cur = pg.getRotation().angle;
            pg.setRotation(degrees((cur + angles[i]) % 360));
          }
        });
        const outBytes = await doc.save();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-rotated.pdf`,
          stats: `Rotated pages saved (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        showToast('Rotate failed: ' + err.message, 'error');
      }
    });

    for (let p = 1; p <= total; p++) {
      if (thumbProg.isCancelled() || !grid.isConnected) break;
      thumbProg.update((p / total) * 100, `Rendering thumbnail ${p} of ${total}…`);
      const card = document.createElement('div');
      card.className = 'thumb-card';
      const wrap = document.createElement('div');
      wrap.className = 'thumb-canvas-wrap';
      const c = await renderThumbnailCanvas(pdfJsDoc, p, 140);
      if (thumbProg.isCancelled() || !grid.isConnected) break;
      c.style.transform = `rotate(${angles[p - 1]}deg)`;
      canvases[p - 1] = c;
      wrap.appendChild(c);

      const footer = document.createElement('div');
      footer.className = 'thumb-footer';
      footer.innerHTML = `<span>Page ${p}</span><span class="rot-deg">${angles[p - 1]}°</span>`;
      badges[p - 1] = footer.querySelector('.rot-deg');

      card.appendChild(wrap);
      card.appendChild(footer);
      card.addEventListener('click', () => {
        angles[p - 1] = (angles[p - 1] + 90) % 360;
        sync();
      });
      grid.appendChild(card);
      await yieldToUi();
    }
    thumbProg.remove();
  });
}

// ============================================================================
// 3. CROP PDF (Visual interactive drag box overlaid on live page preview!)
// ============================================================================
export function mountCropTool(root, ctx) {
  singlePdfFlow(root, ctx, async (body, filename, bytes, reset) => {
    const pdfJsDoc = await loadPdfJs(bytes);
    const total = pdfJsDoc.numPages;
    let previewPage = 1;
    // Normalized crop fractions [0..1]
    const crop = { left: 0.08, top: 0.08, right: 0.92, bottom: 0.92 };

    body.innerHTML = `
      <div class="workspace-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
          <strong>${escapeHtml(filename)} (${total} pages)</strong>
          <div style="display:flex;align-items:center;gap:8px;">
            <label style="font-size:12.5px;font-weight:600;">Preview Page:</label>
            <input class="form-input" id="cr-page-num" type="number" min="1" max="${total}" value="1" style="width:74px;" />
            <select class="form-select" id="cr-scope" style="width:auto;">
              <option value="all">Apply crop to ALL pages</option>
              <option value="current">Apply crop to current page only</option>
            </select>
          </div>
        </div>

        <div style="text-align:center;overflow:auto;padding:12px;background:var(--surface-subtle);border-radius:var(--radius-md);">
          <div class="crop-preview-wrap" id="cr-wrap">
            <canvas id="cr-canvas"></canvas>
            <div class="crop-box" id="cr-box">
              <div class="crop-handle nw" data-h="nw"></div>
              <div class="crop-handle ne" data-h="ne"></div>
              <div class="crop-handle sw" data-h="sw"></div>
              <div class="crop-handle se" data-h="se"></div>
            </div>
          </div>
        </div>

        <div class="form-grid">
          <div class="form-field"><label>Left Margin (%)</label><input class="form-input" id="cr-l" type="number" min="0" max="45" value="8" /></div>
          <div class="form-field"><label>Top Margin (%)</label><input class="form-input" id="cr-t" type="number" min="0" max="45" value="8" /></div>
          <div class="form-field"><label>Right Margin (%)</label><input class="form-input" id="cr-r" type="number" min="0" max="45" value="8" /></div>
          <div class="form-field"><label>Bottom Margin (%)</label><input class="form-input" id="cr-b" type="number" min="0" max="45" value="8" /></div>
        </div>

        <div class="action-bar">
          <button class="btn btn-secondary" id="cr-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="cr-run">Crop PDF</button>
        </div>
        <div id="cr-output"></div>
      </div>
    `;

    const canvas = body.querySelector('#cr-canvas');
    const box = body.querySelector('#cr-box');
    const outEl = body.querySelector('#cr-output');
    const inL = body.querySelector('#cr-l');
    const inT = body.querySelector('#cr-t');
    const inR = body.querySelector('#cr-r');
    const inB = body.querySelector('#cr-b');
    let vpW = 500;
    let vpH = 700;

    const syncBox = () => {
      box.style.left = `${crop.left * 100}%`;
      box.style.top = `${crop.top * 100}%`;
      box.style.width = `${(crop.right - crop.left) * 100}%`;
      box.style.height = `${(crop.bottom - crop.top) * 100}%`;
      inL.value = Math.round(crop.left * 100);
      inT.value = Math.round(crop.top * 100);
      inR.value = Math.round((1 - crop.right) * 100);
      inB.value = Math.round((1 - crop.bottom) * 100);
    };

    const drawPreview = async () => {
      const res = await renderPageToCanvas(pdfJsDoc, previewPage, canvas, 0.9);
      vpW = res.width;
      vpH = res.height;
      syncBox();
    };
    await drawPreview();

    body.querySelector('#cr-page-num').addEventListener('change', (e) => {
      previewPage = Math.max(1, Math.min(total, parseInt(e.target.value, 10) || 1));
      drawPreview();
    });

    [inL, inT, inR, inB].forEach((inp) => inp.addEventListener('input', () => {
      crop.left = Math.max(0, Math.min(0.45, (parseFloat(inL.value) || 0) / 100));
      crop.top = Math.max(0, Math.min(0.45, (parseFloat(inT.value) || 0) / 100));
      crop.right = Math.max(crop.left + 0.1, 1 - (parseFloat(inR.value) || 0) / 100);
      crop.bottom = Math.max(crop.top + 0.1, 1 - (parseFloat(inB.value) || 0) / 100);
      syncBox();
    }));

    // Interactive drag & resize of crop box
    box.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const handle = e.target.dataset.h || 'move';
      const sx = e.clientX;
      const sy = e.clientY;
      const orig = { ...crop };
      const onMove = (ev) => {
        const dx = (ev.clientX - sx) / vpW;
        const dy = (ev.clientY - sy) / vpH;
        if (handle === 'move') {
          const w = orig.right - orig.left;
          const h = orig.bottom - orig.top;
          crop.left = Math.max(0, Math.min(1 - w, orig.left + dx));
          crop.top = Math.max(0, Math.min(1 - h, orig.top + dy));
          crop.right = crop.left + w;
          crop.bottom = crop.top + h;
        } else {
          if (handle.includes('w')) crop.left = Math.max(0, Math.min(orig.right - 0.1, orig.left + dx));
          if (handle.includes('e')) crop.right = Math.min(1, Math.max(orig.left + 0.1, orig.right + dx));
          if (handle.includes('n')) crop.top = Math.max(0, Math.min(orig.bottom - 0.1, orig.top + dy));
          if (handle.includes('s')) crop.bottom = Math.min(1, Math.max(orig.top + 0.1, orig.bottom + dy));
        }
        syncBox();
      };
      const onUp = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });

    body.querySelector('#cr-new').addEventListener('click', reset);

    body.querySelector('#cr-run').addEventListener('click', async () => {
      try {
        const doc = await PDFDocument.load(bytes);
        const scope = body.querySelector('#cr-scope').value;
        doc.getPages().forEach((pg, idx) => {
          if (scope === 'current' && idx + 1 !== previewPage) return;
          const { x: bx, y: by, width: bw, height: bh } = pg.getCropBox();
          const nx = bx + bw * crop.left;
          const nw = bw * (crop.right - crop.left);
          const nh = bh * (crop.bottom - crop.top);
          const ny = by + bh * (1 - crop.bottom);
          pg.setCropBox(nx, ny, nw, nh);
          pg.setMediaBox(nx, ny, nw, nh);
        });
        const outBytes = await doc.save();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-cropped.pdf`,
          stats: `Cropped ${scope === 'all' ? 'all pages' : `page ${previewPage}`} (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        showToast('Crop failed: ' + err.message, 'error');
      }
    });
  });
}

// ============================================================================
// 4. RESIZE PAGES & ADD MARGINS
// ============================================================================
export function mountResizeTool(root, ctx) {
  singlePdfFlow(root, ctx, (body, filename, bytes, reset) => {
    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)}</strong>
        <div class="form-grid">
          <div class="form-field">
            <label>Target Paper Size</label>
            <select class="form-select" id="rs-size">
              <option value="keep">Keep Original Page Size (Add Margins Only)</option>
              <option value="a4" selected>A4 (210 × 297 mm)</option>
              <option value="letter">US Letter (8.5 × 11 in)</option>
              <option value="legal">US Legal (8.5 × 14 in)</option>
              <option value="a3">A3 (297 × 420 mm)</option>
              <option value="a5">A5 (148 × 210 mm)</option>
            </select>
          </div>
          <div class="form-field">
            <label>Extra Margin (mm on all sides)</label>
            <input class="form-input" id="rs-margin" type="number" min="0" max="80" value="10" />
          </div>
        </div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="rs-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="rs-run">Resize Pages</button>
        </div>
        <div id="rs-output"></div>
      </div>
    `;

    const outEl = body.querySelector('#rs-output');
    body.querySelector('#rs-new').addEventListener('click', reset);

    const SIZES = {
      a4: [595.28, 841.89],
      letter: [612, 792],
      legal: [612, 1008],
      a3: [841.89, 1190.55],
      a5: [419.53, 595.28],
    };

    body.querySelector('#rs-run').addEventListener('click', async () => {
      try {
        const srcDoc = await PDFDocument.load(bytes);
        const outDoc = await PDFDocument.create();
        const sizeKey = body.querySelector('#rs-size').value;
        const marginPt = (parseFloat(body.querySelector('#rs-margin').value) || 0) * (72 / 25.4);

        const embeddedPages = await outDoc.embedPdf(srcDoc, srcDoc.getPageIndices());
        for (const ep of embeddedPages) {
          const isLandscape = ep.width > ep.height;
          let targetW, targetH;
          if (sizeKey === 'keep') {
            targetW = ep.width + marginPt * 2;
            targetH = ep.height + marginPt * 2;
          } else {
            const [w, h] = SIZES[sizeKey];
            targetW = isLandscape ? h : w;
            targetH = isLandscape ? w : h;
          }
          const availW = Math.max(10, targetW - marginPt * 2);
          const availH = Math.max(10, targetH - marginPt * 2);
          const scale = Math.min(availW / ep.width, availH / ep.height);
          const drawW = ep.width * scale;
          const drawH = ep.height * scale;

          const page = outDoc.addPage([targetW, targetH]);
          page.drawPage(ep, {
            x: (targetW - drawW) / 2,
            y: (targetH - drawH) / 2,
            width: drawW,
            height: drawH,
          });
        }
        const outBytes = await outDoc.save();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-resized.pdf`,
          stats: `Resized ${outDoc.getPageCount()} pages (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        showToast('Resize failed: ' + err.message, 'error');
      }
    });
  });
}

// ============================================================================
// 5. HEADER & FOOTER / BATES NUMBERING  &  6. PAGE NUMBERS
// ============================================================================
export function mountHeaderFooterTool(root, ctx, isPageNumbersOnly = false) {
  singlePdfFlow(root, ctx, (body, filename, bytes, reset) => {
    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)}</strong>
        ${isPageNumbersOnly ? `
          <div class="form-grid">
            <div class="form-field">
              <label>Position</label>
              <select class="form-select" id="hf-pos">
                <option value="bc" selected>Bottom Center</option>
                <option value="br">Bottom Right</option>
                <option value="bl">Bottom Left</option>
                <option value="tc">Top Center</option>
                <option value="tr">Top Right</option>
                <option value="tl">Top Left</option>
              </select>
            </div>
            <div class="form-field">
              <label>Format</label>
              <select class="form-select" id="hf-fmt">
                <option value="Page {page} of {total}">Page 1 of 10</option>
                <option value="{page} / {total}">1 / 10</option>
                <option value="{page}">1</option>
                <option value="- {page} -">- 1 -</option>
              </select>
            </div>
            <div class="form-field">
              <label>Start Numbering At</label>
              <input class="form-input" id="hf-start" type="number" min="1" value="1" />
            </div>
            <div class="form-field">
              <label>Skip First N Pages (e.g. Cover)</label>
              <input class="form-input" id="hf-skip" type="number" min="0" value="0" />
            </div>
          </div>
        ` : `
          <p style="font-size:12.5px;color:var(--text-muted);margin:6px 0 0;">
            Dynamic placeholders: <code>{page}</code>, <code>{total}</code>, <code>{bates}</code>, <code>{filename}</code>, <code>{date}</code>
          </p>
          <div class="form-grid">
            <div class="form-field"><label>Top Left</label><input class="form-input" id="hf-tl" placeholder="e.g. {filename}" /></div>
            <div class="form-field"><label>Top Center</label><input class="form-input" id="hf-tc" placeholder="Header title" /></div>
            <div class="form-field"><label>Top Right</label><input class="form-input" id="hf-tr" placeholder="e.g. {date}" /></div>
            <div class="form-field"><label>Bottom Left</label><input class="form-input" id="hf-bl" placeholder="e.g. Confidential" /></div>
            <div class="form-field"><label>Bottom Center</label><input class="form-input" id="hf-bc" value="Page {page} of {total}" /></div>
            <div class="form-field"><label>Bottom Right</label><input class="form-input" id="hf-br" placeholder="e.g. BATES-{bates}" /></div>
          </div>
        `}

        <div class="form-grid">
          <div class="form-field"><label>Font Size (pt)</label><input class="form-input" id="hf-fsize" type="number" min="6" max="36" value="10" /></div>
          <div class="form-field"><label>Text Color</label><input class="form-input" id="hf-color" type="color" value="#334155" style="height:38px;" /></div>
          <div class="form-field"><label>Margin from Edge (pt)</label><input class="form-input" id="hf-margin" type="number" min="8" max="90" value="24" /></div>
          <div class="form-field"><label>Page Range (optional)</label><input class="form-input" id="hf-range" placeholder="all (or e.g. 2-end)" /></div>
        </div>

        <div class="action-bar">
          <button class="btn btn-secondary" id="hf-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="hf-run">${isPageNumbersOnly ? 'Add Page Numbers' : 'Apply Header & Footer'}</button>
        </div>
        <div id="hf-output"></div>
      </div>
    `;

    const outEl = body.querySelector('#hf-output');
    body.querySelector('#hf-new').addEventListener('click', reset);

    body.querySelector('#hf-run').addEventListener('click', async () => {
      try {
        const doc = await PDFDocument.load(bytes);
        const fontSet = await getFontSet(doc, { bold: false });
        const pages = doc.getPages();
        const total = pages.length;
        const fsize = parseFloat(body.querySelector('#hf-fsize').value) || 10;
        const color = hexToRgb(body.querySelector('#hf-color').value);
        const margin = parseFloat(body.querySelector('#hf-margin').value) || 24;
        const selectedPages = new Set(parsePageRanges(body.querySelector('#hf-range').value, total));
        const today = new Date().toISOString().slice(0, 10);

        const startNum = isPageNumbersOnly ? (parseInt(body.querySelector('#hf-start').value, 10) || 1) : 1;
        const skipCount = isPageNumbersOnly ? (parseInt(body.querySelector('#hf-skip').value, 10) || 0) : 0;

        const slots = isPageNumbersOnly
          ? { [body.querySelector('#hf-pos').value]: body.querySelector('#hf-fmt').value }
          : {
              tl: body.querySelector('#hf-tl').value,
              tc: body.querySelector('#hf-tc').value,
              tr: body.querySelector('#hf-tr').value,
              bl: body.querySelector('#hf-bl').value,
              bc: body.querySelector('#hf-bc').value,
              br: body.querySelector('#hf-br').value,
            };

        const resolveVars = (tpl, idx) => {
          const num = idx + 1 - skipCount + (startNum - 1);
          return String(tpl || '')
            .replace(/\{page\}/gi, String(num))
            .replace(/\{total\}/gi, String(total - skipCount + (startNum - 1)))
            .replace(/\{bates\}/gi, String(idx + 1).padStart(6, '0'))
            .replace(/\{filename\}/gi, stripPdfExt(filename))
            .replace(/\{date\}/gi, today);
        };

        const missingChars = new Set();
        pages.forEach((pg, idx) => {
          if (idx < skipCount || !selectedPages.has(idx + 1)) return;
          const { width, height } = pg.getSize();
          for (const [pos, tpl] of Object.entries(slots)) {
            if (!tpl || !tpl.trim()) continue;
            const text = resolveVars(tpl, idx);
            const y = pos.startsWith('t') ? height - margin - fsize : margin;
            const align = pos.endsWith('l') ? 'left' : pos.endsWith('r') ? 'right' : 'center';
            const x = pos.endsWith('l') ? margin : pos.endsWith('r') ? width - margin : width / 2;
            const res = drawShapedText(pg, fontSet, text, {
              x,
              y,
              size: fsize,
              color,
              align,
              actualText: true,
            });
            for (const ch of res.missingChars) missingChars.add(ch);
          }
        });

        if (missingChars.size > 0) {
          warnUnsupportedChars(Array.from(missingChars), showToast);
        }

        const outBytes = await doc.save();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-${isPageNumbersOnly ? 'numbered' : 'header-footer'}.pdf`,
          stats: `Stamped ${total} pages (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        showToast('Failed: ' + err.message, 'error');
      }
    });
  });
}

// ============================================================================
// 7. WATERMARK PDF (Text or Image)
// ============================================================================
export function mountWatermarkTool(root, ctx) {
  singlePdfFlow(root, ctx, (body, filename, bytes, reset) => {
    let logoBytes = null;
    let logoMime = '';

    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)}</strong>
        <div class="form-grid">
          <div class="form-field">
            <label>Watermark Type</label>
            <select class="form-select" id="wm-type">
              <option value="text" selected>Text Watermark</option>
              <option value="image">Image / Logo Watermark</option>
            </select>
          </div>
          <div class="form-field" id="wm-text-wrap">
            <label>Watermark Text</label>
            <input class="form-input" id="wm-text" type="text" value="CONFIDENTIAL" />
          </div>
          <div class="form-field hidden" id="wm-img-wrap">
            <label>Logo Image (PNG / JPG)</label>
            <input class="form-input" id="wm-img" type="file" accept="image/png,image/jpeg" />
          </div>
          <div class="form-field">
            <label>Position</label>
            <select class="form-select" id="wm-pos">
              <option value="center" selected>Center</option>
              <option value="tile">Tiled Grid Across Page</option>
              <option value="top-right">Top Right</option>
              <option value="bottom-right">Bottom Right</option>
            </select>
          </div>
          <div class="form-field">
            <label>Font Size / Scale (pt)</label>
            <input class="form-input" id="wm-size" type="number" min="12" max="160" value="54" />
          </div>
          <div class="form-field">
            <label>Rotation Angle (°)</label>
            <input class="form-input" id="wm-angle" type="number" min="-180" max="180" value="45" />
          </div>
          <div class="form-field">
            <label>Opacity (0.05 – 1.0)</label>
            <input class="form-input" id="wm-opacity" type="number" min="0.05" max="1" step="0.05" value="0.22" />
          </div>
          <div class="form-field">
            <label>Color (for text)</label>
            <input class="form-input" id="wm-color" type="color" value="#dc2626" style="height:38px;" />
          </div>
        </div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="wm-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="wm-run">Apply Watermark</button>
        </div>
        <div id="wm-output"></div>
      </div>
    `;

    const outEl = body.querySelector('#wm-output');
    const typeSel = body.querySelector('#wm-type');
    typeSel.addEventListener('change', () => {
      body.querySelector('#wm-text-wrap').classList.toggle('hidden', typeSel.value !== 'text');
      body.querySelector('#wm-img-wrap').classList.toggle('hidden', typeSel.value !== 'image');
    });
    body.querySelector('#wm-img').addEventListener('change', async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      logoBytes = await fileToUint8Array(f);
      logoMime = f.type;
    });
    body.querySelector('#wm-new').addEventListener('click', reset);

    body.querySelector('#wm-run').addEventListener('click', async () => {
      try {
        const doc = await PDFDocument.load(bytes);
        const size = parseFloat(body.querySelector('#wm-size').value) || 54;
        const angle = parseFloat(body.querySelector('#wm-angle').value) || 0;
        const opacity = Math.max(0.05, Math.min(1, parseFloat(body.querySelector('#wm-opacity').value) || 0.22));
        const pos = body.querySelector('#wm-pos').value;
        const color = hexToRgb(body.querySelector('#wm-color').value);

        let embeddedImg = null;
        let fontSet = null;
        if (typeSel.value === 'image') {
          if (!logoBytes) { showToast('Please pick a logo image first', 'error'); return; }
          embeddedImg = logoMime.includes('png') ? await doc.embedPng(logoBytes) : await doc.embedJpg(logoBytes);
        } else {
          fontSet = await getFontSet(doc, { bold: true });
        }

        const text = body.querySelector('#wm-text').value || 'WATERMARK';
        const lineHeight = 1.25;
        const fitWatermarkLayout = (rawText, requestedSize, angleDeg, availHalfW, availHalfH) => {
          const rad = (angleDeg * Math.PI) / 180;
          const absCos = Math.abs(Math.cos(rad));
          const absSin = Math.abs(Math.sin(rad));
          const measureBounds = (lines, sz) => {
            let maxW = 0;
            for (const ln of lines) {
              const w = measureShapedText(fontSet, ln, sz);
              if (w > maxW) maxW = w;
            }
            const halfW = maxW / 2 + sz * 0.15;
            const halfH = ((Math.max(1, lines.length) - 1) * sz * lineHeight) / 2 + sz * 0.9;
            return {
              rotHalfW: halfW * absCos + halfH * absSin,
              rotHalfH: halfW * absSin + halfH * absCos,
            };
          };

          const baseLines = String(rawText).split(/\r?\n/);
          const baseBounds = measureBounds(baseLines, requestedSize);
          if (baseBounds.rotHalfW <= availHalfW && baseBounds.rotHalfH <= availHalfH) {
            return { text: rawText, size: requestedSize };
          }

          const minReadableSize = Math.min(requestedSize, 16);
          const scaleFactor = Math.min(
            availHalfW / Math.max(1e-4, baseBounds.rotHalfW),
            availHalfH / Math.max(1e-4, baseBounds.rotHalfH)
          ) * 0.98;
          const scaledSize = requestedSize * scaleFactor;
          if (scaledSize >= minReadableSize) {
            return { text: rawText, size: scaledSize };
          }

          // Scaling single-line text down would drop below readable minimum: wrap onto lines instead.
          const candidateSizes = [];
          for (let sz = requestedSize; sz > minReadableSize + 0.5; sz *= 0.9) {
            candidateSizes.push(sz);
          }
          candidateSizes.push(minReadableSize);
          for (let sz = minReadableSize * 0.9; sz >= 6; sz *= 0.88) {
            candidateSizes.push(sz);
          }

          for (const trySize of candidateSizes) {
            for (let n = 2; n <= 16; n++) {
              const estHalfH = ((n - 1) * trySize * lineHeight) / 2 + trySize * 0.9;
              if (estHalfH * absSin >= availHalfW || estHalfH * absCos >= availHalfH) break;
              const boundX = absCos > 1e-4 ? (availHalfW - estHalfH * absSin) / absCos : Infinity;
              const boundY = absSin > 1e-4 ? (availHalfH - estHalfH * absCos) / absSin : Infinity;
              const maxLineW = 2 * (Math.min(boundX, boundY) - trySize * 0.15);
              if (!Number.isFinite(maxLineW) || maxLineW <= trySize * 1.5) continue;
              const { lines } = wrapShapedText(fontSet, rawText, trySize, maxLineW);
              const b = measureBounds(lines, trySize);
              if (b.rotHalfW <= availHalfW && b.rotHalfH <= availHalfH) {
                return { text: lines.join('\n'), size: trySize };
              }
            }
          }

          const fallbackW = Math.max(24, Math.min(availHalfW, availHalfH) * 1.5);
          const { lines } = wrapShapedText(fontSet, rawText, 6, fallbackW);
          return { text: lines.join('\n'), size: 6 };
        };

        const missingChars = new Set();
        for (const pg of doc.getPages()) {
          const sizeObj = pg.getSize();
          const crop = typeof pg.getCropBox === 'function' ? pg.getCropBox() : null;
          const boxX = crop && crop.width > 0 ? crop.x : 0;
          const boxY = crop && crop.height > 0 ? crop.y : 0;
          const boxW = crop && crop.width > 0 ? crop.width : sizeObj.width;
          const boxH = crop && crop.height > 0 ? crop.height : sizeObj.height;
          const pageRot = (((pg.getRotation?.().angle ?? 0) % 360) + 360) % 360;
          const effectiveAngle = angle + pageRot;
          const margin = Math.max(20, Math.min(boxW, boxH) * 0.04);

          const drawAt = (cx, cy, maxHalfW = null, maxHalfH = null) => {
            if (embeddedImg) {
              const targetW = size * 3;
              const targetH = (embeddedImg.height / embeddedImg.width) * targetW;
              pg.drawImage(embeddedImg, {
                x: cx - targetW / 2,
                y: cy - targetH / 2,
                width: targetW,
                height: targetH,
                opacity,
                rotate: degrees(effectiveAngle),
              });
            } else {
              const edgeHalfW = Math.max(16, Math.min(cx - (boxX + margin), boxX + boxW - margin - cx));
              const edgeHalfH = Math.max(16, Math.min(cy - (boxY + margin), boxY + boxH - margin - cy));
              const availHalfW = maxHalfW != null ? Math.min(edgeHalfW, maxHalfW) : edgeHalfW;
              const availHalfH = maxHalfH != null ? Math.min(edgeHalfH, maxHalfH) : edgeHalfH;
              const fitted = fitWatermarkLayout(text, size, effectiveAngle, availHalfW, availHalfH);
              const res = drawShapedText(pg, fontSet, fitted.text, {
                x: cx,
                y: cy,
                size: fitted.size,
                color,
                opacity,
                angle: effectiveAngle,
                align: 'center',
                verticalAlign: 'middle',
                lineHeight,
                actualText: true,
              });
              for (const ch of res.missingChars) missingChars.add(ch);
            }
          };

          if (pos === 'tile') {
            for (let gx = boxX + boxW * 0.2; gx < boxX + boxW - margin; gx += boxW * 0.45) {
              for (let gy = boxY + boxH * 0.18; gy < boxY + boxH - margin; gy += boxH * 0.32) {
                drawAt(gx, gy, boxW * 0.2, boxH * 0.14);
              }
            }
          } else if (pos === 'top-right') {
            drawAt(boxX + boxW * 0.76, boxY + boxH * 0.88);
          } else if (pos === 'bottom-right') {
            drawAt(boxX + boxW * 0.76, boxY + boxH * 0.12);
          } else {
            drawAt(boxX + boxW / 2, boxY + boxH / 2);
          }
        }

        if (missingChars.size > 0) {
          warnUnsupportedChars(Array.from(missingChars), showToast);
        }

        const outBytes = await doc.save();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-watermarked.pdf`,
          stats: `Watermarked ${doc.getPageCount()} pages (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        showToast('Watermark failed: ' + err.message, 'error');
      }
    });
  });
}

// ============================================================================
// 8. GRAYSCALE PDF
// ============================================================================
export function mountGrayscaleTool(root, ctx) {
  singlePdfFlow(root, ctx, (body, filename, bytes, reset) => {
    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)}</strong>
        <div class="form-grid">
          <div class="form-field">
            <label>Render Resolution (DPI)</label>
            <select class="form-select" id="gs-dpi">
              <option value="150" selected>150 DPI (Fast &amp; Compact)</option>
              <option value="200">200 DPI (Crisp Print Quality)</option>
              <option value="300">300 DPI (High Resolution)</option>
            </select>
          </div>
        </div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="gs-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="gs-run">Convert to Grayscale</button>
        </div>
        <div id="gs-output"></div>
      </div>
    `;
    const outEl = body.querySelector('#gs-output');
    body.querySelector('#gs-new').addEventListener('click', reset);

    body.querySelector('#gs-run').addEventListener('click', async () => {
      const prog = createProgressUI(outEl, 'Converting pages to grayscale…');
      try {
        const dpi = parseInt(body.querySelector('#gs-dpi').value, 10) || 150;
        const scale = dpi / 72;
        const pdfJsDoc = await loadPdfJs(bytes);
        const outDoc = await PDFDocument.create();

        for (let p = 1; p <= pdfJsDoc.numPages; p++) {
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Grayscale conversion cancelled.', 'info');
            return;
          }
          prog.update((p / pdfJsDoc.numPages) * 90, `Processing page ${p}/${pdfJsDoc.numPages}…`);
          await yieldToUi();
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Grayscale conversion cancelled.', 'info');
            return;
          }
          const page = await pdfJsDoc.getPage(p);
          const baseVp = page.getViewport({ scale: 1 });
          const vp = page.getViewport({ scale });
          const c = document.createElement('canvas');
          c.width = Math.floor(vp.width);
          c.height = Math.floor(vp.height);
          const cctx = c.getContext('2d');
          cctx.fillStyle = '#ffffff';
          cctx.fillRect(0, 0, c.width, c.height);
          await page.render({ canvasContext: cctx, viewport: vp }).promise;

          const imgData = cctx.getImageData(0, 0, c.width, c.height);
          const d = imgData.data;
          for (let i = 0; i < d.length; i += 4) {
            const lum = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
            d[i] = d[i + 1] = d[i + 2] = lum;
          }
          cctx.putImageData(imgData, 0, 0);

          const jpgBytes = await fetch(c.toDataURL('image/jpeg', 0.85)).then((r) => r.arrayBuffer());
          const embedded = await outDoc.embedJpg(jpgBytes);
          const pg = outDoc.addPage([baseVp.width, baseVp.height]);
          pg.drawImage(embedded, { x: 0, y: 0, width: baseVp.width, height: baseVp.height });
        }
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Grayscale conversion cancelled.', 'info');
          return;
        }
        const outBytes = await outDoc.save();
        prog.remove();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-grayscale.pdf`,
          stats: `Converted ${pdfJsDoc.numPages} pages to grayscale (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        prog.remove();
        if (err?.name === 'AbortError' || prog.isCancelled()) {
          showToast('Grayscale conversion cancelled.', 'info');
        } else {
          showToast('Grayscale failed: ' + err.message, 'error');
        }
      }
    });
  });
}

// ============================================================================
// 9. FLATTEN PDF (Forms + Optional Full Raster Bake)
// ============================================================================
export function mountFlattenTool(root, ctx) {
  singlePdfFlow(root, ctx, (body, filename, bytes, reset) => {
    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)}</strong>
        <div class="form-grid">
          <div class="form-field">
            <label>Flatten Method</label>
            <select class="form-select" id="fl-mode">
              <option value="forms" selected>Flatten Interactive Form Fields Only (Preserves Vector Text)</option>
              <option value="all">Full Flatten (Bake Everything into Non-Editable Pages at 200 DPI)</option>
            </select>
          </div>
        </div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="fl-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="fl-run">Flatten PDF</button>
        </div>
        <div id="fl-output"></div>
      </div>
    `;
    const outEl = body.querySelector('#fl-output');
    body.querySelector('#fl-new').addEventListener('click', reset);

    body.querySelector('#fl-run').addEventListener('click', async () => {
      const mode = body.querySelector('#fl-mode').value;
      const prog = createProgressUI(outEl, 'Flattening PDF…');
      try {
        let outBytes;
        if (mode === 'forms') {
          const doc = await PDFDocument.load(bytes);
          try { doc.getForm().flatten(); } catch { /* no form fields */ }
          outBytes = await doc.save();
        } else {
          const pdfJsDoc = await loadPdfJs(bytes);
          const outDoc = await PDFDocument.create();
          const scale = 200 / 72;
          for (let p = 1; p <= pdfJsDoc.numPages; p++) {
            if (prog.isCancelled()) {
              prog.remove();
              showToast('Flatten cancelled.', 'info');
              return;
            }
            prog.update((p / pdfJsDoc.numPages) * 90, `Flattening page ${p}/${pdfJsDoc.numPages}…`);
            await yieldToUi();
            if (prog.isCancelled()) {
              prog.remove();
              showToast('Flatten cancelled.', 'info');
              return;
            }
            const page = await pdfJsDoc.getPage(p);
            const baseVp = page.getViewport({ scale: 1 });
            const vp = page.getViewport({ scale });
            const c = document.createElement('canvas');
            c.width = Math.floor(vp.width);
            c.height = Math.floor(vp.height);
            const cctx = c.getContext('2d');
            cctx.fillStyle = '#ffffff';
            cctx.fillRect(0, 0, c.width, c.height);
            await page.render({ canvasContext: cctx, viewport: vp }).promise;
            const jpgBytes = await fetch(c.toDataURL('image/jpeg', 0.9)).then((r) => r.arrayBuffer());
            const img = await outDoc.embedJpg(jpgBytes);
            const pg = outDoc.addPage([baseVp.width, baseVp.height]);
            pg.drawImage(img, { x: 0, y: 0, width: baseVp.width, height: baseVp.height });
          }
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Flatten cancelled.', 'info');
            return;
          }
          outBytes = await outDoc.save();
        }
        prog.remove();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-flattened.pdf`,
          stats: `Flattened PDF ready (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        prog.remove();
        if (err?.name === 'AbortError' || prog.isCancelled()) {
          showToast('Flatten cancelled.', 'info');
        } else {
          showToast('Flatten failed: ' + err.message, 'error');
        }
      }
    });
  });
}

// ============================================================================
// 10. N-UP (MULTIPLE PAGES PER SHEET — Powered by Go pdfcpu!)
// ============================================================================
export function mountNUpTool(root, ctx) {
  singlePdfFlow(root, ctx, (body, filename, bytes, reset) => {
    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)}</strong>
        <div class="form-grid">
          <div class="form-field">
            <label>Pages Per Sheet</label>
            <select class="form-select" id="nup-n">
              <option value="2" selected>2 pages per sheet (2-up)</option>
              <option value="4">4 pages per sheet (2 × 2)</option>
              <option value="6">6 pages per sheet (3 × 2)</option>
              <option value="9">9 pages per sheet (3 × 3)</option>
              <option value="16">16 pages per sheet (4 × 4)</option>
            </select>
          </div>
          <div class="form-field">
            <label>Margin Between Pages (pt)</label>
            <input class="form-input" id="nup-margin" type="number" min="0" max="40" value="6" />
          </div>
          <div class="form-field" style="justify-content:flex-end;">
            <label class="checkbox-row">
              <input type="checkbox" id="nup-border" checked />
              <span>Draw subtle page borders</span>
            </label>
          </div>
        </div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="nup-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="nup-run">Create N-Up PDF</button>
        </div>
        <div id="nup-output"></div>
      </div>
    `;
    const outEl = body.querySelector('#nup-output');
    body.querySelector('#nup-new').addEventListener('click', reset);

    body.querySelector('#nup-run').addEventListener('click', async () => {
      const prog = createProgressUI(outEl, 'Building N-Up layout…');
      try {
        const fd = new FormData();
        fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
        fd.append('n', body.querySelector('#nup-n').value);
        fd.append('margin', body.querySelector('#nup-margin').value);
        fd.append('border', body.querySelector('#nup-border').checked ? 'true' : 'false');
        const resp = await fetch('/api/nup', { method: 'POST', body: fd, signal: prog.signal });
        if (!resp.ok) {
          const e = await resp.json().catch(() => ({}));
          throw new Error(e.error || `HTTP ${resp.status}`);
        }
        const outBytes = new Uint8Array(await resp.arrayBuffer());
        prog.remove();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-${body.querySelector('#nup-n').value}up.pdf`,
          stats: `Created ${body.querySelector('#nup-n').value}-up handout PDF (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        prog.remove();
        if (err?.name === 'AbortError' || prog.isCancelled()) {
          showToast('N-Up cancelled.', 'info');
        } else {
          showToast('N-Up failed: ' + err.message, 'error');
        }
      }
    });
  });
}

// ============================================================================
// 11. EDIT METADATA
// ============================================================================
export function mountMetadataTool(root, ctx) {
  singlePdfFlow(root, ctx, async (body, filename, bytes, reset) => {
    const doc = await PDFDocument.load(bytes);
    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)}</strong>
        <div class="form-grid">
          <div class="form-field"><label>Title</label><input class="form-input" id="md-title" value="${escapeHtml(doc.getTitle() || '')}" /></div>
          <div class="form-field"><label>Author</label><input class="form-input" id="md-author" value="${escapeHtml(doc.getAuthor() || '')}" /></div>
          <div class="form-field"><label>Subject</label><input class="form-input" id="md-subject" value="${escapeHtml(doc.getSubject() || '')}" /></div>
          <div class="form-field"><label>Keywords (comma-separated)</label><input class="form-input" id="md-keywords" value="${escapeHtml(doc.getKeywords() || '')}" /></div>
          <div class="form-field"><label>Creator</label><input class="form-input" id="md-creator" value="${escapeHtml(doc.getCreator() || '')}" /></div>
          <div class="form-field"><label>Producer</label><input class="form-input" id="md-producer" value="${escapeHtml(doc.getProducer() || '')}" /></div>
        </div>
        <div class="action-bar">
          <div style="display:flex;gap:8px;">
            <button class="btn btn-secondary" id="md-new">Choose Different PDF</button>
            <button class="btn btn-ghost" id="md-strip" style="color:var(--danger);">Strip All Metadata</button>
          </div>
          <button class="btn btn-primary btn-lg" id="md-save">Save Metadata</button>
        </div>
        <div id="md-output"></div>
      </div>
    `;
    const outEl = body.querySelector('#md-output');
    body.querySelector('#md-new').addEventListener('click', reset);

    body.querySelector('#md-strip').addEventListener('click', () => {
      ['#md-title', '#md-author', '#md-subject', '#md-keywords', '#md-creator', '#md-producer'].forEach((s) => {
        body.querySelector(s).value = '';
      });
      showToast('Cleared all metadata fields — click Save Metadata to apply', 'info');
    });

    body.querySelector('#md-save').addEventListener('click', async () => {
      try {
        const d = await PDFDocument.load(bytes);
        d.setTitle(body.querySelector('#md-title').value);
        d.setAuthor(body.querySelector('#md-author').value);
        d.setSubject(body.querySelector('#md-subject').value);
        const kws = body.querySelector('#md-keywords').value.split(',').map((s) => s.trim()).filter(Boolean);
        d.setKeywords(kws);
        d.setCreator(body.querySelector('#md-creator').value);
        d.setProducer(body.querySelector('#md-producer').value);
        d.setModificationDate(new Date());
        const outBytes = await d.save();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-metadata.pdf`,
          stats: `Updated PDF metadata (${formatBytes(blob.size)})`,
          onChainTool: ctx.onChainTool,
        });
      } catch (err) {
        showToast('Metadata save failed: ' + err.message, 'error');
      }
    });
  });
}
