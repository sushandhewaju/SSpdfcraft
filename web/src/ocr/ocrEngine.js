import { createWorker, OEM } from 'tesseract.js';
import {
  StandardFonts,
  pushGraphicsState,
  popGraphicsState,
  beginText,
  endText,
  setFontAndSize,
  setTextMatrix,
  setTextRenderingMode,
  TextRenderingMode,
  showText,
} from 'pdf-lib';
import { loadPdfJs } from '../utils/pdfEngine.js';
import { DEFAULT_OCR_LANGUAGE, getOcrLanguage } from './languages.js';

const MIN_EXISTING_TEXT_CHARS = 5;
const MAX_CANVAS_DIM = 4096;

/**
 * Resolves local, 100% offline URLs for tesseract.js worker, WASM core, and tessdata.
 */
export function getLocalOcrPaths() {
  const base = new URL('./', window.location.href).href;
  return {
    workerPath: new URL('ocr/worker.min.js', base).href,
    corePath: new URL('ocr/tesseract-core-simd-lstm.js', base).href,
    langPath: new URL('ocr/tessdata', base).href,
  };
}

/**
 * Sanitizes OCR text for WinAnsi (StandardFonts.Helvetica) so pdf-lib never throws
 * on stray Unicode symbols produced by OCR.
 */
function sanitizeForWinAnsi(str, font) {
  if (!str) return '';
  let s = str
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\uFB01/g, 'fi')
    .replace(/\uFB02/g, 'fl')
    .replace(/\u00A0/g, ' ')
    .trim();
  if (!s) return '';
  try {
    font.encodeText(s);
    return s;
  } catch {
    // Strip characters outside WinAnsi safely via NFKD + per-char test
    const normalized = s.normalize('NFKD');
    let out = '';
    for (const ch of normalized) {
      try {
        font.encodeText(ch);
        out += ch;
      } catch {
        // skip unencodable glyph
      }
    }
    return out.trim();
  }
}

/**
 * Checks whether a pdf.js page already contains meaningful selectable text.
 */
async function pageHasSelectableText(pdfPage) {
  const textContent = await pdfPage.getTextContent();
  let charCount = 0;
  for (const item of textContent.items || []) {
    if (typeof item.str === 'string') {
      const cleaned = item.str.replace(/\s+/g, '');
      charCount += cleaned.length;
      if (charCount >= MIN_EXISTING_TEXT_CHARS) return true;
    }
  }
  return false;
}

/**
 * Renders a pdf.js page to a PNG Blob at the requested DPI and frees the canvas immediately.
 */
async function renderPageForOcr(pdfPage, dpi = 200) {
  let scale = dpi / 72;
  const baseVp = pdfPage.getViewport({ scale: 1 });
  const maxSide = Math.max(baseVp.width, baseVp.height);
  if (maxSide * scale > MAX_CANVAS_DIM) {
    scale = MAX_CANVAS_DIM / maxSide;
  }
  const viewport = pdfPage.getViewport({ scale });
  const width = Math.max(1, Math.round(viewport.width));
  const height = Math.max(1, Math.round(viewport.height));

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  await pdfPage.render({ canvasContext: ctx, viewport }).promise;

  const blob = await new Promise((resolve, reject) => {
    canvas.toBlob((b) => {
      if (b) resolve(b);
      else reject(new Error('Failed to rasterize PDF page for OCR.'));
    }, 'image/png');
  });

  // Release backing store immediately to keep peak RAM low on large PDFs
  canvas.width = 0;
  canvas.height = 0;

  return { blob, viewport };
}

/**
 * Extracts line-grouped words with bounding boxes from tesseract.js v7 blocks output.
 */
function extractLinesFromBlocks(blocks) {
  const lines = [];
  if (!Array.isArray(blocks)) return lines;
  for (const block of blocks) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const words = [];
        for (const w of line.words || []) {
          const text = (w.text || '').trim();
          if (!text || !w.bbox) continue;
          const { x0, y0, x1, y1 } = w.bbox;
          if (x1 <= x0 || y1 <= y0) continue;
          words.push({ text, bbox: { x0, y0, x1, y1 } });
        }
        if (words.length > 0) {
          lines.push(words);
        }
      }
    }
  }
  return lines;
}

/**
 * Appends an invisible selectable text layer (PDF render mode 3 Tr) to a pdf-lib page,
 * positioned and horizontally scaled to each OCR word's bounding box, leaving the
 * page's original images and content streams untouched.
 */
function addInvisibleTextLayer(pdfLibPage, font, viewport, lines) {
  const entries = [];

  for (const lineWords of lines) {
    for (let i = 0; i < lineWords.length; i++) {
      const w = lineWords[i];
      const safeText = sanitizeForWinAnsi(w.text, font);
      if (!safeText) continue;

      const { x0, y0, x1, y1 } = w.bbox;
      const bl = viewport.convertToPdfPoint(x0, y1);
      const br = viewport.convertToPdfPoint(x1, y1);
      const tl = viewport.convertToPdfPoint(x0, y0);

      const vx = br[0] - bl[0];
      const vy = br[1] - bl[1];
      const boxW = Math.hypot(vx, vy);

      const ux = tl[0] - bl[0];
      const uy = tl[1] - bl[1];
      const boxH = Math.hypot(ux, uy);

      if (boxW < 0.5 || boxH < 0.5) continue;

      const fontSize = Math.max(1, boxH * 0.9);
      const naturalW = font.widthOfTextAtSize(safeText, fontSize);
      if (!naturalW || naturalW <= 0) continue;

      const hScale = Math.max(0.25, Math.min(4.0, boxW / naturalW));
      const rx = vx / boxW;
      const ry = vy / boxW;
      const tx = ux / boxH;
      const ty = uy / boxH;

      // Place baseline slightly above bottom of bbox to account for descenders
      const originX = bl[0] + ux * 0.15;
      const originY = bl[1] + uy * 0.15;

      const emitText = i < lineWords.length - 1 ? `${safeText} ` : safeText;
      const encoded = font.encodeText(emitText);

      entries.push({
        fontSize,
        tm: setTextMatrix(rx * hScale, ry * hScale, tx, ty, originX, originY),
        show: showText(encoded),
      });
    }
  }

  if (entries.length === 0) return 0;

  const fontKey = pdfLibPage.node.newFontDictionary('F_OCR', font.ref);

  const finalOps = [
    pushGraphicsState(),
    beginText(),
    setTextRenderingMode(TextRenderingMode.Invisible),
  ];
  for (const entry of entries) {
    finalOps.push(setFontAndSize(fontKey, entry.fontSize), entry.tm, entry.show);
  }
  finalOps.push(endText(), popGraphicsState());

  // Wrap existing content streams in q/Q so any non-identity CTM left by the
  // original page does not distort our text matrix, without modifying page images.
  if (typeof pdfLibPage.node.wrapContentStreams === 'function') {
    pdfLibPage.node.wrapContentStreams(
      pdfLibPage.doc.context.register(pdfLibPage.doc.context.stream('q\n')),
      pdfLibPage.doc.context.register(pdfLibPage.doc.context.stream('\nQ'))
    );
  }
  pdfLibPage.pushOperators(...finalOps);
  return entries.length;
}

function makeAbortError() {
  const err = new Error('OCR cancelled by user.');
  err.name = 'AbortError';
  return err;
}

function yieldToEventLoop() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Runs offline OCR on a PDF and returns a new PDF with an invisible selectable text layer.
 *
 * @param {object} params
 * @param {Uint8Array} params.bytes - Unlocked PDF bytes.
 * @param {import('pdf-lib').PDFDocument} params.pdfDoc - Loaded pdf-lib document.
 * @param {string} [params.lang='eng'] - Language code from OCR_LANGUAGES.
 * @param {number} [params.dpi=200] - Rasterization DPI for OCR recognition.
 * @param {number} [params.workerCount=2] - Number of parallel Web Workers.
 * @param {boolean} [params.skipExistingText=true] - Skip pages that already have selectable text.
 * @param {AbortSignal} [params.signal] - Optional AbortSignal for cancellation.
 * @param {(info: object) => void} [params.onProgress] - Progress callback.
 */
export async function runOcrOnPdf({
  bytes,
  pdfDoc,
  lang = DEFAULT_OCR_LANGUAGE,
  dpi = 200,
  workerCount = 2,
  skipExistingText = true,
  signal,
  onProgress,
}) {
  const startedAt = performance.now();
  const langConfig = getOcrLanguage(lang);
  const emit = (info) => {
    if (onProgress) onProgress(info);
  };

  if (signal?.aborted) throw makeAbortError();

  emit({
    phase: 'inspect',
    percent: 2,
    completed: 0,
    total: 0,
    message: 'Inspecting pages for existing text…',
  });

  const pdfJsDoc = await loadPdfJs(bytes);
  const totalPages = pdfJsDoc.numPages;
  const skippedPages = [];
  const pagesToOcr = [];

  try {
    for (let pageNum = 1; pageNum <= totalPages; pageNum++) {
      if (signal?.aborted) throw makeAbortError();
      const page = await pdfJsDoc.getPage(pageNum);
      const hasText = skipExistingText ? await pageHasSelectableText(page) : false;
      page.cleanup();
      if (hasText) {
        skippedPages.push(pageNum);
      } else {
        pagesToOcr.push(pageNum);
      }
      if (pageNum % 10 === 0) await yieldToEventLoop();
    }

    if (pagesToOcr.length === 0) {
      const outBytes = await pdfDoc.save();
      const elapsedMs = performance.now() - startedAt;
      emit({
        phase: 'done',
        percent: 100,
        completed: totalPages,
        total: totalPages,
        message: `All ${totalPages} page${totalPages === 1 ? '' : 's'} already contain selectable text — nothing to OCR.`,
      });
      return {
        bytes: outBytes,
        totalPages,
        ocrPages: [],
        skippedPages,
        blankPages: [],
        wordCount: 0,
        elapsedMs,
        secondsPerPage: 0,
      };
    }

    const actualWorkers = Math.max(1, Math.min(workerCount, pagesToOcr.length));
    const paths = getLocalOcrPaths();

    emit({
      phase: 'init',
      percent: 5,
      completed: 0,
      total: pagesToOcr.length,
      message: `Starting ${actualWorkers} offline OCR worker${actualWorkers === 1 ? '' : 's'} (${langConfig.label})…`,
    });

    const workers = [];
    const terminateAllWorkers = async () => {
      await Promise.allSettled(workers.map((w) => w.terminate()));
      workers.length = 0;
    };

    const onAbort = () => {
      void terminateAllWorkers();
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    try {
      // Initialize workers in parallel
      const created = await Promise.all(
        Array.from({ length: actualWorkers }, () =>
          createWorker(langConfig.code, OEM.LSTM_ONLY, {
            workerPath: paths.workerPath,
            corePath: paths.corePath,
            langPath: paths.langPath,
            workerBlobURL: false,
            gzip: true,
            logger: () => {},
          })
        )
      );
      workers.push(...created);

      if (signal?.aborted) throw makeAbortError();

      const ocrStartedAt = performance.now();
      const pageResults = new Map();
      const ocrPages = [];
      const blankPages = [];
      let nextIdx = 0;
      let completedCount = 0;

      // Serialize pdf.js rendering lightly so we don't hold multiple huge canvases at once,
      // while letting the 2 Tesseract workers run recognition in parallel!
      let renderChain = Promise.resolve();
      const renderQueued = (pageNum) => {
        const job = renderChain.then(async () => {
          if (signal?.aborted) throw makeAbortError();
          const pdfPage = await pdfJsDoc.getPage(pageNum);
          try {
            return await renderPageForOcr(pdfPage, dpi);
          } finally {
            pdfPage.cleanup();
          }
        });
        renderChain = job.catch(() => {});
        return job;
      };

      const runWorkerLoop = async (worker) => {
        while (true) {
          if (signal?.aborted) throw makeAbortError();
          const idx = nextIdx++;
          if (idx >= pagesToOcr.length) break;
          const pageNum = pagesToOcr[idx];

          const { blob, viewport } = await renderQueued(pageNum);
          if (signal?.aborted) throw makeAbortError();

          const { data } = await worker.recognize(blob, {}, { blocks: true });
          if (signal?.aborted) throw makeAbortError();

          const lines = extractLinesFromBlocks(data?.blocks);
          pageResults.set(pageNum, { viewport, lines });
          if (lines.length === 0) {
            blankPages.push(pageNum);
          } else {
            ocrPages.push(pageNum);
          }

          completedCount++;
          const pct = Math.round(8 + (completedCount / pagesToOcr.length) * 84);
          emit({
            phase: 'ocr',
            percent: pct,
            completed: completedCount,
            total: pagesToOcr.length,
            pageNum,
            skippedCount: skippedPages.length,
            message: `OCR page ${completedCount} of ${pagesToOcr.length} (PDF page ${pageNum})${skippedPages.length ? ` · ${skippedPages.length} skipped` : ''}…`,
          });

          await yieldToEventLoop();
        }
      };

      await Promise.all(workers.map((w) => runWorkerLoop(w)));

      if (signal?.aborted) throw makeAbortError();

      emit({
        phase: 'embed',
        percent: 94,
        completed: pagesToOcr.length,
        total: pagesToOcr.length,
        message: 'Embedding invisible selectable text layer…',
      });

      const pages = pdfDoc.getPages();
      let wordCount = 0;
      let font = null;

      for (const pageNum of pagesToOcr) {
        const res = pageResults.get(pageNum);
        if (!res || res.lines.length === 0) continue;
        if (!font) {
          font = await pdfDoc.embedFont(StandardFonts.Helvetica);
        }
        const pdfLibPage = pages[pageNum - 1];
        wordCount += addInvisibleTextLayer(pdfLibPage, font, res.viewport, res.lines);
      }

      const outBytes = await pdfDoc.save();
      const ocrElapsedMs = performance.now() - ocrStartedAt;
      const totalElapsedMs = performance.now() - startedAt;
      const secondsPerPage = pagesToOcr.length > 0 ? ocrElapsedMs / 1000 / pagesToOcr.length : 0;

      ocrPages.sort((a, b) => a - b);
      blankPages.sort((a, b) => a - b);

      emit({
        phase: 'done',
        percent: 100,
        completed: pagesToOcr.length,
        total: pagesToOcr.length,
        message: 'OCR complete.',
      });

      return {
        bytes: outBytes,
        totalPages,
        ocrPages,
        skippedPages,
        blankPages,
        wordCount,
        elapsedMs: totalElapsedMs,
        ocrElapsedMs,
        secondsPerPage,
      };
    } finally {
      signal?.removeEventListener('abort', onAbort);
      await terminateAllWorkers();
    }
  } finally {
    await pdfJsDoc.destroy().catch(() => {});
  }
}
