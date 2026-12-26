import {
  loadPdfJs,
  preparePdfBytes,
  validatePdfBytesBasic,
  errorBannerHtml,
  createDropzone,
  renderWorkspaceShell,
  renderResultBanner,
  fileToUint8Array,
  formatBytes,
  showToast,
  stripPdfExt,
  createProgressUI,
  escapeHtml,
  PDFDocument,
} from '../utils/pdfEngine.js';
import { extractPageLines } from './convertTools.js';

// ============================================================================
// 1. PROTECT / ENCRYPT PDF (AES-256 via Go pdfcpu)
// ============================================================================
export function mountProtectTool(root, { tool, initialPdf, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);

  const loadFile = async (filename, rawBytes) => {
    let bytes = rawBytes;
    try {
      const prepared = await preparePdfBytes(rawBytes, filename);
      bytes = prepared.bytes;
    } catch (err) {
      const msg = err?.message || `Could not open "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
      return;
    }
    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)} (${formatBytes(bytes.length)})</strong>
        <div class="form-grid">
          <div class="form-field">
            <label>Open Password (User Password — required to view)</label>
            <input class="form-input" id="pr-upw" type="password" placeholder="Enter open password" />
          </div>
          <div class="form-field">
            <label>Permissions Password (Owner Password — optional)</label>
            <input class="form-input" id="pr-opw" type="password" placeholder="Optional owner password" />
          </div>
        </div>
        <div style="display:flex;gap:18px;flex-wrap:wrap;margin:10px 0;">
          <label class="checkbox-row"><input type="checkbox" id="pr-print" checked /><span>Allow Printing</span></label>
          <label class="checkbox-row"><input type="checkbox" id="pr-copy" checked /><span>Allow Copying Text</span></label>
          <label class="checkbox-row"><input type="checkbox" id="pr-mod" /><span>Allow Modifying / Editing</span></label>
        </div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="pr-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="pr-run">Encrypt PDF (AES-256)</button>
        </div>
        <div id="pr-output"></div>
      </div>
    `;
    const outEl = body.querySelector('#pr-output');
    body.querySelector('#pr-new').addEventListener('click', () => showDrop());

    body.querySelector('#pr-run').addEventListener('click', async () => {
      const upw = body.querySelector('#pr-upw').value;
      const opw = body.querySelector('#pr-opw').value;
      if (!upw && !opw) {
        showToast('Enter at least an Open Password or Permissions Password', 'error');
        return;
      }
      const prog = createProgressUI(outEl, 'Encrypting PDF with AES-256…');
      try {
        const fd = new FormData();
        fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
        fd.append('userPassword', upw);
        fd.append('ownerPassword', opw);
        fd.append('allowPrint', body.querySelector('#pr-print').checked ? 'true' : 'false');
        fd.append('allowCopy', body.querySelector('#pr-copy').checked ? 'true' : 'false');
        fd.append('allowModify', body.querySelector('#pr-mod').checked ? 'true' : 'false');

        const resp = await fetch('/api/encrypt', { method: 'POST', body: fd, signal: prog.signal });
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
          filename: `${stripPdfExt(filename)}-protected.pdf`,
          stats: `Encrypted with AES-256 (${formatBytes(blob.size)})`,
          isPdf: false,
        });
      } catch (err) {
        prog.remove();
        if (err?.name === 'AbortError' || prog.isCancelled()) {
          showToast('Encryption cancelled.', 'info');
        } else {
          showToast('Encryption failed: ' + err.message, 'error');
        }
      }
    });
  };

  const showDrop = (errorMessage = '') => {
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="pr-drop"></div>`;
    body.querySelector('#pr-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Password Protect (AES-256)',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 2. UNLOCK / DECRYPT PDF (Go pdfcpu)
// ============================================================================
export function mountUnlockTool(root, { tool, initialPdf, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);

  const loadFile = async (filename, bytes) => {
    try {
      validatePdfBytesBasic(bytes, filename);
      try {
        await PDFDocument.load(bytes);
      } catch (err) {
        const isEncrypted =
          err?.name === 'EncryptedPDFError' ||
          /encrypt/i.test(err?.message || '');
        if (!isEncrypted) {
          throw new Error(`"${filename}" appears to be corrupted or truncated and could not be read as a valid PDF.`);
        }
      }
    } catch (err) {
      const msg = err?.message || `Could not open "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
      return;
    }

    body.innerHTML = `
      <div class="workspace-card">
        <strong>${escapeHtml(filename)} (${formatBytes(bytes.length)})</strong>
        <form id="ul-form">
          <div class="form-grid">
            <div class="form-field">
              <label for="ul-pw">PDF Password (leave empty if only restricted without an open password)</label>
              <input class="form-input" id="ul-pw" type="password" placeholder="Enter PDF password" autocomplete="off" />
            </div>
          </div>
          <p id="ul-error" role="alert" class="hidden" style="margin:8px 0 0;padding:8px 10px;border-radius:var(--radius-sm);background:var(--danger-soft);color:var(--danger);font-size:12.5px;font-weight:600;"></p>
          <div class="action-bar">
            <button type="button" class="btn btn-secondary" id="ul-new">Choose Different PDF</button>
            <button type="submit" class="btn btn-primary btn-lg" id="ul-run">Unlock PDF</button>
          </div>
        </form>
        <div id="ul-output"></div>
      </div>
    `;
    const outEl = body.querySelector('#ul-output');
    const errEl = body.querySelector('#ul-error');
    const pwInput = body.querySelector('#ul-pw');
    body.querySelector('#ul-new').addEventListener('click', () => showDrop());

    body.querySelector('#ul-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      errEl.classList.add('hidden');
      errEl.textContent = '';
      const prog = createProgressUI(outEl, 'Decrypting PDF…');
      try {
        const fd = new FormData();
        fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
        fd.append('password', pwInput.value);
        const resp = await fetch('/api/decrypt', { method: 'POST', body: fd, signal: prog.signal });
        if (!resp.ok) {
          const eData = await resp.json().catch(() => ({}));
          throw new Error(eData.error || `Incorrect password or could not unlock PDF (HTTP ${resp.status}).`);
        }
        const outBytes = new Uint8Array(await resp.arrayBuffer());
        prog.remove();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: `${stripPdfExt(filename)}-unlocked.pdf`,
          stats: `Password & restrictions removed (${formatBytes(blob.size)})`,
          onChainTool,
        });
      } catch (err) {
        prog.remove();
        if (err?.name === 'AbortError' || prog.isCancelled()) {
          showToast('Unlock cancelled.', 'info');
        } else {
          const msg = err?.message || 'Incorrect password. Please try again.';
          errEl.textContent = msg;
          errEl.classList.remove('hidden');
          showToast(msg, 'error');
          pwInput.focus();
          pwInput.select();
        }
      }
    });
  };

  const showDrop = (errorMessage = '') => {
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="ul-drop"></div>`;
    body.querySelector('#ul-drop').appendChild(
      createDropzone({
        title: 'Drop a Password-Protected PDF to Unlock',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 3. COMPARE PDFs (Visual Side-by-Side + Pixel Diff Overlay + Text Diff)
// ============================================================================
export function mountCompareTool(root, { tool, initialPdf, onBack }) {
  const body = renderWorkspaceShell(root, tool, onBack);
  let docA = initialPdf ? { name: initialPdf.filename, bytes: initialPdf.bytes } : null;
  let docB = null;

  body.innerHTML = `
    <div id="cmp-error"></div>
    <div class="workspace-card">
      <div class="form-grid" style="margin-top:0;">
        <div>
          <label style="font-weight:700;display:block;margin-bottom:8px;">Original PDF (Version A)</label>
          <div id="cmp-drop-a"></div>
          <div id="cmp-label-a" style="margin-top:6px;font-size:13px;color:var(--primary);font-weight:600;"></div>
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:8px;">Revised PDF (Version B)</label>
          <div id="cmp-drop-b"></div>
          <div id="cmp-label-b" style="margin-top:6px;font-size:13px;color:var(--primary);font-weight:600;"></div>
        </div>
      </div>

      <div class="action-bar">
        <span style="font-size:13px;color:var(--text-muted);">Highlights both visual pixel changes (red/teal overlay) and line-by-line text differences.</span>
        <button class="btn btn-primary btn-lg" id="cmp-start">Compare PDFs</button>
      </div>
      <div id="cmp-stage" style="margin-top:20px;"></div>
    </div>
  `;

  const errSlot = body.querySelector('#cmp-error');
  const lblA = body.querySelector('#cmp-label-a');
  const lblB = body.querySelector('#cmp-label-b');
  const stage = body.querySelector('#cmp-stage');

  if (docA) lblA.textContent = `Loaded: ${docA.name}`;

  body.querySelector('#cmp-drop-a').appendChild(
    createDropzone({
      compact: true,
      title: 'Original PDF',
      subtitle: 'Version A',
      buttonText: 'Pick PDF A',
      onFiles: async ([f]) => {
        try {
          const raw = await fileToUint8Array(f);
          const prep = await preparePdfBytes(raw, f.name);
          errSlot.innerHTML = '';
          docA = { name: f.name, bytes: prep.bytes };
          lblA.textContent = `Loaded: ${docA.name} (${prep.doc.getPageCount()} pages · ${formatBytes(docA.bytes.length)})`;
        } catch (err) {
          const msg = err?.message || `Could not open "${f.name}".`;
          errSlot.innerHTML = errorBannerHtml(msg);
          showToast(msg, 'error');
        }
      },
    })
  );
  body.querySelector('#cmp-drop-b').appendChild(
    createDropzone({
      compact: true,
      title: 'Revised PDF',
      subtitle: 'Version B',
      buttonText: 'Pick PDF B',
      onFiles: async ([f]) => {
        try {
          const raw = await fileToUint8Array(f);
          const prep = await preparePdfBytes(raw, f.name);
          errSlot.innerHTML = '';
          docB = { name: f.name, bytes: prep.bytes };
          lblB.textContent = `Loaded: ${docB.name} (${prep.doc.getPageCount()} pages · ${formatBytes(docB.bytes.length)})`;
        } catch (err) {
          const msg = err?.message || `Could not open "${f.name}".`;
          errSlot.innerHTML = errorBannerHtml(msg);
          showToast(msg, 'error');
        }
      },
    })
  );

  body.querySelector('#cmp-start').addEventListener('click', async () => {
    if (!docA || !docB) {
      const msg = 'Please select both Original PDF and Revised PDF';
      errSlot.innerHTML = errorBannerHtml(msg);
      showToast(msg, 'error');
      return;
    }
    errSlot.innerHTML = '';
    stage.innerHTML = `<p>Loading and comparing documents…</p>`;
    try {
      const prepA = await preparePdfBytes(docA.bytes, docA.name);
      docA.bytes = prepA.bytes;
      const prepB = await preparePdfBytes(docB.bytes, docB.name);
      docB.bytes = prepB.bytes;
      const pdfA = await loadPdfJs(docA.bytes);
      const pdfB = await loadPdfJs(docB.bytes);
      const maxPages = Math.max(pdfA.numPages, pdfB.numPages);
      let currentPage = 1;

      stage.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
          <div style="display:flex;align-items:center;gap:8px;">
            <button class="btn btn-secondary btn-sm" id="cmp-prev">&larr; Prev</button>
            <strong id="cmp-pinfo">Page 1 of ${maxPages}</strong>
            <button class="btn btn-secondary btn-sm" id="cmp-next">Next &rarr;</button>
          </div>
          <span id="cmp-diff-badge" class="badge badge-ok">Checking…</span>
        </div>

        <div class="compare-grid">
          <div class="compare-canvas-box">
            <div style="font-weight:700;margin-bottom:8px;">Visual Diff Overlay (Red = Changed Pixels)</div>
            <canvas id="cmp-diff-canvas"></canvas>
          </div>
          <div class="compare-canvas-box" style="text-align:left;">
            <div style="font-weight:700;margin-bottom:8px;">Text Diff (Page <span id="cmp-txt-p">1</span>)</div>
            <div id="cmp-text-diff" style="font-family:var(--font-mono);font-size:12.5px;white-space:pre-wrap;max-height:540px;overflow:auto;"></div>
          </div>
        </div>
      `;

      const diffCanvas = stage.querySelector('#cmp-diff-canvas');
      const textDiffEl = stage.querySelector('#cmp-text-diff');
      const pinfo = stage.querySelector('#cmp-pinfo');
      const txtP = stage.querySelector('#cmp-txt-p');
      const badge = stage.querySelector('#cmp-diff-badge');

      const renderComparePage = async (p) => {
        pinfo.textContent = `Page ${p} of ${maxPages} (A: ${pdfA.numPages}p, B: ${pdfB.numPages}p)`;
        txtP.textContent = String(p);

        const renderToOff = async (doc, pgNum) => {
          if (pgNum > doc.numPages) return null;
          const pg = await doc.getPage(pgNum);
          const vp = pg.getViewport({ scale: 1.1 });
          const c = document.createElement('canvas');
          c.width = Math.floor(vp.width);
          c.height = Math.floor(vp.height);
          const ctx = c.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, c.width, c.height);
          await pg.render({ canvasContext: ctx, viewport: vp }).promise;
          return c;
        };

        const [cA, cB] = await Promise.all([renderToOff(pdfA, p), renderToOff(pdfB, p)]);
        const w = Math.max(cA?.width || 1, cB?.width || 1);
        const h = Math.max(cA?.height || 1, cB?.height || 1);
        diffCanvas.width = w;
        diffCanvas.height = h;
        const dctx = diffCanvas.getContext('2d');
        const out = dctx.createImageData(w, h);

        const getData = (c) => {
          const tmp = document.createElement('canvas');
          tmp.width = w; tmp.height = h;
          const tctx = tmp.getContext('2d');
          tctx.fillStyle = '#ffffff';
          tctx.fillRect(0, 0, w, h);
          if (c) tctx.drawImage(c, 0, 0);
          return tctx.getImageData(0, 0, w, h).data;
        };
        const dA = getData(cA);
        const dB = getData(cB);
        let changedPixels = 0;

        for (let i = 0; i < out.data.length; i += 4) {
          const diff = Math.abs(dA[i] - dB[i]) + Math.abs(dA[i + 1] - dB[i + 1]) + Math.abs(dA[i + 2] - dB[i + 2]);
          if (diff > 36) {
            changedPixels++;
            out.data[i] = 220;
            out.data[i + 1] = 38;
            out.data[i + 2] = 38;
            out.data[i + 3] = 255;
          } else {
            // Softened grayscale base so red diffs jump out clearly
            const gray = Math.round(0.3 * dB[i] + 0.59 * dB[i + 1] + 0.11 * dB[i + 2]);
            const faded = Math.min(255, Math.round(gray * 0.65 + 90));
            out.data[i] = out.data[i + 1] = out.data[i + 2] = faded;
            out.data[i + 3] = 255;
          }
        }
        dctx.putImageData(out, 0, 0);

        const pct = ((changedPixels / (w * h)) * 100).toFixed(2);
        if (changedPixels === 0) {
          badge.className = 'badge badge-ok';
          badge.textContent = 'Identical Visuals (0% diff)';
        } else {
          badge.className = 'badge badge-warn';
          badge.textContent = `${pct}% visual pixels changed`;
        }

        // Line text diff
        const linesA = p <= pdfA.numPages ? await extractPageLines(pdfA, p) : [];
        const linesB = p <= pdfB.numPages ? await extractPageLines(pdfB, p) : [];
        const setA = new Set(linesA);
        const setB = new Set(linesB);
        const htmlLines = [];
        const maxL = Math.max(linesA.length, linesB.length);
        for (let i = 0; i < maxL; i++) {
          const la = linesA[i];
          const lb = linesB[i];
          if (la === lb && la !== undefined) {
            htmlLines.push(`<div style="color:var(--text-muted);">${escapeHtml(la)}</div>`);
          } else {
            if (la !== undefined && !setB.has(la)) {
              htmlLines.push(`<div><span class="diff-removed">- ${escapeHtml(la)}</span></div>`);
            }
            if (lb !== undefined && !setA.has(lb)) {
              htmlLines.push(`<div><span class="diff-added">+ ${escapeHtml(lb)}</span></div>`);
            }
          }
        }
        textDiffEl.innerHTML = htmlLines.join('') || '<span style="color:var(--text-muted);">No extractable text on this page.</span>';
      };

      stage.querySelector('#cmp-prev').addEventListener('click', () => {
        if (currentPage > 1) { currentPage--; renderComparePage(currentPage); }
      });
      stage.querySelector('#cmp-next').addEventListener('click', () => {
        if (currentPage < maxPages) { currentPage++; renderComparePage(currentPage); }
      });

      await renderComparePage(1);
    } catch (err) {
      stage.innerHTML = '';
      const msg = err?.message || 'Compare failed.';
      errSlot.innerHTML = errorBannerHtml(msg);
      showToast('Compare failed: ' + msg, 'error');
    }
  });
}

// ============================================================================
// 4. INSPECT & REPAIR PDF (Go pdfcpu /api/inspect & /api/repair)
// ============================================================================
export function mountRepairInspectTool(root, { tool, initialPdf, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);

  const loadFile = async (filename, bytes, password = '') => {
    try {
      validatePdfBytesBasic(bytes, filename);
    } catch (err) {
      const msg = err?.message || `Could not inspect "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
      return;
    }

    body.innerHTML = `<div class="workspace-card"><p>Validating &amp; inspecting PDF structure…</p></div>`;
    try {
      const fd = new FormData();
      fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
      if (password) fd.append('password', password);
      const resp = await fetch('/api/inspect', { method: 'POST', body: fd });
      const info = await resp.json();
      if (!resp.ok) throw new Error(info.error || `HTTP ${resp.status}`);

      const needsPassword = info.encrypted && !info.valid;

      body.innerHTML = `
        <div class="workspace-card">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
            <div>
              <strong>${escapeHtml(filename)}</strong>
              <span class="badge ${info.valid ? 'badge-ok' : 'badge-err'}" style="margin-left:8px;">
                ${info.valid ? 'Valid PDF Structure' : 'Validation Issues Detected'}
              </span>
            </div>
            <div style="display:flex;gap:8px;">
              <button class="btn btn-secondary btn-sm" id="ri-new">Inspect Another PDF</button>
              <button class="btn btn-primary btn-sm" id="ri-repair">Repair &amp; Rebuild PDF</button>
            </div>
          </div>

          ${info.validationError ? `<p id="ri-validation-err" role="alert" style="color:var(--danger);font-size:13px;margin-top:10px;font-weight:600;">Validation detail: ${escapeHtml(info.validationError)}</p>` : ''}

          ${needsPassword ? `
            <form id="ri-pw-form" style="margin-top:12px;padding:12px;border:1px solid var(--border);border-radius:var(--radius-md);background:var(--surface-subtle);">
              <div style="display:flex;gap:8px;align-items:flex-end;flex-wrap:wrap;">
                <div class="form-field" style="flex:1;min-width:200px;margin:0;">
                  <label for="ri-pw-input">Encrypted PDF — enter password to inspect full details</label>
                  <input class="form-input" id="ri-pw-input" type="password" placeholder="Enter PDF password" autocomplete="off" />
                </div>
                <button type="submit" class="btn btn-primary btn-sm" id="ri-pw-submit">Inspect with Password</button>
              </div>
            </form>
          ` : ''}

          <div class="info-grid">
            <div class="info-stat"><div class="info-stat-label">Pages</div><div class="info-stat-value">${info.pageCount}</div></div>
            <div class="info-stat"><div class="info-stat-label">File Size</div><div class="info-stat-value">${formatBytes(info.fileSize)}</div></div>
            <div class="info-stat"><div class="info-stat-label">PDF Version</div><div class="info-stat-value">${escapeHtml(info.version || 'N/A')}</div></div>
            <div class="info-stat"><div class="info-stat-label">Encrypted</div><div class="info-stat-value">${info.encrypted ? 'Yes' : 'No'}</div></div>
            <div class="info-stat"><div class="info-stat-label">Forms / Bookmarks</div><div class="info-stat-value">${info.hasForm ? 'Forms' : 'No Forms'} / ${info.hasBookmarks ? 'Bookmarks' : 'None'}</div></div>
            <div class="info-stat"><div class="info-stat-label">Tagged / Linearized</div><div class="info-stat-value">${info.tagged ? 'Tagged' : 'Untagged'} / ${info.linearized ? 'Fast Web' : 'Standard'}</div></div>
          </div>

          <div class="form-grid">
            <div>
              <h3 style="margin:0 0 8px;font-size:14px;">Metadata</h3>
              <div style="font-size:13px;color:var(--text-secondary);line-height:1.7;">
                <div><strong>Title:</strong> ${escapeHtml(info.title || '—')}</div>
                <div><strong>Author:</strong> ${escapeHtml(info.author || '—')}</div>
                <div><strong>Creator:</strong> ${escapeHtml(info.creator || '—')}</div>
                <div><strong>Producer:</strong> ${escapeHtml(info.producer || '—')}</div>
                <div><strong>Created:</strong> ${escapeHtml(info.creationDate || '—')}</div>
              </div>
            </div>
            <div>
              <h3 style="margin:0 0 8px;font-size:14px;">Page Sizes &amp; Fonts (${(info.fonts || []).length})</h3>
              <div style="font-size:12.5px;color:var(--text-secondary);line-height:1.6;">
                <div><strong>Dimensions:</strong> ${escapeHtml((info.pageSizes || []).join(', ') || '—')}</div>
                <div style="margin-top:6px;"><strong>Embedded Fonts:</strong> ${escapeHtml((info.fonts || []).slice(0, 12).join(', ') || 'None')}</div>
              </div>
            </div>
          </div>

          <div id="ri-output"></div>
        </div>
      `;

      const outEl = body.querySelector('#ri-output');
      body.querySelector('#ri-new').addEventListener('click', () => showDrop());
      body.querySelector('#ri-pw-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        const pw = body.querySelector('#ri-pw-input').value;
        loadFile(filename, bytes, pw);
      });

      body.querySelector('#ri-repair').addEventListener('click', async () => {
        outEl.innerHTML = '';
        const prog = createProgressUI(outEl, 'Rebuilding cross-reference table and sanitizing PDF…');
        try {
          const rfd = new FormData();
          rfd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
          const rresp = await fetch('/api/repair', { method: 'POST', body: rfd, signal: prog.signal });
          if (!rresp.ok) {
            const eData = await rresp.json().catch(() => ({}));
            throw new Error(eData.error || `HTTP ${rresp.status}`);
          }
          const outBytes = new Uint8Array(await rresp.arrayBuffer());
          prog.remove();
          const blob = new Blob([outBytes], { type: 'application/pdf' });
          renderResultBanner(outEl, {
            blob,
            bytes: outBytes,
            filename: `${stripPdfExt(filename)}-repaired.pdf`,
            stats: `Rebuilt & sanitized PDF (${formatBytes(bytes.length)} → ${formatBytes(blob.size)})`,
            onChainTool,
          });
        } catch (err) {
          prog.remove();
          if (err?.name === 'AbortError' || prog.isCancelled()) {
            showToast('Repair cancelled.', 'info');
          } else {
            const msg = err?.message || 'Repair failed.';
            outEl.innerHTML = errorBannerHtml('Repair failed: ' + msg);
            showToast('Repair failed: ' + msg, 'error');
          }
        }
      });
    } catch (err) {
      const msg = err?.message || `Could not inspect "${filename}".`;
      showToast('Inspect failed: ' + msg, 'error');
      showDrop(msg);
    }
  };

  const showDrop = (errorMessage = '') => {
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="ri-drop"></div>`;
    body.querySelector('#ri-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Inspect Structure, Fonts & Repair',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}
