import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { PDFDocument, rgb } from 'pdf-lib';
import { ICONS } from './icons.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export { pdfjsLib, PDFDocument };

export function formatBytes(bytes) {
  if (!bytes || bytes < 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let val = bytes;
  let i = 0;
  while (val >= 1024 && i < units.length - 1) {
    val /= 1024;
    i++;
  }
  return `${val.toFixed(i === 0 ? 0 : val < 10 ? 2 : 1)} ${units[i]}`;
}

export function hexToRgb(hex) {
  const clean = (hex || '#111816').replace('#', '');
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, '0');
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  return rgb(r, g, b);
}

export function stripPdfExt(name) {
  return (name || 'document').replace(/\.pdf$/i, '');
}

export function showToast(message, type = 'info') {
  const container = document.getElementById('toast-container');
  if (!container) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.25s';
    setTimeout(() => el.remove(), 260);
  }, 3400);
}

export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export async function fileToUint8Array(file) {
  const buf = await file.arrayBuffer();
  return new Uint8Array(buf);
}

/**
 * Safely opens a PDF in pdf.js (cloning the buffer so pdf.js worker transfer never detaches the caller's bytes).
 */
export async function loadPdfJs(bytes, password = '') {
  const copy = new Uint8Array(bytes);
  const opts = { data: copy };
  if (password) opts.password = password;
  return await pdfjsLib.getDocument(opts).promise;
}

/**
 * Renders a consistent inline error banner so errors stay visible across every tool.
 */
export function errorBannerHtml(message) {
  if (typeof message !== 'string' || !message) return '';
  return `<div class="workspace-card" id="sp-error-banner" role="alert" style="margin-bottom:14px;border-color:var(--danger);background:var(--danger-soft);color:var(--danger);font-weight:600;">${escapeHtml(message)}</div>`;
}

/**
 * Performs fast upfront checks on raw PDF bytes before invoking pdf-lib or backend APIs.
 * Throws a clear, human-readable error for empty (0-byte) or non-PDF files.
 */
export function validatePdfBytesBasic(bytes, filename = 'document.pdf') {
  if (!bytes || bytes.length === 0) {
    throw new Error(`"${filename}" is empty (0 bytes) and cannot be opened as a PDF.`);
  }
  const scanLen = Math.min(bytes.length, 1024);
  let headerFound = false;
  for (let i = 0; i <= scanLen - 5; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      headerFound = true;
      break;
    }
  }
  if (!headerFound) {
    throw new Error(`"${filename}" is not a valid PDF file (missing %PDF- header).`);
  }
}

/**
 * Shared PDF loader: validates basic PDF structure, detects encryption without
 * ignoreEncryption, prompts the user for the password, decrypts via /api/decrypt,
 * warns that output will be unlocked, and returns { bytes, doc, wasEncrypted }.
 */
export async function preparePdfBytes(bytes, filename = 'document.pdf') {
  validatePdfBytesBasic(bytes, filename);
  try {
    const doc = await PDFDocument.load(bytes);
    return { bytes, doc, wasEncrypted: false };
  } catch (err) {
    const isEncrypted =
      err?.name === 'EncryptedPDFError' ||
      /encrypt/i.test(err?.message || '');
    if (!isEncrypted) {
      throw new Error(`"${filename}" appears to be corrupted or truncated and could not be read as a valid PDF.`);
    }
    const decryptedBytes = await promptAndDecryptPdf(bytes, filename);
    const doc = await PDFDocument.load(decryptedBytes);
    showToast(`Unlocked "${filename}". Note: saved output will be unlocked.`, 'info');
    return { bytes: decryptedBytes, doc, wasEncrypted: true };
  }
}

function promptAndDecryptPdf(bytes, filename) {
  return new Promise((resolve, reject) => {
    const modalRoot = document.getElementById('modal-root');
    if (!modalRoot) {
      reject(new Error('Cannot prompt for PDF password: modal root missing.'));
      return;
    }

    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="pdf-pw-backdrop">
        <div class="modal-card" id="pdf-pw-modal" role="dialog" aria-modal="true" style="padding:18px 20px;">
          <div class="modal-header" style="margin-bottom:10px;">
            <h3>Password-Protected PDF</h3>
            <button type="button" class="icon-btn" id="pdf-pw-close" aria-label="Close">&times;</button>
          </div>
          <p style="margin:0 0 8px;color:var(--text-secondary);font-size:13.5px;">
            <strong>${escapeHtml(filename)}</strong> is encrypted. Enter its password to unlock and continue.
          </p>
          <p id="pdf-pw-unlocked-warning" style="margin:0 0 10px;padding:8px 10px;border-radius:var(--radius-sm);background:var(--cat-modify-bg);color:var(--cat-modify);font-size:12px;font-weight:600;">
            Warning: the saved output PDF will be unlocked (password protection will not be preserved).
          </p>
          <form id="pdf-pw-form">
            <div class="form-field">
              <label for="pdf-pw-input">PDF Password (leave blank if only permissions-restricted)</label>
              <input class="form-input" id="pdf-pw-input" type="password" placeholder="Enter PDF password" autocomplete="off" />
            </div>
            <p id="pdf-pw-error" role="alert" class="hidden" style="margin:8px 0 0;padding:7px 10px;border-radius:var(--radius-sm);background:var(--danger-soft);color:var(--danger);font-size:12.5px;font-weight:600;"></p>
            <div class="action-bar" style="margin-top:12px;padding-top:10px;">
              <button type="button" class="btn btn-secondary" id="pdf-pw-cancel">Cancel</button>
              <button type="submit" class="btn btn-primary" id="pdf-pw-submit">Unlock &amp; Continue</button>
            </div>
          </form>
        </div>
      </div>
    `;

    const input = modalRoot.querySelector('#pdf-pw-input');
    const errEl = modalRoot.querySelector('#pdf-pw-error');
    const submitBtn = modalRoot.querySelector('#pdf-pw-submit');
    const form = modalRoot.querySelector('#pdf-pw-form');

    const cleanup = () => {
      window.removeEventListener('keydown', onKey);
      modalRoot.innerHTML = '';
    };

    const cancel = () => {
      cleanup();
      const err = new Error(`Password required to open "${filename}".`);
      err.cancelled = true;
      reject(err);
    };

    const onKey = (e) => {
      if (e.key === 'Escape') cancel();
    };
    window.addEventListener('keydown', onKey);

    modalRoot.querySelector('#pdf-pw-close').addEventListener('click', cancel);
    modalRoot.querySelector('#pdf-pw-cancel').addEventListener('click', cancel);

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errEl.classList.add('hidden');
      errEl.textContent = '';
      submitBtn.disabled = true;
      submitBtn.textContent = 'Unlocking…';

      try {
        const fd = new FormData();
        fd.append('file', new Blob([bytes], { type: 'application/pdf' }), filename);
        fd.append('password', input.value);
        const resp = await fetch('/api/decrypt', { method: 'POST', body: fd });
        if (!resp.ok) {
          const data = await resp.json().catch(() => ({}));
          throw new Error(data.error || `Incorrect password or could not unlock PDF (HTTP ${resp.status}).`);
        }
        const decryptedBytes = new Uint8Array(await resp.arrayBuffer());
        // Verify decrypted bytes are readable by pdf-lib without ignoreEncryption
        await PDFDocument.load(decryptedBytes);
        cleanup();
        resolve(decryptedBytes);
      } catch (err) {
        errEl.textContent = err.message || 'Incorrect password. Please try again.';
        errEl.classList.remove('hidden');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Unlock & Continue';
        input.focus();
        input.select();
      }
    });

    setTimeout(() => input.focus(), 20);
  });
}

/**
 * Renders a single PDF page onto a canvas element at a given scale.
 */
export async function renderPageToCanvas(pdfDoc, pageNum, canvas, scale = 1.2) {
  const page = await pdfDoc.getPage(pageNum);
  const viewport = page.getViewport({ scale });
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.floor(viewport.width * dpr);
  canvas.height = Math.floor(viewport.height * dpr);
  canvas.style.width = `${Math.floor(viewport.width)}px`;
  canvas.style.height = `${Math.floor(viewport.height)}px`;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, viewport.width, viewport.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return { width: viewport.width, height: viewport.height, page };
}

/**
 * Renders a compact thumbnail canvas for a page.
 */
export async function renderThumbnailCanvas(pdfDoc, pageNum, targetWidth = 150) {
  const page = await pdfDoc.getPage(pageNum);
  const baseVp = page.getViewport({ scale: 1 });
  const scale = targetWidth / baseVp.width;
  const vp = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.floor(vp.width));
  canvas.height = Math.max(1, Math.floor(vp.height));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  return canvas;
}

/**
 * Parses human-friendly page ranges like "1-3, 5, 8-end" into 1-based unique page numbers.
 */
export function parsePageRanges(input, totalPages) {
  if (!input || !input.trim() || input.trim().toLowerCase() === 'all') {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const result = [];
  const seen = new Set();
  const parts = input.split(',');
  for (const raw of parts) {
    const part = raw.trim().toLowerCase();
    if (!part) continue;
    if (part.includes('-')) {
      const [aStr, bStr] = part.split('-').map((s) => s.trim());
      let start = aStr === '' ? 1 : parseInt(aStr, 10);
      let end = bStr === '' || bStr === 'end' || bStr === 'last' ? totalPages : parseInt(bStr, 10);
      if (isNaN(start) || isNaN(end)) continue;
      start = Math.max(1, Math.min(totalPages, start));
      end = Math.max(1, Math.min(totalPages, end));
      const step = start <= end ? 1 : -1;
      for (let p = start; step > 0 ? p <= end : p >= end; p += step) {
        if (!seen.has(p)) {
          seen.add(p);
          result.push(p);
        }
      }
    } else {
      const p = part === 'end' || part === 'last' ? totalPages : parseInt(part, 10);
      if (!isNaN(p) && p >= 1 && p <= totalPages && !seen.has(p)) {
        seen.add(p);
        result.push(p);
      }
    }
  }
  return result;
}

/**
 * Parses split groups like "1-3, 4-6, 7-end" into an array of page-number arrays.
 */
export function parseSplitGroups(input, totalPages) {
  const groups = [];
  const parts = (input || '').split(',');
  for (const raw of parts) {
    const pages = parsePageRanges(raw, totalPages);
    if (pages.length > 0) groups.push(pages);
  }
  return groups;
}

export const LARGE_FILE_BYTES = 50 * 1024 * 1024; // 50 MB
export const LARGE_PAGE_COUNT = 100; // 100 pages

export function yieldToUi() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Checks whether a PDF (or combined set of PDFs) exceeds our recommended browser
 * memory/speed thresholds (50 MB or 100 pages). If so, prompts the user clearly
 * before starting work and returns false if they cancel.
 */
export function confirmLargeFileIfNeeded({ bytesLength = 0, pageCount = 0, filename = '' } = {}) {
  if (bytesLength <= LARGE_FILE_BYTES && pageCount <= LARGE_PAGE_COUNT) {
    return Promise.resolve(true);
  }
  const modalRoot = document.getElementById('modal-root');
  if (!modalRoot) return Promise.resolve(true);

  const mbVal = bytesLength > 0 ? Math.max(1, Math.round(bytesLength / (1024 * 1024))) : 0;
  let sizeDesc;
  if (mbVal > 0 && pageCount > 0) {
    sizeDesc = `about ${mbVal} MB / ${pageCount} pages`;
  } else if (mbVal > 0) {
    sizeDesc = `about ${mbVal} MB`;
  } else {
    sizeDesc = `${pageCount} pages`;
  }

  return new Promise((resolve) => {
    modalRoot.innerHTML = `
      <div class="modal-backdrop" id="large-file-backdrop">
        <div class="modal-card" id="large-file-modal" role="dialog" aria-modal="true" aria-labelledby="lf-title">
          <div class="modal-header">
            <h3 id="lf-title">Large File Warning</h3>
            <button type="button" class="icon-btn" id="lf-close" aria-label="Close">&times;</button>
          </div>
          ${filename ? `<p style="margin:0 0 8px;font-weight:600;">${escapeHtml(filename)}</p>` : ''}
          <p id="lf-message" style="margin:0 0 16px;color:var(--text-secondary);">
            This file is ${escapeHtml(sizeDesc)}; this tool may be slow or run out of memory. Continue?
          </p>
          <div class="action-bar" style="margin-top:8px;padding-top:12px;">
            <button type="button" class="btn btn-secondary" id="lf-cancel">Cancel</button>
            <button type="button" class="btn btn-primary" id="lf-continue">Continue</button>
          </div>
        </div>
      </div>
    `;

    const done = (ok) => {
      window.removeEventListener('keydown', onKey);
      modalRoot.innerHTML = '';
      resolve(ok);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') done(false);
    };
    window.addEventListener('keydown', onKey);
    modalRoot.querySelector('#lf-close').addEventListener('click', () => done(false));
    modalRoot.querySelector('#lf-cancel').addEventListener('click', () => done(false));
    modalRoot.querySelector('#lf-continue').addEventListener('click', () => done(true));
  });
}

/**
 * Builds a consistent Sejda-style drag-and-drop file picker.
 */
export function createDropzone({
  accept = '.pdf,application/pdf',
  multiple = false,
  title = 'Drop your PDF file here',
  subtitle = 'Processed 100% offline on your PC — no uploads',
  buttonText = 'Choose PDF File',
  compact = false,
  onFiles,
}) {
  const zone = document.createElement('div');
  zone.className = compact ? 'dropzone dropzone-compact' : 'dropzone';
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = accept;
  input.multiple = multiple;
  input.className = 'hidden';

  if (compact) {
    zone.innerHTML = `
      <div>
        <strong>${title}</strong>
        <div style="font-size:12.5px;color:var(--text-muted);">${subtitle}</div>
      </div>
      <button type="button" class="btn btn-secondary btn-sm">${buttonText}</button>
    `;
  } else {
    zone.innerHTML = `
      <div class="dropzone-icon">${ICONS.upload}</div>
      <h2>${title}</h2>
      <p>${subtitle}</p>
      <button type="button" class="btn btn-primary btn-lg">${buttonText}</button>
    `;
  }
  zone.appendChild(input);

  const openPicker = () => input.click();
  zone.addEventListener('click', (e) => {
    if (e.target !== input) openPicker();
  });

  input.addEventListener('change', () => {
    if (input.files && input.files.length > 0) {
      onFiles(Array.from(input.files));
      input.value = '';
    }
  });

  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('drag-over');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('drag-over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    if (e.dataTransfer?.files?.length) {
      const files = Array.from(e.dataTransfer.files);
      onFiles(multiple ? files : [files[0]]);
    }
  });

  return zone;
}

/**
 * Renders the standard Tool Workspace header with breadcrumb and title.
 */
export function renderWorkspaceShell(root, tool, onBack) {
  root.innerHTML = `
    <div class="workspace-header">
      <div class="workspace-title-group">
        <button class="btn btn-secondary btn-sm" id="ws-back-btn">${ICONS.back} All Tools</button>
        <div>
          <h1>${tool.name}</h1>
          <p class="workspace-subtitle">${tool.desc}</p>
        </div>
      </div>
    </div>
    <div id="ws-body"></div>
  `;
  root.querySelector('#ws-back-btn').addEventListener('click', onBack);
  return root.querySelector('#ws-body');
}

/**
 * Renders the Sejda-style Result Banner with Download button + "Continue with another tool" chaining!
 */
export function renderResultBanner(container, { blob, bytes, filename, stats, onChainTool, isPdf = true }) {
  const existing = container.querySelector('.result-banner');
  if (existing) existing.remove();

  const banner = document.createElement('div');
  banner.className = 'result-banner';
  const sizeText = formatBytes(blob.size);
  banner.innerHTML = `
    <div class="result-banner-top">
      <div>
        <div class="result-title">Ready: ${escapeHtml(filename)}</div>
        <p class="result-stats">${escapeHtml(stats || `Output size: ${sizeText}`)}</p>
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-primary btn-lg" id="res-download-btn">${ICONS.download} Download</button>
      </div>
    </div>
    ${isPdf && bytes && onChainTool ? `
      <div class="result-chain">
        <span class="result-chain-label">Continue editing with:</span>
        <button class="btn btn-secondary btn-sm" data-chain="edit">Visual Editor</button>
        <button class="btn btn-secondary btn-sm" data-chain="compress">Compress</button>
        <button class="btn btn-secondary btn-sm" data-chain="protect">Protect</button>
        <button class="btn btn-secondary btn-sm" data-chain="watermark">Watermark</button>
        <button class="btn btn-secondary btn-sm" data-chain="page-numbers">Page Numbers</button>
        <button class="btn btn-secondary btn-sm" data-chain="organize">Organize Pages</button>
        <button class="btn btn-secondary btn-sm" data-chain="split">Split</button>
      </div>
    ` : ''}
  `;

  banner.querySelector('#res-download-btn').addEventListener('click', () => {
    downloadBlob(blob, filename);
    showToast(`Downloaded ${filename}`, 'success');
  });

  if (isPdf && bytes && onChainTool) {
    banner.querySelectorAll('[data-chain]').forEach((btn) => {
      btn.addEventListener('click', () => {
        onChainTool(btn.dataset.chain, { bytes, filename });
      });
    });
  }

  container.appendChild(banner);
  banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function createProgressUI(container, label = 'Processing…', { cancellable = true, onCancel = null } = {}) {
  const existing = container.querySelector('.progress-wrap');
  if (existing) existing.remove();

  const controller = new AbortController();
  const wrap = document.createElement('div');
  wrap.className = 'progress-wrap';
  wrap.innerHTML = `
    <div class="progress-track"><div class="progress-fill" style="width:0%"></div></div>
    <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:6px;">
      <div class="progress-label" style="margin:0;"></div>
      ${cancellable ? '<button type="button" class="btn btn-secondary btn-sm progress-cancel-btn" style="border-color:var(--danger);color:var(--danger);">Cancel</button>' : ''}
    </div>
  `;
  container.appendChild(wrap);

  const fill = wrap.querySelector('.progress-fill');
  const lbl = wrap.querySelector('.progress-label');
  const cancelBtn = wrap.querySelector('.progress-cancel-btn');
  lbl.textContent = label;

  const cancel = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    if (cancelBtn) {
      cancelBtn.disabled = true;
      cancelBtn.textContent = 'Cancelling…';
    }
    lbl.textContent = 'Cancelling…';
    if (typeof onCancel === 'function') onCancel();
  };

  if (cancelBtn) {
    cancelBtn.addEventListener('click', cancel);
  }

  return {
    signal: controller.signal,
    isCancelled() {
      return controller.signal.aborted;
    },
    cancel,
    update(pct, text) {
      fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      if (text !== undefined && !controller.signal.aborted) lbl.textContent = text;
    },
    remove() {
      wrap.remove();
    },
  };
}
