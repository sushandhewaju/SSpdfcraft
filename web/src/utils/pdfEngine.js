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

/**
 * Builds a consistent Sejda-style drag-and-drop file picker.
 */
export function createDropzone({
  accept = '.pdf,application/pdf',
  multiple = false,
  title = 'Drop your PDF file here',
  subtitle = 'No file size or page limits — processed 100% locally on your PC',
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

export function createProgressUI(container, label = 'Processing…') {
  let wrap = container.querySelector('.progress-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'progress-wrap';
    wrap.innerHTML = `
      <div class="progress-track"><div class="progress-fill" style="width:0%"></div></div>
      <div class="progress-label"></div>
    `;
    container.appendChild(wrap);
  }
  const fill = wrap.querySelector('.progress-fill');
  const lbl = wrap.querySelector('.progress-label');
  lbl.textContent = label;
  return {
    update(pct, text) {
      fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      if (text !== undefined) lbl.textContent = text;
    },
    remove() {
      wrap.remove();
    },
  };
}
