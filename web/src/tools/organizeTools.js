import { PDFDocument, degrees } from 'pdf-lib';
import JSZip from 'jszip';
import {
  loadPdfJs,
  preparePdfBytes,
  renderThumbnailCanvas,
  createDropzone,
  renderWorkspaceShell,
  renderResultBanner,
  fileToUint8Array,
  formatBytes,
  showToast,
  stripPdfExt,
  parsePageRanges,
  parseSplitGroups,
  createProgressUI,
  escapeHtml,
  confirmLargeFileIfNeeded,
  yieldToUi,
  errorBannerHtml,
} from '../utils/pdfEngine.js';
import { remapInternalLinksAfterPageCopy } from './editorLinks.js';
import { deduplicateFormFieldsAfterPageCopy } from './editorForms.js';

function formatLinkRemapNote({ remappedCount, droppedCount }) {
  const parts = [];
  if (remappedCount > 0) {
    parts.push(`updated ${remappedCount} internal page link${remappedCount === 1 ? '' : 's'}`);
  }
  if (droppedCount > 0) {
    parts.push(`removed ${droppedCount} broken page link${droppedCount === 1 ? '' : 's'} pointing to deleted/omitted pages`);
    showToast(
      `Warning: ${droppedCount} internal page link${droppedCount === 1 ? '' : 's'} pointed to removed page${droppedCount === 1 ? '' : 's'} and ${droppedCount === 1 ? 'was' : 'were'} removed.`,
      'info'
    );
  }
  return parts.length ? ` · ${parts.join(', ')}` : '';
}

function formatFormDedupeNote({ renamedCount, renamedPairs }) {
  if (!renamedCount) return '';
  const sample = renamedPairs.slice(0, 3).map((p) => `${p.from} → ${p.to}`).join(', ');
  const suffix = renamedCount > 3 ? `, +${renamedCount - 3} more` : '';
  const msg = `renamed ${renamedCount} duplicate form field${renamedCount === 1 ? '' : 's'} (${sample}${suffix})`;
  showToast(`Form fields: ${msg}.`, 'info');
  return ` · ${msg}`;
}

// ============================================================================
// 1. MERGE PDF (File-level drag reorder + Page-level visual merge)
// ============================================================================
export function mountMergeTool(root, { tool, initialPdf, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);
  const files = []; // { id, name, bytes, pageCount }
  let nextId = 1;

  body.innerHTML = `
    <div id="merge-error"></div>
    <div class="workspace-card">
      <div id="merge-drop-area"></div>
      <div id="merge-list" class="file-list"></div>
      <div id="merge-options" class="hidden">
        <div class="action-bar">
          <div style="display:flex;gap:14px;align-items:center;flex-wrap:wrap;">
            <label class="checkbox-row">
              <input type="checkbox" id="merge-blank-sep" />
              <span>Insert blank separator page between documents</span>
            </label>
            <button class="btn btn-ghost btn-sm" id="merge-clear-btn">Clear All</button>
          </div>
          <button class="btn btn-primary btn-lg" id="merge-run-btn">Merge PDFs</button>
        </div>
      </div>
      <div id="merge-output"></div>
    </div>
  `;

  const errSlot = body.querySelector('#merge-error');
  const dropArea = body.querySelector('#merge-drop-area');
  const listEl = body.querySelector('#merge-list');
  const optEl = body.querySelector('#merge-options');
  const outEl = body.querySelector('#merge-output');

  const addPdfBytes = async (name, bytes) => {
    try {
      const prepared = await preparePdfBytes(bytes, name);
      errSlot.innerHTML = '';
      files.push({ id: nextId++, name, bytes: prepared.bytes, pageCount: prepared.doc.getPageCount() });
    } catch (err) {
      const msg = err?.message || `Could not open "${name}".`;
      errSlot.innerHTML = errorBannerHtml(msg);
      showToast(`Skipped ${name}: ${msg}`, 'error');
    }
  };

  const renderList = () => {
    listEl.innerHTML = '';
    optEl.classList.toggle('hidden', files.length === 0);
    files.forEach((item, idx) => {
      const row = document.createElement('div');
      row.className = 'file-item';
      row.draggable = true;
      row.innerHTML = `
        <div class="file-item-info">
          <span style="font-weight:700;color:var(--text-muted);width:22px;">${idx + 1}.</span>
          <span class="file-item-name" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</span>
          <span class="file-item-meta">${item.pageCount} pages &bull; ${formatBytes(item.bytes.length)}</span>
        </div>
        <div style="display:flex;gap:6px;">
          <button class="btn btn-secondary btn-sm" data-move="-1" ${idx === 0 ? 'disabled' : ''}>&uarr;</button>
          <button class="btn btn-secondary btn-sm" data-move="1" ${idx === files.length - 1 ? 'disabled' : ''}>&darr;</button>
          <button class="btn btn-ghost btn-sm" data-remove="1" style="color:var(--danger);">Remove</button>
        </div>
      `;
      row.querySelector('[data-move="-1"]').addEventListener('click', () => {
        if (idx > 0) { [files[idx - 1], files[idx]] = [files[idx], files[idx - 1]]; renderList(); }
      });
      row.querySelector('[data-move="1"]').addEventListener('click', () => {
        if (idx < files.length - 1) { [files[idx + 1], files[idx]] = [files[idx], files[idx + 1]]; renderList(); }
      });
      row.querySelector('[data-remove]').addEventListener('click', () => {
        files.splice(idx, 1);
        renderList();
      });

      // Drag reorder
      row.addEventListener('dragstart', (e) => {
        e.dataTransfer.setData('text/plain', String(idx));
        row.classList.add('dragging');
      });
      row.addEventListener('dragend', () => row.classList.remove('dragging'));
      row.addEventListener('dragover', (e) => e.preventDefault());
      row.addEventListener('drop', (e) => {
        e.preventDefault();
        const from = parseInt(e.dataTransfer.getData('text/plain'), 10);
        if (!isNaN(from) && from !== idx) {
          const [moved] = files.splice(from, 1);
          files.splice(idx, 0, moved);
          renderList();
        }
      });

      listEl.appendChild(row);
    });
  };

  dropArea.appendChild(
    createDropzone({
      multiple: true,
      title: 'Drop PDF files to merge',
      subtitle: 'Add your PDF files — drag rows to reorder before merging',
      buttonText: 'Add PDF Files',
      onFiles: async (picked) => {
        for (const f of picked) {
          const b = await fileToUint8Array(f);
          await addPdfBytes(f.name, b);
        }
        renderList();
      },
    })
  );

  if (initialPdf) {
    addPdfBytes(initialPdf.filename, initialPdf.bytes).then(renderList);
  }

  body.querySelector('#merge-clear-btn').addEventListener('click', () => {
    files.length = 0;
    outEl.innerHTML = '';
    renderList();
  });

  body.querySelector('#merge-run-btn').addEventListener('click', async () => {
    if (files.length < 2) {
      showToast('Please add at least 2 PDF files to merge', 'error');
      return;
    }
    const totalBytes = files.reduce((sum, f) => sum + f.bytes.length, 0);
    const totalPages = files.reduce((sum, f) => sum + f.pageCount, 0);
    const ok = await confirmLargeFileIfNeeded({
      bytesLength: totalBytes,
      pageCount: totalPages,
      filename: `${files.length} PDF files`,
    });
    if (!ok) return;

    const prog = createProgressUI(outEl, 'Merging documents…');
    try {
      const merged = await PDFDocument.create();
      const addBlank = body.querySelector('#merge-blank-sep').checked;
      const pageMap = [];
      for (let i = 0; i < files.length; i++) {
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Merge cancelled.', 'info');
          return;
        }
        prog.update(((i + 1) / files.length) * 90, `Merging ${files[i].name} (${i + 1}/${files.length})…`);
        await yieldToUi();
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Merge cancelled.', 'info');
          return;
        }
        const src = await PDFDocument.load(files[i].bytes);
        const indices = src.getPageIndices();
        const copied = await merged.copyPages(src, indices);
        copied.forEach((p, idx) => {
          const outPageIndex = merged.getPageCount();
          merged.addPage(p);
          pageMap.push({ srcDoc: src, srcPageIndex: indices[idx], outPageIndex });
        });
        if (addBlank && i < files.length - 1) {
          merged.addPage([595.28, 841.89]);
        }
      }
      if (prog.isCancelled()) {
        prog.remove();
        showToast('Merge cancelled.', 'info');
        return;
      }
      const linkNote = formatLinkRemapNote(remapInternalLinksAfterPageCopy(merged, pageMap));
      const formNote = formatFormDedupeNote(deduplicateFormFieldsAfterPageCopy(merged, pageMap));
      prog.update(96, 'Finalizing PDF…');
      await yieldToUi();
      const outBytes = await merged.save();
      if (prog.isCancelled()) {
        prog.remove();
        showToast('Merge cancelled.', 'info');
        return;
      }
      prog.remove();
      const blob = new Blob([outBytes], { type: 'application/pdf' });
      const outName = `${stripPdfExt(files[0].name)}-merged.pdf`;
      renderResultBanner(outEl, {
        blob,
        bytes: outBytes,
        filename: outName,
        stats: `Merged ${files.length} files into ${merged.getPageCount()} pages (${formatBytes(blob.size)})${linkNote}${formNote}`,
        onChainTool,
      });
    } catch (err) {
      prog.remove();
      showToast('Merge failed: ' + err.message, 'error');
    }
  });
}

// ============================================================================
// 2. ORGANIZE / REORDER / DELETE / DUPLICATE / INSERT BLANK PAGES
// ============================================================================
export function mountOrganizeTool(root, { tool, initialPdf, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);

  const loadFile = async (filename, rawBytes) => {
    body.innerHTML = `<div class="workspace-card" id="org-loading-card"><p style="margin:0 0 8px;">Opening PDF…</p></div>`;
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
      const msg = err?.message || `Could not read "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
      return;
    }

    // pageItems: { uid, origPage (1-based or 0 for blank), rotation, deleted, thumbCanvas }
    let uid = 1;
    const items = [];
    const loadCard = body.querySelector('#org-loading-card');
    const thumbProg = createProgressUI(loadCard, `Rendering thumbnails (0/${pdfJsDoc.numPages})…`);
    try {
      for (let p = 1; p <= pdfJsDoc.numPages; p++) {
        if (thumbProg.isCancelled()) {
          thumbProg.remove();
          showToast('Cancelled loading pages.', 'info');
          showDrop();
          return;
        }
        thumbProg.update((p / pdfJsDoc.numPages) * 100, `Rendering thumbnail ${p} of ${pdfJsDoc.numPages}…`);
        const thumb = await renderThumbnailCanvas(pdfJsDoc, p, 150);
        items.push({ uid: uid++, origPage: p, rotation: 0, deleted: false, thumb });
        await yieldToUi();
      }
      thumbProg.remove();
    } catch (err) {
      thumbProg.remove();
      const msg = err?.message || `Could not render "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
      return;
    }

    body.innerHTML = `
      <div class="workspace-card">
        <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:10px;">
          <div>
            <strong>${escapeHtml(filename)}</strong>
            <span style="color:var(--text-muted);margin-left:8px;" id="org-count"></span>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button class="btn btn-secondary btn-sm" id="org-add-blank">+ Insert Blank Page</button>
            <button class="btn btn-secondary btn-sm" id="org-reverse">Reverse Order</button>
            <button class="btn btn-secondary btn-sm" id="org-restore">Restore Deleted</button>
          </div>
        </div>
        <p style="font-size:12.5px;color:var(--text-muted);margin:0 0 8px;">Drag any thumbnail to reorder. Use buttons on each page to rotate, duplicate, or delete.</p>
        <div class="thumb-grid" id="org-grid"></div>
        <div class="action-bar">
          <button class="btn btn-secondary" id="org-new-file">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="org-save-btn">Save Organized PDF</button>
        </div>
        <div id="org-output"></div>
      </div>
    `;

    const grid = body.querySelector('#org-grid');
    const countEl = body.querySelector('#org-count');
    const outEl = body.querySelector('#org-output');

    const renderGrid = () => {
      const activeCount = items.filter((i) => !i.deleted).length;
      countEl.textContent = `${activeCount} active / ${items.length} total pages`;
      grid.innerHTML = '';

      items.forEach((item, idx) => {
        const card = document.createElement('div');
        card.className = `thumb-card ${item.deleted ? 'deleted' : ''}`;
        card.draggable = true;

        const wrap = document.createElement('div');
        wrap.className = 'thumb-canvas-wrap';
        if (item.origPage === 0) {
          wrap.innerHTML = `<span style="color:#94a3b8;font-weight:700;font-size:12px;">BLANK PAGE</span>`;
        } else {
          const clone = document.createElement('canvas');
          clone.width = item.thumb.width;
          clone.height = item.thumb.height;
          clone.getContext('2d').drawImage(item.thumb, 0, 0);
          clone.style.transform = `rotate(${item.rotation}deg)`;
          wrap.appendChild(clone);
        }

        const footer = document.createElement('div');
        footer.className = 'thumb-footer';
        footer.innerHTML = `
          <span>#${idx + 1} ${item.origPage ? `(p.${item.origPage})` : '(Blank)'}</span>
          <div class="thumb-actions">
            <button class="thumb-mini-btn" title="Rotate 90° CW" data-act="rot">&#8635;</button>
            <button class="thumb-mini-btn" title="Duplicate" data-act="dup">+</button>
            <button class="thumb-mini-btn danger" title="${item.deleted ? 'Restore' : 'Delete'}" data-act="del">${item.deleted ? '↺' : '×'}</button>
          </div>
        `;

        footer.querySelector('[data-act="rot"]').addEventListener('click', (e) => {
          e.stopPropagation();
          item.rotation = (item.rotation + 90) % 360;
          renderGrid();
        });
        footer.querySelector('[data-act="dup"]').addEventListener('click', (e) => {
          e.stopPropagation();
          items.splice(idx + 1, 0, { ...item, uid: uid++, deleted: false });
          renderGrid();
        });
        footer.querySelector('[data-act="del"]').addEventListener('click', (e) => {
          e.stopPropagation();
          item.deleted = !item.deleted;
          renderGrid();
        });

        card.addEventListener('dragstart', (e) => {
          e.dataTransfer.setData('text/plain', String(idx));
          card.style.opacity = '0.45';
        });
        card.addEventListener('dragend', () => { card.style.opacity = ''; });
        card.addEventListener('dragover', (e) => e.preventDefault());
        card.addEventListener('drop', (e) => {
          e.preventDefault();
          const from = parseInt(e.dataTransfer.getData('text/plain'), 10);
          if (!isNaN(from) && from !== idx) {
            const [moved] = items.splice(from, 1);
            items.splice(idx, 0, moved);
            renderGrid();
          }
        });

        card.appendChild(wrap);
        card.appendChild(footer);
        grid.appendChild(card);
      });
    };

    renderGrid();

    body.querySelector('#org-add-blank').addEventListener('click', () => {
      items.push({ uid: uid++, origPage: 0, rotation: 0, deleted: false, thumb: null });
      renderGrid();
    });
    body.querySelector('#org-reverse').addEventListener('click', () => {
      items.reverse();
      renderGrid();
    });
    body.querySelector('#org-restore').addEventListener('click', () => {
      items.forEach((i) => { i.deleted = false; });
      renderGrid();
    });
    body.querySelector('#org-new-file').addEventListener('click', () => showDrop());

    body.querySelector('#org-save-btn').addEventListener('click', async () => {
      const kept = items.filter((i) => !i.deleted);
      if (kept.length === 0) {
        showToast('At least one page must remain in the PDF', 'error');
        return;
      }
      const prog = createProgressUI(outEl, 'Saving organized PDF…');
      try {
        const srcDoc = await PDFDocument.load(bytes);
        const outDoc = await PDFDocument.create();
        const pageMap = [];
        for (let idx = 0; idx < kept.length; idx++) {
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Organize cancelled.', 'info');
            return;
          }
          const item = kept[idx];
          prog.update(((idx + 1) / kept.length) * 90, `Copying page ${idx + 1} of ${kept.length}…`);
          if (item.origPage === 0) {
            outDoc.addPage([595.28, 841.89]);
          } else {
            const [copied] = await outDoc.copyPages(srcDoc, [item.origPage - 1]);
            if (item.rotation !== 0) {
              const cur = copied.getRotation().angle;
              copied.setRotation(degrees((cur + item.rotation) % 360));
            }
            const outPageIndex = outDoc.getPageCount();
            outDoc.addPage(copied);
            pageMap.push({ srcDoc, srcPageIndex: item.origPage - 1, outPageIndex });
          }
          if (idx % 10 === 0) await yieldToUi();
        }
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Organize cancelled.', 'info');
          return;
        }
        prog.update(95, 'Finalizing PDF…');
        await yieldToUi();
        const linkNote = formatLinkRemapNote(remapInternalLinksAfterPageCopy(outDoc, pageMap));
        const formNote = formatFormDedupeNote(deduplicateFormFieldsAfterPageCopy(outDoc, pageMap));
        const outBytes = await outDoc.save();
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Organize cancelled.', 'info');
          return;
        }
        prog.remove();
        const blob = new Blob([outBytes], { type: 'application/pdf' });
        const outName = `${stripPdfExt(filename)}-organized.pdf`;
        renderResultBanner(outEl, {
          blob,
          bytes: outBytes,
          filename: outName,
          stats: `Saved ${kept.length} pages (${formatBytes(blob.size)})${linkNote}${formNote}`,
          onChainTool,
        });
      } catch (err) {
        prog.remove();
        showToast('Organize failed: ' + err.message, 'error');
      }
    });
  };

  const showDrop = (errorMessage = '') => {
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="org-drop"></div>`;
    body.querySelector('#org-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Organize, Reorder, or Delete Pages',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 3. SPLIT PDF (Visual cut scissors, page ranges, or every N pages -> ZIP)
// ============================================================================
export function mountSplitTool(root, { tool, initialPdf, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);
  let activeThumbProg = null;

  const loadFile = async (filename, rawBytes) => {
    body.innerHTML = `<div class="workspace-card"><p>Opening PDF…</p></div>`;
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
    const cuts = new Set(); // cut AFTER page p (1..total-1)

    body.innerHTML = `
      <div class="workspace-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
          <strong>${escapeHtml(filename)} (${total} pages)</strong>
          <div style="display:flex;gap:8px;">
            <button class="btn btn-sm btn-primary" data-smode="visual">Visual Cut Points</button>
            <button class="btn btn-sm btn-secondary" data-smode="every">Every N Pages</button>
            <button class="btn btn-sm btn-secondary" data-smode="ranges">Custom Ranges</button>
          </div>
        </div>

        <div id="sp-pane-visual">
          <p style="font-size:13px;color:var(--text-muted);margin:0 0 10px;">Click the scissors icon between any two pages to split there.</p>
          <div id="sp-thumb-progress"></div>
          <div class="thumb-grid" id="sp-grid"></div>
        </div>

        <div id="sp-pane-every" class="hidden">
          <div class="form-grid">
            <div class="form-field">
              <label>Split every N pages (1 = one PDF per page)</label>
              <input class="form-input" id="sp-every-n" type="number" min="1" max="${total}" value="1" />
            </div>
          </div>
        </div>

        <div id="sp-pane-ranges" class="hidden">
          <div class="form-grid">
            <div class="form-field">
              <label>Page ranges (comma-separated, e.g. 1-3, 4-6, 7-end)</label>
              <input class="form-input" id="sp-ranges-in" type="text" placeholder="1-2, 3-end" value="1-${Math.max(1, Math.ceil(total / 2))}${total > 1 ? `, ${Math.ceil(total / 2) + 1}-${total}` : ''}" />
            </div>
          </div>
        </div>

        <div class="action-bar">
          <button class="btn btn-secondary" id="sp-new">Choose Different PDF</button>
          <button class="btn btn-primary btn-lg" id="sp-run">Split PDF</button>
        </div>
        <div id="sp-output"></div>
      </div>
    `;

    let mode = 'visual';
    const grid = body.querySelector('#sp-grid');
    const thumbProgSlot = body.querySelector('#sp-thumb-progress');
    const outEl = body.querySelector('#sp-output');

    body.querySelectorAll('[data-smode]').forEach((b) => {
      b.addEventListener('click', () => {
        mode = b.dataset.smode;
        body.querySelectorAll('[data-smode]').forEach((x) => {
          x.className = `btn btn-sm ${x.dataset.smode === mode ? 'btn-primary' : 'btn-secondary'}`;
        });
        ['visual', 'every', 'ranges'].forEach((m) => {
          body.querySelector(`#sp-pane-${m}`).classList.toggle('hidden', m !== mode);
        });
      });
    });

    body.querySelector('#sp-new').addEventListener('click', () => {
      if (activeThumbProg) activeThumbProg.cancel();
      showDrop();
    });

    body.querySelector('#sp-run').addEventListener('click', async () => {
      let groups = [];
      if (mode === 'visual') {
        const sortedCuts = Array.from(cuts).sort((a, b) => a - b);
        let start = 1;
        for (const c of sortedCuts) {
          groups.push(Array.from({ length: c - start + 1 }, (_, i) => start + i));
          start = c + 1;
        }
        if (start <= total) {
          groups.push(Array.from({ length: total - start + 1 }, (_, i) => start + i));
        }
        if (groups.length <= 1) {
          showToast('Click at least one scissors icon between pages to split', 'error');
          return;
        }
      } else if (mode === 'every') {
        const n = Math.max(1, parseInt(body.querySelector('#sp-every-n').value, 10) || 1);
        for (let p = 1; p <= total; p += n) {
          const end = Math.min(total, p + n - 1);
          groups.push(Array.from({ length: end - p + 1 }, (_, i) => p + i));
        }
      } else {
        groups = parseSplitGroups(body.querySelector('#sp-ranges-in').value, total);
        if (!groups.length) {
          showToast('Please enter valid page ranges (e.g. 1-3, 4-6)', 'error');
          return;
        }
      }

      if (activeThumbProg) activeThumbProg.cancel();
      const prog = createProgressUI(outEl, 'Splitting PDF…');
      try {
        const srcDoc = await PDFDocument.load(bytes);
        const stem = stripPdfExt(filename);

        if (groups.length === 1) {
          const partDoc = await PDFDocument.create();
          const indices = groups[0].map((p) => p - 1);
          const copied = await partDoc.copyPages(srcDoc, indices);
          const pageMap = [];
          copied.forEach((pg, idx) => {
            pageMap.push({ srcDoc, srcPageIndex: indices[idx], outPageIndex: partDoc.getPageCount() });
            partDoc.addPage(pg);
          });
          const linkNote = formatLinkRemapNote(remapInternalLinksAfterPageCopy(partDoc, pageMap));
          const outBytes = await partDoc.save();
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Split cancelled.', 'info');
            return;
          }
          prog.remove();
          const blob = new Blob([outBytes], { type: 'application/pdf' });
          renderResultBanner(outEl, {
            blob,
            bytes: outBytes,
            filename: `${stem}-part1.pdf`,
            stats: `Extracted 1 PDF (${groups[0].length} pages, ${formatBytes(blob.size)})${linkNote}`,
            onChainTool,
          });
          return;
        }

        const zip = new JSZip();
        let totalRemapped = 0;
        let totalDropped = 0;
        for (let i = 0; i < groups.length; i++) {
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Split cancelled.', 'info');
            return;
          }
          prog.update(((i + 1) / groups.length) * 90, `Creating part ${i + 1} of ${groups.length}…`);
          await yieldToUi();
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Split cancelled.', 'info');
            return;
          }
          const partDoc = await PDFDocument.create();
          const indices = groups[i].map((p) => p - 1);
          const copied = await partDoc.copyPages(srcDoc, indices);
          const pageMap = [];
          copied.forEach((pg, idx) => {
            pageMap.push({ srcDoc, srcPageIndex: indices[idx], outPageIndex: partDoc.getPageCount() });
            partDoc.addPage(pg);
          });
          const r = remapInternalLinksAfterPageCopy(partDoc, pageMap);
          totalRemapped += r.remappedCount;
          totalDropped += r.droppedCount;
          const partBytes = await partDoc.save();
          const label = groups[i].length === 1
            ? `page-${groups[i][0]}`
            : `pages-${groups[i][0]}-${groups[i][groups[i].length - 1]}`;
          zip.file(`${stem}-part${String(i + 1).padStart(2, '0')}-${label}.pdf`, partBytes);
        }
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Split cancelled.', 'info');
          return;
        }
        const linkNote = formatLinkRemapNote({ remappedCount: totalRemapped, droppedCount: totalDropped });
        prog.update(96, 'Packaging ZIP archive…');
        await yieldToUi();
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Split cancelled.', 'info');
          return;
        }
        prog.remove();
        renderResultBanner(outEl, {
          blob: zipBlob,
          filename: `${stem}-split.zip`,
          stats: `Split into ${groups.length} separate PDF files (${formatBytes(zipBlob.size)} ZIP)${linkNote}`,
          isPdf: false,
        });
      } catch (err) {
        prog.remove();
        showToast('Split failed: ' + err.message, 'error');
      }
    });

    const thumbProg = createProgressUI(thumbProgSlot, `Rendering page thumbnails (0/${total})…`);
    activeThumbProg = thumbProg;
    for (let p = 1; p <= total; p++) {
      if (thumbProg.isCancelled() || !grid.isConnected) {
        break;
      }
      thumbProg.update((p / total) * 100, `Rendering page thumbnail ${p} of ${total}…`);
      const card = document.createElement('div');
      card.className = 'thumb-card';
      const wrap = document.createElement('div');
      wrap.className = 'thumb-canvas-wrap';
      wrap.appendChild(await renderThumbnailCanvas(pdfJsDoc, p, 140));
      if (thumbProg.isCancelled() || !grid.isConnected) break;
      const footer = document.createElement('div');
      footer.className = 'thumb-footer';
      footer.innerHTML = `<span>Page ${p}</span>`;
      card.appendChild(wrap);
      card.appendChild(footer);

      if (p < total) {
        const cutBtn = document.createElement('button');
        cutBtn.className = 'split-cut-btn';
        cutBtn.title = `Split after page ${p}`;
        cutBtn.innerHTML = '✂';
        cutBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (cuts.has(p)) { cuts.delete(p); cutBtn.classList.remove('active'); }
          else { cuts.add(p); cutBtn.classList.add('active'); }
        });
        card.appendChild(cutBtn);
      }
      grid.appendChild(card);
      await yieldToUi();
    }
    thumbProg.remove();
    if (activeThumbProg === thumbProg) activeThumbProg = null;
  };

  const showDrop = (errorMessage = '') => {
    if (activeThumbProg) activeThumbProg.cancel();
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="sp-drop"></div>`;
    body.querySelector('#sp-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Split',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 4. EXTRACT PAGES
// ============================================================================
export function mountExtractTool(root, { tool, initialPdf, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);
  let activeThumbProg = null;

  const showDrop = (errorMessage = '') => {
    if (activeThumbProg) activeThumbProg.cancel();
    body.innerHTML = `${errorBannerHtml(errorMessage)}<div class="workspace-card" id="ex-drop"></div>`;
    body.querySelector('#ex-drop').appendChild(
      createDropzone({
        title: 'Drop a PDF to Extract Specific Pages',
        buttonText: 'Choose PDF File',
        onFiles: async ([f]) => loadFile(f.name, await fileToUint8Array(f)),
      })
    );
  };

  const loadFile = async (filename, rawBytes) => {
    body.innerHTML = `<div class="workspace-card"><p>Opening PDF…</p></div>`;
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
    const selected = new Set();

    body.innerHTML = `
      <div class="workspace-card">
        <div class="form-grid" style="margin-top:0;">
          <div class="form-field">
            <label>Selected Pages (click thumbnails or type e.g. 1, 3, 5-8)</label>
            <input class="form-input" id="ex-range" type="text" placeholder="Click pages below or type ranges" />
          </div>
          <div class="form-field">
            <label>Quick Select</label>
            <div style="display:flex;gap:6px;flex-wrap:wrap;">
              <button class="btn btn-secondary btn-sm" id="ex-odd">Odd Pages</button>
              <button class="btn btn-secondary btn-sm" id="ex-even">Even Pages</button>
              <button class="btn btn-secondary btn-sm" id="ex-all">All</button>
              <button class="btn btn-secondary btn-sm" id="ex-none">Clear</button>
            </div>
          </div>
        </div>
        <div id="ex-thumb-progress"></div>
        <div class="thumb-grid" id="ex-grid"></div>
        <div class="action-bar">
          <label class="checkbox-row">
            <input type="checkbox" id="ex-separate" />
            <span>Save each extracted page as a separate PDF (ZIP)</span>
          </label>
          <button class="btn btn-primary btn-lg" id="ex-run">Extract Selected Pages</button>
        </div>
        <div id="ex-output"></div>
      </div>
    `;

    const grid = body.querySelector('#ex-grid');
    const thumbProgSlot = body.querySelector('#ex-thumb-progress');
    const rangeInput = body.querySelector('#ex-range');
    const outEl = body.querySelector('#ex-output');
    const cards = [];

    const syncUI = (updateText = true) => {
      cards.forEach((c, i) => c.classList.toggle('selected', selected.has(i + 1)));
      if (updateText) {
        rangeInput.value = Array.from(selected).sort((a, b) => a - b).join(', ');
      }
    };

    rangeInput.addEventListener('input', () => {
      selected.clear();
      parsePageRanges(rangeInput.value, total).forEach((p) => selected.add(p));
      syncUI(false);
    });

    body.querySelector('#ex-odd').addEventListener('click', () => {
      selected.clear();
      for (let p = 1; p <= total; p += 2) selected.add(p);
      syncUI(true);
    });
    body.querySelector('#ex-even').addEventListener('click', () => {
      selected.clear();
      for (let p = 2; p <= total; p += 2) selected.add(p);
      syncUI(true);
    });
    body.querySelector('#ex-all').addEventListener('click', () => {
      for (let p = 1; p <= total; p++) selected.add(p);
      syncUI(true);
    });
    body.querySelector('#ex-none').addEventListener('click', () => {
      selected.clear();
      syncUI(true);
    });

    body.querySelector('#ex-run').addEventListener('click', async () => {
      const pages = Array.from(selected).sort((a, b) => a - b);
      if (!pages.length) {
        showToast('Select at least one page to extract', 'error');
        return;
      }
      if (activeThumbProg) activeThumbProg.cancel();
      const prog = createProgressUI(outEl, 'Extracting pages…');
      try {
        const srcDoc = await PDFDocument.load(bytes);
        const stem = stripPdfExt(filename);
        if (body.querySelector('#ex-separate').checked && pages.length > 1) {
          const zip = new JSZip();
          let totalRemapped = 0;
          let totalDropped = 0;
          for (let idx = 0; idx < pages.length; idx++) {
            if (prog.isCancelled()) {
              prog.remove();
              showToast('Extract cancelled.', 'info');
              return;
            }
            const p = pages[idx];
            prog.update(((idx + 1) / pages.length) * 90, `Extracting page ${p} (${idx + 1}/${pages.length})…`);
            await yieldToUi();
            const d = await PDFDocument.create();
            const [c] = await d.copyPages(srcDoc, [p - 1]);
            d.addPage(c);
            const r = remapInternalLinksAfterPageCopy(d, [{ srcDoc, srcPageIndex: p - 1, outPageIndex: 0 }]);
            totalRemapped += r.remappedCount;
            totalDropped += r.droppedCount;
            zip.file(`${stem}-page-${p}.pdf`, await d.save());
          }
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Extract cancelled.', 'info');
            return;
          }
          const linkNote = formatLinkRemapNote({ remappedCount: totalRemapped, droppedCount: totalDropped });
          prog.update(95, 'Packaging ZIP…');
          const zipBlob = await zip.generateAsync({ type: 'blob' });
          prog.remove();
          renderResultBanner(outEl, {
            blob: zipBlob,
            filename: `${stem}-extracted-pages.zip`,
            stats: `Extracted ${pages.length} individual PDFs (${formatBytes(zipBlob.size)})${linkNote}`,
            isPdf: false,
          });
        } else {
          prog.update(50, `Extracting ${pages.length} pages…`);
          await yieldToUi();
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Extract cancelled.', 'info');
            return;
          }
          const outDoc = await PDFDocument.create();
          const indices = pages.map((p) => p - 1);
          const copied = await outDoc.copyPages(srcDoc, indices);
          const pageMap = [];
          copied.forEach((pg, idx) => {
            pageMap.push({ srcDoc, srcPageIndex: indices[idx], outPageIndex: outDoc.getPageCount() });
            outDoc.addPage(pg);
          });
          const linkNote = formatLinkRemapNote(remapInternalLinksAfterPageCopy(outDoc, pageMap));
          const outBytes = await outDoc.save();
          if (prog.isCancelled()) {
            prog.remove();
            showToast('Extract cancelled.', 'info');
            return;
          }
          prog.remove();
          const blob = new Blob([outBytes], { type: 'application/pdf' });
          renderResultBanner(outEl, {
            blob,
            bytes: outBytes,
            filename: `${stem}-extracted.pdf`,
            stats: `Extracted ${pages.length} pages (${formatBytes(blob.size)})${linkNote}`,
            onChainTool,
          });
        }
      } catch (err) {
        prog.remove();
        showToast('Extract failed: ' + err.message, 'error');
      }
    });

    const thumbProg = createProgressUI(thumbProgSlot, `Rendering page thumbnails (0/${total})…`);
    activeThumbProg = thumbProg;
    for (let p = 1; p <= total; p++) {
      if (thumbProg.isCancelled() || !grid.isConnected) break;
      thumbProg.update((p / total) * 100, `Rendering page thumbnail ${p} of ${total}…`);
      const card = document.createElement('div');
      card.className = 'thumb-card';
      const wrap = document.createElement('div');
      wrap.className = 'thumb-canvas-wrap';
      wrap.appendChild(await renderThumbnailCanvas(pdfJsDoc, p, 140));
      if (thumbProg.isCancelled() || !grid.isConnected) break;
      const footer = document.createElement('div');
      footer.className = 'thumb-footer';
      footer.innerHTML = `<span>Page ${p}</span>`;
      card.appendChild(wrap);
      card.appendChild(footer);
      card.addEventListener('click', () => {
        if (selected.has(p)) selected.delete(p); else selected.add(p);
        syncUI(true);
      });
      cards.push(card);
      if (selected.has(p)) card.classList.add('selected');
      grid.appendChild(card);
      await yieldToUi();
    }
    thumbProg.remove();
    if (activeThumbProg === thumbProg) activeThumbProg = null;
  };

  if (initialPdf) loadFile(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}

// ============================================================================
// 5. ALTERNATE & MIX PAGES (Duplex Scanner Interleaver)
// ============================================================================
export function mountAlternateMixTool(root, { tool, initialPdf, onBack, onChainTool }) {
  const body = renderWorkspaceShell(root, tool, onBack);
  let fileA = initialPdf ? { name: initialPdf.filename, bytes: initialPdf.bytes } : null;
  let fileB = null;

  body.innerHTML = `
    <div id="mix-error"></div>
    <div class="workspace-card">
      <div class="form-grid">
        <div>
          <label style="font-weight:700;display:block;margin-bottom:8px;">Document A (Odd Pages: 1, 3, 5…)</label>
          <div id="mix-drop-a"></div>
          <div id="mix-info-a" style="margin-top:8px;font-size:13px;color:var(--primary);font-weight:600;"></div>
        </div>
        <div>
          <label style="font-weight:700;display:block;margin-bottom:8px;">Document B (Even Pages: 2, 4, 6…)</label>
          <div id="mix-drop-b"></div>
          <div id="mix-info-b" style="margin-top:8px;font-size:13px;color:var(--primary);font-weight:600;"></div>
        </div>
      </div>

      <div class="form-grid">
        <label class="checkbox-row">
          <input type="checkbox" id="mix-rev-a" />
          <span>Reverse order of Document A</span>
        </label>
        <label class="checkbox-row">
          <input type="checkbox" id="mix-rev-b" checked />
          <span>Reverse order of Document B (common for flipped duplex stacks)</span>
        </label>
      </div>

      <div class="action-bar">
        <span style="font-size:13px;color:var(--text-muted);">Pages alternate: A1, B1, A2, B2, …</span>
        <button class="btn btn-primary btn-lg" id="mix-run">Mix &amp; Interleave PDFs</button>
      </div>
      <div id="mix-output"></div>
    </div>
  `;

  const errSlot = body.querySelector('#mix-error');
  const infoA = body.querySelector('#mix-info-a');
  const infoB = body.querySelector('#mix-info-b');
  const outEl = body.querySelector('#mix-output');

  if (fileA) infoA.textContent = `Loaded: ${fileA.name} (${formatBytes(fileA.bytes.length)})`;

  body.querySelector('#mix-drop-a').appendChild(
    createDropzone({
      compact: true,
      title: 'Odd Pages PDF',
      subtitle: 'Front side scan',
      buttonText: 'Pick PDF A',
      onFiles: async ([f]) => {
        try {
          const raw = await fileToUint8Array(f);
          const prep = await preparePdfBytes(raw, f.name);
          errSlot.innerHTML = '';
          fileA = { name: f.name, bytes: prep.bytes };
          infoA.textContent = `Loaded: ${fileA.name} (${prep.doc.getPageCount()} pages · ${formatBytes(fileA.bytes.length)})`;
        } catch (err) {
          const msg = err?.message || `Could not open "${f.name}".`;
          errSlot.innerHTML = errorBannerHtml(msg);
          showToast(msg, 'error');
        }
      },
    })
  );

  body.querySelector('#mix-drop-b').appendChild(
    createDropzone({
      compact: true,
      title: 'Even Pages PDF',
      subtitle: 'Back side scan',
      buttonText: 'Pick PDF B',
      onFiles: async ([f]) => {
        try {
          const raw = await fileToUint8Array(f);
          const prep = await preparePdfBytes(raw, f.name);
          errSlot.innerHTML = '';
          fileB = { name: f.name, bytes: prep.bytes };
          infoB.textContent = `Loaded: ${fileB.name} (${prep.doc.getPageCount()} pages · ${formatBytes(fileB.bytes.length)})`;
        } catch (err) {
          const msg = err?.message || `Could not open "${f.name}".`;
          errSlot.innerHTML = errorBannerHtml(msg);
          showToast(msg, 'error');
        }
      },
    })
  );

  body.querySelector('#mix-run').addEventListener('click', async () => {
    if (!fileA || !fileB) {
      const msg = 'Please select both Document A and Document B';
      errSlot.innerHTML = errorBannerHtml(msg);
      showToast(msg, 'error');
      return;
    }
    errSlot.innerHTML = '';
    let prog = null;
    try {
      const prepA = await preparePdfBytes(fileA.bytes, fileA.name);
      fileA.bytes = prepA.bytes;
      const prepB = await preparePdfBytes(fileB.bytes, fileB.name);
      fileB.bytes = prepB.bytes;
      const docA = prepA.doc;
      const docB = prepB.doc;
      const ok = await confirmLargeFileIfNeeded({
        bytesLength: fileA.bytes.length + fileB.bytes.length,
        pageCount: docA.getPageCount() + docB.getPageCount(),
        filename: `${fileA.name} + ${fileB.name}`,
      });
      if (!ok) return;

      prog = createProgressUI(outEl, 'Interleaving pages…');
      const idxA = docA.getPageIndices();
      const idxB = docB.getPageIndices();
      if (body.querySelector('#mix-rev-a').checked) idxA.reverse();
      if (body.querySelector('#mix-rev-b').checked) idxB.reverse();

      const outDoc = await PDFDocument.create();
      const pageMap = [];
      const maxLen = Math.max(idxA.length, idxB.length);
      for (let i = 0; i < maxLen; i++) {
        if (prog.isCancelled()) {
          prog.remove();
          showToast('Mix cancelled.', 'info');
          return;
        }
        prog.update(((i + 1) / Math.max(1, maxLen)) * 90, `Interleaving pair ${i + 1} of ${maxLen}…`);
        if (i < idxA.length) {
          const [p] = await outDoc.copyPages(docA, [idxA[i]]);
          pageMap.push({ srcDoc: docA, srcPageIndex: idxA[i], outPageIndex: outDoc.getPageCount() });
          outDoc.addPage(p);
        }
        if (i < idxB.length) {
          const [p] = await outDoc.copyPages(docB, [idxB[i]]);
          pageMap.push({ srcDoc: docB, srcPageIndex: idxB[i], outPageIndex: outDoc.getPageCount() });
          outDoc.addPage(p);
        }
        if (i % 10 === 0) await yieldToUi();
      }
      if (prog.isCancelled()) {
        prog.remove();
        showToast('Mix cancelled.', 'info');
        return;
      }
      prog.update(96, 'Finalizing PDF…');
      const linkNote = formatLinkRemapNote(remapInternalLinksAfterPageCopy(outDoc, pageMap));
      const formNote = formatFormDedupeNote(deduplicateFormFieldsAfterPageCopy(outDoc, pageMap));
      const outBytes = await outDoc.save();
      prog.remove();
      const blob = new Blob([outBytes], { type: 'application/pdf' });
      renderResultBanner(outEl, {
        blob,
        bytes: outBytes,
        filename: `${stripPdfExt(fileA.name)}-mixed.pdf`,
        stats: `Interleaved ${outDoc.getPageCount()} pages (${formatBytes(blob.size)})${linkNote}${formNote}`,
        onChainTool,
      });
    } catch (err) {
      if (prog) prog.remove();
      const msg = err?.message || 'Mix failed.';
      errSlot.innerHTML = errorBannerHtml(msg);
      showToast('Mix failed: ' + msg, 'error');
    }
  });
}
