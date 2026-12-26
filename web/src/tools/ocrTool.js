import {
  preparePdfBytes,
  createDropzone,
  renderWorkspaceShell,
  renderResultBanner,
  fileToUint8Array,
  formatBytes,
  showToast,
  stripPdfExt,
  createProgressUI,
  escapeHtml,
  confirmLargeFileIfNeeded,
} from '../utils/pdfEngine.js';
import { OCR_LANGUAGES, DEFAULT_OCR_LANGUAGE } from '../ocr/languages.js';
import { runOcrOnPdf } from '../ocr/ocrEngine.js';

function formatPageList(pages) {
  if (!pages.length) return '';
  if (pages.length <= 8) return pages.join(', ');
  return `${pages.slice(0, 6).join(', ')} … +${pages.length - 6} more`;
}

export function mountOcrTool(root, { tool, initialPdf, onBack, onChainTool }) {
  let activeController = null;

  const handleBack = () => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    onBack();
  };

  const body = renderWorkspaceShell(root, tool, handleBack);

  const showDrop = (errorMessage = '') => {
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
    body.innerHTML = `
      ${errorMessage ? `<div class="workspace-card" id="sp-error-banner" style="margin-bottom:14px;border-color:var(--danger);background:var(--danger-soft);color:var(--danger);font-weight:600;">${escapeHtml(errorMessage)}</div>` : ''}
      <div class="workspace-card" id="sp-single-drop"></div>
    `;
    body.querySelector('#sp-single-drop').appendChild(
      createDropzone({
        title: `Drop a scanned PDF for ${tool.name}`,
        subtitle: 'Adds an invisible, selectable text layer locally — 100% offline',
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
      renderWorkspace(filename, prepared.bytes, prepared.doc);
    } catch (err) {
      const msg = err?.message || `Could not open "${filename}".`;
      showToast(msg, 'error');
      showDrop(msg);
    }
  };

  const renderWorkspace = (filename, bytes, initialDoc) => {
    const pageCount = initialDoc.getPageCount();
    const langOptions = OCR_LANGUAGES.map(
      (l) => `<option value="${escapeHtml(l.code)}" ${l.code === DEFAULT_OCR_LANGUAGE ? 'selected' : ''}>${escapeHtml(l.label)}</option>`
    ).join('');

    body.innerHTML = `
      <div class="workspace-card" id="ocr-card">
        <div style="margin-bottom:14px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <strong>${escapeHtml(filename)}</strong>
          <span style="color:var(--text-muted);">${pageCount} page${pageCount === 1 ? '' : 's'} · ${formatBytes(bytes.length)}</span>
        </div>

        <div class="form-grid">
          <div class="form-field">
            <label for="ocr-lang">OCR Language</label>
            <select class="form-select" id="ocr-lang">${langOptions}</select>
          </div>
          <div class="form-field">
            <label for="ocr-dpi">Scan Resolution (DPI)</label>
            <select class="form-select" id="ocr-dpi">
              <option value="150">150 DPI (Faster)</option>
              <option value="200" selected>200 DPI (Balanced)</option>
              <option value="300">300 DPI (High Detail)</option>
            </select>
          </div>
          <div class="form-field">
            <label for="ocr-workers">Parallel Workers</label>
            <select class="form-select" id="ocr-workers">
              <option value="1">1 Worker (Low RAM)</option>
              <option value="2" selected>2 Workers (Default)</option>
              <option value="3">3 Workers</option>
              <option value="4">4 Workers</option>
            </select>
          </div>
        </div>

        <div style="margin-top:12px;">
          <label style="display:inline-flex;align-items:center;gap:8px;font-size:13.5px;cursor:pointer;">
            <input type="checkbox" id="ocr-skip-existing" checked />
            <span>Skip pages that already have selectable text</span>
          </label>
        </div>

        <div class="action-bar" style="margin-top:16px;">
          <button class="btn btn-secondary" id="ocr-reset">Choose Different PDF</button>
          <button class="btn btn-secondary hidden" id="ocr-cancel" style="border-color:var(--danger);color:var(--danger);">Cancel</button>
          <button class="btn btn-primary btn-lg" id="ocr-run">Run OCR</button>
        </div>

        <div id="ocr-progress-slot"></div>
        <div id="ocr-status-note" class="hidden" style="margin-top:12px;padding:10px 12px;border-radius:var(--radius-sm);background:var(--surface-2);font-size:13px;color:var(--text-secondary);"></div>
      </div>
      <div id="ocr-result-slot"></div>
    `;

    const langEl = body.querySelector('#ocr-lang');
    const dpiEl = body.querySelector('#ocr-dpi');
    const workersEl = body.querySelector('#ocr-workers');
    const skipEl = body.querySelector('#ocr-skip-existing');
    const resetBtn = body.querySelector('#ocr-reset');
    const cancelBtn = body.querySelector('#ocr-cancel');
    const runBtn = body.querySelector('#ocr-run');
    const progressSlot = body.querySelector('#ocr-progress-slot');
    const statusNote = body.querySelector('#ocr-status-note');
    const resultSlot = body.querySelector('#ocr-result-slot');

    const setRunning = (running) => {
      runBtn.disabled = running;
      resetBtn.disabled = running;
      langEl.disabled = running;
      dpiEl.disabled = running;
      workersEl.disabled = running;
      skipEl.disabled = running;
      cancelBtn.classList.toggle('hidden', !running);
      runBtn.textContent = running ? 'Running OCR…' : 'Run OCR';
    };

    resetBtn.addEventListener('click', () => showDrop());

    cancelBtn.addEventListener('click', () => {
      if (activeController) {
        cancelBtn.disabled = true;
        cancelBtn.textContent = 'Cancelling…';
        activeController.abort();
      }
    });

    runBtn.addEventListener('click', async () => {
      resultSlot.innerHTML = '';
      progressSlot.innerHTML = '';
      statusNote.classList.add('hidden');
      statusNote.textContent = '';

      const controller = new AbortController();
      activeController = controller;
      cancelBtn.disabled = false;
      cancelBtn.textContent = 'Cancel';
      setRunning(true);

      const prog = createProgressUI(progressSlot, 'Preparing OCR…', { cancellable: false });

      try {
        // Reload a fresh PDFDocument from bytes so re-running OCR never stacks duplicate layers
        const { doc: freshDoc } = await preparePdfBytes(bytes, filename);

        const res = await runOcrOnPdf({
          bytes,
          pdfDoc: freshDoc,
          lang: langEl.value,
          dpi: parseInt(dpiEl.value, 10) || 200,
          workerCount: parseInt(workersEl.value, 10) || 2,
          skipExistingText: skipEl.checked,
          signal: controller.signal,
          onProgress: (info) => {
            prog.update(info.percent ?? 0, info.message || 'Running OCR…');
          },
        });

        const parts = [];
        if (res.ocrPages.length > 0) {
          parts.push(`OCR'd ${res.ocrPages.length} page${res.ocrPages.length === 1 ? '' : 's'} (${res.wordCount} word${res.wordCount === 1 ? '' : 's'})`);
        }
        if (res.skippedPages.length > 0) {
          parts.push(`Skipped ${res.skippedPages.length} page${res.skippedPages.length === 1 ? '' : 's'} with existing text (${formatPageList(res.skippedPages)})`);
        }
        if (res.blankPages.length > 0) {
          parts.push(`${res.blankPages.length} blank/no-text page${res.blankPages.length === 1 ? '' : 's'}`);
        }
        if (res.ocrPages.length + res.blankPages.length > 0) {
          parts.push(`${(res.elapsedMs / 1000).toFixed(2)}s (${res.secondsPerPage.toFixed(2)}s/page)`);
        }

        const outName = `${stripPdfExt(filename)}-ocr.pdf`;
        const blob = new Blob([res.bytes], { type: 'application/pdf' });
        parts.push(`Output: ${formatBytes(blob.size)}`);

        if (res.skippedPages.length > 0 && res.ocrPages.length === 0 && res.blankPages.length === 0) {
          statusNote.textContent = `All ${res.totalPages} page${res.totalPages === 1 ? '' : 's'} already have selectable text and were skipped. Uncheck "Skip pages that already have selectable text" to force OCR.`;
          statusNote.classList.remove('hidden');
        } else if (res.skippedPages.length > 0) {
          statusNote.textContent = `Skipped pages that already contain selectable text: ${formatPageList(res.skippedPages)}.`;
          statusNote.classList.remove('hidden');
        }

        renderResultBanner(resultSlot, {
          blob,
          bytes: res.bytes,
          filename: outName,
          stats: parts.join(' · '),
          onChainTool,
        });

        showToast('OCR complete!', 'success');
      } catch (err) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          statusNote.textContent = 'OCR was cancelled.';
          statusNote.classList.remove('hidden');
          showToast('OCR cancelled.', 'info');
        } else {
          const msg = err?.message || 'OCR failed.';
          statusNote.textContent = msg;
          statusNote.classList.remove('hidden');
          showToast(msg, 'error');
        }
      } finally {
        prog.remove();
        if (activeController === controller) activeController = null;
        setRunning(false);
      }
    });
  };

  if (initialPdf) handleBytes(initialPdf.filename, initialPdf.bytes);
  else showDrop();
}
