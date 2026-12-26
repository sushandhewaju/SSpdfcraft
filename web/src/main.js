import { CATEGORIES, TOOLS, getToolById } from './tools/catalog.js';
import { ICONS } from './utils/icons.js';
import { fileToUint8Array, showToast, escapeHtml } from './utils/pdfEngine.js';

import { mountEditorTool } from './tools/editorTool.js';
import {
  mountMergeTool,
  mountOrganizeTool,
  mountSplitTool,
  mountExtractTool,
  mountAlternateMixTool,
} from './tools/organizeTools.js';
import {
  mountCompressTool,
  mountRotateTool,
  mountCropTool,
  mountResizeTool,
  mountHeaderFooterTool,
  mountWatermarkTool,
  mountGrayscaleTool,
  mountFlattenTool,
  mountNUpTool,
  mountMetadataTool,
} from './tools/modifyTools.js';
import {
  mountImagesToPdfTool,
  mountHtmlToPdfTool,
  mountPdfToImagesTool,
  mountPdfToTextTool,
  mountExtractImagesTool,
  mountPdfToWordTool,
} from './tools/convertTools.js';
import {
  mountProtectTool,
  mountUnlockTool,
  mountCompareTool,
  mountRepairInspectTool,
} from './tools/securityInspectTools.js';
import { mountOcrTool } from './tools/ocrTool.js';

const mainEl = document.getElementById('main-content');
const megaMenu = document.getElementById('mega-menu');
const allToolsBtn = document.getElementById('all-tools-btn');
const searchInput = document.getElementById('global-search');
const searchResults = document.getElementById('search-results');

let currentToolId = null;
let activeCategoryFilter = 'all';

// Keep SSE heartbeat open so the Windows binary exits cleanly when the window closes
function startHeartbeat() {
  try {
    const es = new EventSource('/api/heartbeat');
    es.onerror = () => { /* will retry if server restarts */ };
  } catch { /* ignore */ }
}

function initTheme() {
  const saved = localStorage.getItem('sspdfcraft_theme') || 'light';
  document.documentElement.dataset.theme = saved;
  document.getElementById('theme-toggle-btn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('sspdfcraft_theme', next);
  });
}

function buildMegaMenu() {
  megaMenu.innerHTML = '';
  for (const cat of CATEGORIES) {
    const col = document.createElement('div');
    const items = TOOLS.filter((t) => t.category === cat.id);
    col.innerHTML = `<div class="mega-col-title">${cat.label}</div><div class="mega-list"></div>`;
    const list = col.querySelector('.mega-list');
    for (const tool of items) {
      const btn = document.createElement('button');
      btn.className = 'mega-item';
      btn.innerHTML = `<span style="color:var(--cat-${tool.category});display:inline-flex;">${ICONS[tool.icon] || ICONS.edit}</span><span>${escapeHtml(tool.name)}</span>`;
      btn.addEventListener('click', () => {
        closeMegaMenu();
        openTool(tool.id);
      });
      list.appendChild(btn);
    }
    megaMenu.appendChild(col);
  }
}

function closeMegaMenu() {
  megaMenu.classList.add('hidden');
  allToolsBtn.setAttribute('aria-expanded', 'false');
}

function initHeaderControls() {
  if (searchInput) {
    searchInput.placeholder = `Search ${TOOLS.length} tools… (Ctrl+K)`;
  }
  document.getElementById('brand-home-btn').addEventListener('click', () => renderHome());

  allToolsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = megaMenu.classList.toggle('hidden');
    allToolsBtn.setAttribute('aria-expanded', String(!isHidden));
  });

  document.addEventListener('click', (e) => {
    if (!megaMenu.contains(e.target) && e.target !== allToolsBtn) closeMegaMenu();
    if (!searchResults.contains(e.target) && e.target !== searchInput) searchResults.classList.add('hidden');
  });

  document.querySelectorAll('.quick-nav [data-tool]').forEach((btn) => {
    btn.addEventListener('click', () => openTool(btn.dataset.tool));
  });

  // Search
  searchInput.addEventListener('input', () => {
    const q = searchInput.value.trim().toLowerCase();
    if (!q) {
      searchResults.classList.add('hidden');
      return;
    }
    const matches = TOOLS.filter((t) =>
      `${t.name} ${t.desc} ${t.keywords}`.toLowerCase().includes(q)
    );
    searchResults.innerHTML = '';
    if (!matches.length) {
      searchResults.innerHTML = `<div style="padding:10px;color:var(--text-muted);font-size:13px;">No matching tools</div>`;
    } else {
      matches.slice(0, 10).forEach((t) => {
        const b = document.createElement('button');
        b.className = 'search-result-item';
        b.innerHTML = `
          <span class="tool-card-icon cat-${t.category}" style="width:32px;height:32px;">${ICONS[t.icon]}</span>
          <span>
            <span class="search-result-title">${escapeHtml(t.name)}</span>
            <span class="search-result-desc">${escapeHtml(t.desc)}</span>
          </span>
        `;
        b.addEventListener('click', () => {
          searchResults.classList.add('hidden');
          searchInput.value = '';
          openTool(t.id);
        });
        searchResults.appendChild(b);
      });
    }
    searchResults.classList.remove('hidden');
  });

  // Ctrl+K focuses search
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    } else if (e.key === 'Escape') {
      closeMegaMenu();
      searchResults.classList.add('hidden');
    }
  });

  // Quit app cleanly
  document.getElementById('quit-app-btn').addEventListener('click', async () => {
    try {
      await fetch('/api/shutdown', { method: 'POST' });
      showToast('SSpdfcraft server stopped. You can close this window.', 'info');
      setTimeout(() => window.close(), 350);
    } catch {
      window.close();
    }
  });
}

function updateActiveNav() {
  document.querySelectorAll('.quick-nav [data-tool]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tool === currentToolId);
  });
}

export function renderHome() {
  currentToolId = null;
  mainEl.classList.remove('editor-full');
  updateActiveNav();

  mainEl.innerHTML = `
    <section class="hero">
      <h1>Every PDF tool you need.<br/>100% offline, no uploads.</h1>
      <p>Edit, sign, merge, split, compress, convert, protect, and compare PDFs locally on your computer — 100% offline, no accounts, no uploads.</p>
      <div class="hero-actions">
        <button class="btn btn-primary btn-lg" id="hero-open-editor">${ICONS.edit} Open Visual PDF Editor</button>
        <button class="btn btn-secondary btn-lg" id="hero-merge">${ICONS.merge} Merge PDFs</button>
        <button class="btn btn-secondary btn-lg" id="hero-compress">${ICONS.compress} Compress PDF</button>
      </div>

      <div class="home-quick-drop" id="home-quick-drop">
        <div class="home-quick-drop-left">
          <div class="home-quick-drop-icon">${ICONS.upload}</div>
          <div>
            <strong style="font-size:15px;display:block;">Drop a PDF anywhere here to jump right in</strong>
            <span style="font-size:13px;color:var(--text-muted);">Opens immediately in the Visual PDF Editor (or pick any tool below)</span>
          </div>
        </div>
        <span class="btn btn-secondary btn-sm">Browse PDF</span>
        <input type="file" id="home-quick-input" accept=".pdf,application/pdf" class="hidden" />
      </div>
    </section>

    <div class="cat-tabs" id="cat-tabs">
      <button class="cat-tab ${activeCategoryFilter === 'all' ? 'active' : ''}" data-cat="all">All Tools (${TOOLS.length})</button>
      ${CATEGORIES.map((c) => `
        <button class="cat-tab ${activeCategoryFilter === c.id ? 'active' : ''}" data-cat="${c.id}">${c.label}</button>
      `).join('')}
    </div>

    <div id="home-sections"></div>
  `;

  mainEl.querySelector('#hero-open-editor').addEventListener('click', () => openTool('edit'));
  mainEl.querySelector('#hero-merge').addEventListener('click', () => openTool('merge'));
  mainEl.querySelector('#hero-compress').addEventListener('click', () => openTool('compress'));

  // Quick drop opens straight in Visual Editor!
  const qDrop = mainEl.querySelector('#home-quick-drop');
  const qInput = mainEl.querySelector('#home-quick-input');
  const openDroppedPdf = async (file) => {
    if (!file) return;
    const bytes = await fileToUint8Array(file);
    openTool('edit', { bytes, filename: file.name });
  };
  qDrop.addEventListener('click', () => qInput.click());
  qInput.addEventListener('change', () => openDroppedPdf(qInput.files?.[0]));
  qDrop.addEventListener('dragover', (e) => { e.preventDefault(); qDrop.classList.add('drag-over'); });
  qDrop.addEventListener('dragleave', () => qDrop.classList.remove('drag-over'));
  qDrop.addEventListener('drop', (e) => {
    e.preventDefault();
    qDrop.classList.remove('drag-over');
    openDroppedPdf(e.dataTransfer?.files?.[0]);
  });

  const sectionsWrap = mainEl.querySelector('#home-sections');
  const renderSections = () => {
    sectionsWrap.innerHTML = '';
    const catsToShow = activeCategoryFilter === 'all'
      ? CATEGORIES
      : CATEGORIES.filter((c) => c.id === activeCategoryFilter);

    for (const cat of catsToShow) {
      const catTools = TOOLS.filter((t) => t.category === cat.id);
      const sec = document.createElement('section');
      sec.className = 'tool-section';
      sec.innerHTML = `
        <div class="tool-section-header">
          <h2 class="tool-section-title">${cat.label}</h2>
          <span class="tool-section-count">${catTools.length} tools</span>
        </div>
        <div class="tool-grid"></div>
      `;
      const grid = sec.querySelector('.tool-grid');
      for (const tool of catTools) {
        const card = document.createElement('button');
        card.className = 'tool-card';
        card.dataset.toolId = tool.id;
        card.innerHTML = `
          <div class="tool-card-icon cat-${tool.category}">${ICONS[tool.icon] || ICONS.edit}</div>
          <div class="tool-card-body">
            <h3>${escapeHtml(tool.name)}</h3>
            <p>${escapeHtml(tool.desc)}</p>
          </div>
        `;
        card.addEventListener('click', () => openTool(tool.id));
        grid.appendChild(card);
      }
      sectionsWrap.appendChild(sec);
    }
  };

  mainEl.querySelectorAll('#cat-tabs .cat-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      activeCategoryFilter = tab.dataset.cat;
      mainEl.querySelectorAll('#cat-tabs .cat-tab').forEach((t) => t.classList.toggle('active', t === tab));
      renderSections();
    });
  });

  renderSections();
}

export function openTool(toolId, initialPdf = null) {
  const tool = getToolById(toolId);
  if (!tool) {
    renderHome();
    return;
  }
  currentToolId = toolId;
  mainEl.classList.remove('editor-full');
  updateActiveNav();
  window.scrollTo({ top: 0 });

  const ctx = {
    tool,
    initialPdf,
    onBack: () => renderHome(),
    onChainTool: (nextToolId, pdfPayload) => openTool(nextToolId, pdfPayload),
  };

  switch (toolId) {
    case 'edit':
      return mountEditorTool(mainEl, { ...ctx, mode: 'edit' });
    case 'sign':
      return mountEditorTool(mainEl, { ...ctx, mode: 'sign' });
    case 'merge':
      return mountMergeTool(mainEl, ctx);
    case 'organize':
      return mountOrganizeTool(mainEl, ctx);
    case 'split':
      return mountSplitTool(mainEl, ctx);
    case 'extract':
      return mountExtractTool(mainEl, ctx);
    case 'alternate-mix':
      return mountAlternateMixTool(mainEl, ctx);
    case 'compress':
      return mountCompressTool(mainEl, ctx);
    case 'rotate':
      return mountRotateTool(mainEl, ctx);
    case 'crop':
      return mountCropTool(mainEl, ctx);
    case 'resize':
      return mountResizeTool(mainEl, ctx);
    case 'header-footer':
      return mountHeaderFooterTool(mainEl, ctx, false);
    case 'page-numbers':
      return mountHeaderFooterTool(mainEl, ctx, true);
    case 'watermark':
      return mountWatermarkTool(mainEl, ctx);
    case 'grayscale':
      return mountGrayscaleTool(mainEl, ctx);
    case 'flatten':
      return mountFlattenTool(mainEl, ctx);
    case 'nup':
      return mountNUpTool(mainEl, ctx);
    case 'metadata':
      return mountMetadataTool(mainEl, ctx);
    case 'images-to-pdf':
      return mountImagesToPdfTool(mainEl, ctx);
    case 'html-to-pdf':
      return mountHtmlToPdfTool(mainEl, ctx);
    case 'pdf-to-images':
      return mountPdfToImagesTool(mainEl, ctx);
    case 'pdf-to-text':
      return mountPdfToTextTool(mainEl, ctx);
    case 'ocr':
      return mountOcrTool(mainEl, ctx);
    case 'extract-images':
      return mountExtractImagesTool(mainEl, ctx);
    case 'pdf-to-word':
      return mountPdfToWordTool(mainEl, ctx);
    case 'protect':
      return mountProtectTool(mainEl, ctx);
    case 'unlock':
      return mountUnlockTool(mainEl, ctx);
    case 'compare':
      return mountCompareTool(mainEl, ctx);
    case 'repair-inspect':
      return mountRepairInspectTool(mainEl, ctx);
    default:
      renderHome();
  }
}

initTheme();
buildMegaMenu();
initHeaderControls();
startHeartbeat();
renderHome();
