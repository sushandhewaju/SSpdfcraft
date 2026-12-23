// Must be the first import so @pdf-lib/fontkit has globalThis.regeneratorRuntime
// available during Indic (Devanagari) syllable shaping.
import './regeneratorPolyfill.js';
import fontkit from '@pdf-lib/fontkit';
import {
  StandardFonts,
  PDFName,
  PDFHexString,
  PDFOperator,
  PDFOperatorNames as Ops,
  PDFNumber,
  asPDFNumber,
} from 'pdf-lib';

import notoSansRegularUrl from '../assets/fonts/NotoSans-Regular.ttf?url';
import notoSansBoldUrl from '../assets/fonts/NotoSans-Bold.ttf?url';
import notoDevRegularUrl from '../assets/fonts/NotoSansDevanagari-Regular.ttf?url';
import notoDevBoldUrl from '../assets/fonts/NotoSansDevanagari-Bold.ttf?url';

const FONT_URLS = {
  regular: {
    latin: notoSansRegularUrl,
    devanagari: notoDevRegularUrl,
  },
  bold: {
    latin: notoSansBoldUrl,
    devanagari: notoDevBoldUrl,
  },
};

const fontBytesCache = new Map();
const fontkitCache = new Map();
const docFontCache = new WeakMap();
const docStdFontCache = new WeakMap();
const pageFontResCache = new WeakMap();
const pageGsCache = new WeakMap();
const registeredDocs = new WeakSet();

async function loadFontBytes(weight, script) {
  const key = `${weight}:${script}`;
  if (fontBytesCache.has(key)) return fontBytesCache.get(key);
  const url = FONT_URLS[weight][script];
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to load bundled font (${key}): HTTP ${resp.status}`);
  }
  const bytes = new Uint8Array(await resp.arrayBuffer());
  fontBytesCache.set(key, bytes);
  return bytes;
}

async function loadFontkitFont(weight, script) {
  const key = `${weight}:${script}`;
  if (fontkitCache.has(key)) return fontkitCache.get(key);
  const bytes = await loadFontBytes(weight, script);
  const fk = fontkit.create(bytes);
  fontkitCache.set(key, fk);
  return fk;
}

export function registerFonts(doc) {
  if (!registeredDocs.has(doc)) {
    doc.registerFontkit(fontkit);
    registeredDocs.add(doc);
  }
}

/**
 * Lazily embeds Noto Sans and Noto Sans Devanagari (with subsetting) on `doc`
 * and caches them for reuse across pages.
 */
export async function getFontSet(doc, { bold = false } = {}) {
  registerFonts(doc);
  const weight = bold ? 'bold' : 'regular';
  let perDoc = docFontCache.get(doc);
  if (!perDoc) {
    perDoc = {};
    docFontCache.set(doc, perDoc);
  }
  if (perDoc[weight]) return perDoc[weight];

  const [latinBytes, devBytes, latinFk, devFk] = await Promise.all([
    loadFontBytes(weight, 'latin'),
    loadFontBytes(weight, 'devanagari'),
    loadFontkitFont(weight, 'latin'),
    loadFontkitFont(weight, 'devanagari'),
  ]);

  const [latinPdf, devPdf, symbolPdf, dingbatsPdf] = await Promise.all([
    doc.embedFont(latinBytes, { subset: true }),
    doc.embedFont(devBytes, { subset: true }),
    doc.embedFont(StandardFonts.Symbol),
    doc.embedFont(StandardFonts.ZapfDingbats),
  ]);

  const set = {
    weight,
    latin: { pdfFont: latinPdf, fkFont: latinFk },
    devanagari: { pdfFont: devPdf, fkFont: devFk },
    symbol: { pdfFont: symbolPdf, isStandard: true },
    dingbats: { pdfFont: dingbatsPdf, isStandard: true },
  };
  perDoc[weight] = set;
  return set;
}

/**
 * Returns true if every character in `str` is printable Latin-1 / whitespace
 * supported natively by PDF Standard 14 WinAnsi fonts.
 */
export function isWinAnsiText(str) {
  return /^[\x09\x0A\x0D\x20-\x7E\xA0-\xFF]*$/.test(String(str ?? ''));
}

/**
 * Lazily embeds a PDF Standard 14 font (used when the editor requests serif,
 * monospace, or italic on pure Latin-1 text) and caches it per document.
 */
export async function getStandardPdfFont(doc, { family = 'Helvetica', bold = false, italic = false } = {}) {
  let cache = docStdFontCache.get(doc);
  if (!cache) {
    cache = new Map();
    docStdFontCache.set(doc, cache);
  }
  const key = `${family}:${bold ? 'B' : ''}${italic ? 'I' : ''}`;
  if (cache.has(key)) return cache.get(key);

  let sf = StandardFonts.Helvetica;
  if (family === 'Times') {
    sf = bold && italic
      ? StandardFonts.TimesRomanBoldItalic
      : bold
      ? StandardFonts.TimesRomanBold
      : italic
      ? StandardFonts.TimesRomanItalic
      : StandardFonts.TimesRoman;
  } else if (family === 'Courier') {
    sf = bold && italic
      ? StandardFonts.CourierBoldOblique
      : bold
      ? StandardFonts.CourierBold
      : italic
      ? StandardFonts.CourierOblique
      : StandardFonts.Courier;
  } else {
    sf = bold && italic
      ? StandardFonts.HelveticaBoldOblique
      : bold
      ? StandardFonts.HelveticaBold
      : italic
      ? StandardFonts.HelveticaOblique
      : StandardFonts.Helvetica;
  }

  const embedded = await doc.embedFont(sf);
  cache.set(key, embedded);
  return embedded;
}

function isDevanagariCodePoint(cp) {
  return (
    (cp >= 0x0900 && cp <= 0x097f) || // Devanagari (incl. । and ॥)
    (cp >= 0xa8e0 && cp <= 0xa8ff) || // Devanagari Extended
    (cp >= 0x1cd0 && cp <= 0x1cff)    // Vedic Extensions
  );
}

function isCombiningOrJoiner(cp) {
  return (
    cp === 0x200c || // ZWNJ
    cp === 0x200d || // ZWJ
    (cp >= 0x0300 && cp <= 0x036f) ||
    (cp >= 0xfe00 && cp <= 0xfe0f)    // Variation selectors
  );
}

function isWhitespace(cp) {
  return cp === 0x20 || cp === 0x09 || cp === 0x0a || cp === 0x0d || cp === 0x00a0;
}

function canEncodeStandard(pdfFont, ch) {
  if (!pdfFont) return false;
  try {
    pdfFont.encodeText(ch);
    return true;
  } catch {
    return false;
  }
}

function isVariationSelector(cp) {
  return cp >= 0xfe00 && cp <= 0xfe0f;
}

/**
 * Splits a string into contiguous script runs so Devanagari uses Noto Sans Devanagari,
 * Latin/common text uses Noto Sans, and arrows/checkmarks/math symbols fall back to
 * Standard 14 Symbol / ZapfDingbats (0 KB bundle cost).
 * Characters unsupported by all fonts are recorded in `missingChars` and omitted from
 * drawn runs so empty box (.notdef) glyphs are never emitted.
 */
function segmentRuns(fontSet, text) {
  const runs = [];
  const missingSet = new Set();
  const missingChars = [];
  let prevScript = 'latin';
  let prevWasOmitted = false;

  for (const ch of text) {
    const cp = ch.codePointAt(0);
    let script = null;

    if (isVariationSelector(cp) && prevWasOmitted) {
      // Drop trailing variation selector belonging to an omitted emoji (e.g. ❤️)
      continue;
    }

    if (isDevanagariCodePoint(cp)) {
      if (fontSet.devanagari.fkFont.hasGlyphForCodePoint(cp)) {
        script = 'devanagari';
      } else if (fontSet.latin.fkFont.hasGlyphForCodePoint(cp)) {
        script = 'latin';
      }
    } else if (isCombiningOrJoiner(cp)) {
      if (cp === 0x200c || cp === 0x200d) {
        script = prevScript === 'devanagari' ? 'devanagari' : 'latin';
      } else if (prevScript === 'devanagari' && fontSet.devanagari.fkFont.hasGlyphForCodePoint(cp)) {
        script = 'devanagari';
      } else if (fontSet.latin.fkFont.hasGlyphForCodePoint(cp)) {
        script = 'latin';
      }
    } else if (isWhitespace(cp)) {
      // Keep spaces in Latin font for consistent spacing on mixed lines.
      script = 'latin';
    } else {
      if (fontSet.latin.fkFont.hasGlyphForCodePoint(cp)) {
        script = 'latin';
      } else if (fontSet.devanagari.fkFont.hasGlyphForCodePoint(cp)) {
        script = 'devanagari';
      } else if (canEncodeStandard(fontSet.symbol?.pdfFont, ch)) {
        script = 'symbol';
      } else if (canEncodeStandard(fontSet.dingbats?.pdfFont, ch)) {
        script = 'dingbats';
      }
    }

    if (!script) {
      if (!isVariationSelector(cp) && !missingSet.has(ch)) {
        missingSet.add(ch);
        missingChars.push(ch);
      }
      prevWasOmitted = true;
      continue;
    }

    prevWasOmitted = false;
    const last = runs[runs.length - 1];
    if (last && last.script === script) {
      last.text += ch;
    } else {
      runs.push({ script, text: ch });
    }
    if (!isWhitespace(cp) && (script === 'latin' || script === 'devanagari')) {
      prevScript = script;
    }
  }

  return { runs, missingChars };
}

/**
 * Shapes a single line of text using fontkit (and Standard 14 metrics for Symbol/ZapfDingbats)
 * and returns exact scaled advances, offsets, glyph runs, total width, drawn text, and any
 * unsupported characters. Used as the single source of truth for measuring, wrapping,
 * alignment, and drawing.
 */
export function shapeTextLine(fontSet, text, fontSize) {
  const { runs: rawRuns, missingChars } = segmentRuns(fontSet, text);
  const runs = [];
  let penX = 0;

  for (const raw of rawRuns) {
    const entry = fontSet[raw.script];
    const runStartX = penX;

    if (entry.isStandard) {
      const runWidth = entry.pdfFont.widthOfTextAtSize(raw.text, fontSize);
      runs.push({
        script: raw.script,
        text: raw.text,
        pdfFont: entry.pdfFont,
        isStandard: true,
        startX: runStartX,
        width: runWidth,
      });
      penX += runWidth;
      continue;
    }

    const fkFont = entry.fkFont;
    const scale = fontSize / fkFont.unitsPerEm;
    const layoutRun = fkFont.layout(raw.text);
    let runWidth = 0;

    for (let i = 0; i < layoutRun.positions.length; i++) {
      if (layoutRun.glyphs[i]?.id === 0) continue;
      const adv = (layoutRun.positions[i].xAdvance || 0) * scale;
      runWidth += adv;
    }

    runs.push({
      script: raw.script,
      text: raw.text,
      pdfFont: entry.pdfFont,
      fkFont,
      scale,
      unitsPerEm: fkFont.unitsPerEm,
      glyphs: layoutRun.glyphs,
      positions: layoutRun.positions,
      startX: runStartX,
      width: runWidth,
    });
    penX += runWidth;
  }

  return {
    text,
    drawnText: rawRuns.map((r) => r.text).join(''),
    fontSize,
    width: penX,
    runs,
    missingChars,
  };
}

/**
 * Measures the exact shaped width of a single line of text.
 */
export function measureShapedText(fontSet, text, fontSize) {
  return shapeTextLine(fontSet, text, fontSize).width;
}

/**
 * Returns any characters in `text` that neither Noto Sans nor Noto Sans Devanagari can render.
 */
export function findUnsupportedChars(fontSet, text) {
  return segmentRuns(fontSet, text).missingChars;
}

/**
 * Wraps text into lines no wider than `maxWidth` using exact shaped advances.
 * Preserves explicit newlines.
 */
export function wrapShapedText(fontSet, text, fontSize, maxWidth) {
  const paragraphs = String(text ?? '').split(/\r?\n/);
  const lines = [];
  const missingSet = new Set();

  for (const para of paragraphs) {
    if (!para) {
      lines.push('');
      continue;
    }
    if (maxWidth <= 0 || measureShapedText(fontSet, para, fontSize) <= maxWidth) {
      const shaped = shapeTextLine(fontSet, para, fontSize);
      shaped.missingChars.forEach((c) => missingSet.add(c));
      lines.push(para);
      continue;
    }

    const words = para.split(/(\s+)/);
    let current = '';
    for (const token of words) {
      if (!token) continue;
      const candidate = current + token;
      if (measureShapedText(fontSet, candidate, fontSize) <= maxWidth) {
        current = candidate;
      } else {
        if (current.trimEnd()) {
          lines.push(current.trimEnd());
          current = token.trimStart();
        } else {
          current = token;
        }
        // Hard-break a single token that exceeds maxWidth
        if (current && measureShapedText(fontSet, current, fontSize) > maxWidth) {
          let chunk = '';
          for (const ch of current) {
            const next = chunk + ch;
            if (chunk && measureShapedText(fontSet, next, fontSize) > maxWidth) {
              lines.push(chunk);
              chunk = ch;
            } else {
              chunk = next;
            }
          }
          current = chunk;
        }
      }
    }
    if (current.trimEnd()) {
      lines.push(current.trimEnd());
    }
  }

  for (const c of findUnsupportedChars(fontSet, String(text ?? ''))) {
    missingSet.add(c);
  }

  return { lines, missingChars: Array.from(missingSet) };
}

function toHexOfMinLength(num, len) {
  return num.toString(16).toUpperCase().padStart(len, '0');
}

/**
 * Encodes a JS string as a UTF-16BE PDF hex string with BOM (FEFF) for /ActualText.
 */
function toUtf16BeHex(str) {
  let hex = 'FEFF';
  for (let i = 0; i < str.length; i++) {
    hex += toHexOfMinLength(str.charCodeAt(i), 4);
  }
  return PDFHexString.of(hex);
}

/**
 * Registers a fontkit glyph with pdf-lib's CustomFontSubsetEmbedder and returns its
 * 4-digit hex subset Glyph ID.
 */
function includeGlyphInEmbedder(pdfFont, glyph) {
  const embedder = pdfFont.embedder;
  if (embedder && embedder.subset && typeof embedder.subset.includeGlyph === 'function') {
    const subsetGlyphId = embedder.subset.includeGlyph(glyph);
    embedder.glyphs[subsetGlyphId - 1] = glyph;
    if (embedder.glyphIdMap) {
      embedder.glyphIdMap.set(glyph.id, subsetGlyphId);
    }
    if (embedder.glyphCache && typeof embedder.glyphCache.invalidate === 'function') {
      embedder.glyphCache.invalidate();
    }
    return toHexOfMinLength(subsetGlyphId, 4);
  }
  return toHexOfMinLength(glyph.id, 4);
}

function getOrCreateFontResourceName(page, pdfFont) {
  let map = pageFontResCache.get(page);
  if (!map) {
    map = new Map();
    pageFontResCache.set(page, map);
  }
  if (map.has(pdfFont)) return map.get(pdfFont);
  const key = page.node.newFontDictionary(pdfFont.name, pdfFont.ref);
  map.set(pdfFont, key);
  return key;
}

function getOrCreateOpacityGState(page, opacity) {
  if (opacity == null || opacity >= 0.999) return null;
  const clamped = Number(Math.max(0, Math.min(1, opacity)).toFixed(4));
  let map = pageGsCache.get(page);
  if (!map) {
    map = new Map();
    pageGsCache.set(page, map);
  }
  if (map.has(clamped)) return map.get(clamped);
  const ctx = page.doc.context;
  const gsDict = ctx.obj({
    Type: 'ExtGState',
    ca: clamped,
    CA: clamped,
  });
  const gsRef = ctx.register(gsDict);
  const key = page.node.newExtGState('GS', gsRef);
  map.set(clamped, key);
  return key;
}

function fmt(n) {
  return PDFNumber.of(Number(n.toFixed(4)));
}

/**
 * Builds PDF operators for shaped text (single or multi-line, mixed Devanagari + Latin +
 * Standard 14 Symbol/ZapfDingbats) using exact fontkit advances, GPOS offsets, and
 * /ActualText marked content. Shared by `drawShapedText` (page streams) and custom
 * AcroForm field appearance streams (`/AP /N`).
 */
export function buildShapedTextOps(doc, fontSet, text, opts = {}) {
  const {
    x = 0,
    y = 0,
    size = 12,
    color = { type: 'RGB', red: 0, green: 0, blue: 0 },
    gsName = null,
    angle = 0,
    align = 'left',
    verticalAlign = 'baseline',
    lineHeight = 1.25,
    maxWidth = null,
    actualText = true,
    resolveFontName = null,
  } = opts;

  const rawText = String(text ?? '');
  let lines;
  const missingSet = new Set();

  if (maxWidth != null && maxWidth > 0) {
    const wrapped = wrapShapedText(fontSet, rawText, size, maxWidth);
    lines = wrapped.lines;
    wrapped.missingChars.forEach((c) => missingSet.add(c));
  } else {
    lines = rawText.split(/\r?\n/);
  }

  const shapedLines = lines.map((line) => {
    const s = shapeTextLine(fontSet, line, size);
    s.missingChars.forEach((c) => missingSet.add(c));
    return s;
  });

  const maxLineWidth = shapedLines.reduce((m, s) => Math.max(m, s.width), 0);
  const lineStep = size * lineHeight;
  const totalHeight = shapedLines.length > 0 ? (shapedLines.length - 1) * lineStep : 0;

  let firstLineY = 0;
  if (verticalAlign === 'middle') {
    firstLineY = totalHeight / 2 - size * 0.34;
  }

  const fontResNames = new Map();
  const fontResources = {};
  let localFontIdx = 1;
  for (const sLine of shapedLines) {
    for (const run of sLine.runs) {
      if (!fontResNames.has(run.pdfFont)) {
        const resName = resolveFontName
          ? resolveFontName(run.pdfFont)
          : PDFName.of(`F${localFontIdx++}`);
        fontResNames.set(run.pdfFont, resName);
        fontResources[resName.decodeText()] = run.pdfFont.ref;
      }
    }
  }

  const rad = (angle * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const r = color?.red ?? 0;
  const g = color?.green ?? 0;
  const b = color?.blue ?? 0;

  const ops = [
    PDFOperator.of(Ops.PushGraphicsState),
    PDFOperator.of(Ops.ConcatTransformationMatrix, [
      fmt(cos),
      fmt(sin),
      fmt(-sin),
      fmt(cos),
      fmt(x),
      fmt(y),
    ]),
  ];

  if (gsName) {
    ops.push(PDFOperator.of(Ops.SetGraphicsStateParams, [gsName]));
  }
  ops.push(PDFOperator.of(Ops.NonStrokingColorRgb, [fmt(r), fmt(g), fmt(b)]));

  for (let li = 0; li < shapedLines.length; li++) {
    const sLine = shapedLines[li];
    if (!sLine.drawnText || sLine.runs.length === 0) continue;

    let startX = 0;
    if (align === 'center') {
      startX = -sLine.width / 2;
    } else if (align === 'right') {
      startX = -sLine.width;
    }
    const lineY = firstLineY - li * lineStep;

    if (actualText) {
      const propDict = doc.context.obj({
        ActualText: toUtf16BeHex(sLine.drawnText),
      });
      ops.push(PDFOperator.of(Ops.BeginMarkedContentSequence, [PDFName.of('Span'), propDict]));
    }

    ops.push(PDFOperator.of(Ops.BeginText));

    let currentFontRes = null;
    let penX = startX;
    let penY = lineY;

    for (const run of sLine.runs) {
      const fontRes = fontResNames.get(run.pdfFont);
      if (currentFontRes !== fontRes) {
        ops.push(PDFOperator.of(Ops.SetFontAndSize, [fontRes, asPDFNumber(size)]));
        currentFontRes = fontRes;
      }

      if (run.isStandard) {
        ops.push(
          PDFOperator.of(Ops.SetTextMatrix, [
            fmt(1),
            fmt(0),
            fmt(0),
            fmt(1),
            fmt(penX),
            fmt(penY),
          ])
        );
        ops.push(PDFOperator.of(Ops.ShowText, [run.pdfFont.encodeText(run.text)]));
        penX += run.width;
        continue;
      }

      // Items inside TJ buffer: alternating hex strings and numeric adjustments (in 1/1000 em)
      let tjParts = [];
      let currentHex = '';
      let hasAdjustments = false;
      let bufferStartX = penX;
      let bufferStartY = penY;
      let needsTm = true;

      const flushBuffer = () => {
        if (currentHex) {
          tjParts.push(PDFHexString.of(currentHex));
          currentHex = '';
        }
        if (tjParts.length === 0) return;
        if (needsTm) {
          ops.push(
            PDFOperator.of(Ops.SetTextMatrix, [
              fmt(1),
              fmt(0),
              fmt(0),
              fmt(1),
              fmt(bufferStartX),
              fmt(bufferStartY),
            ])
          );
        }
        if (!hasAdjustments && tjParts.length === 1) {
          ops.push(PDFOperator.of(Ops.ShowText, [tjParts[0]]));
        } else {
          ops.push(PDFOperator.of(Ops.ShowTextAdjusted, [doc.context.obj(tjParts)]));
        }
        tjParts = [];
        hasAdjustments = false;
        needsTm = false;
      };

      const upm = run.unitsPerEm || 1000;

      for (let i = 0; i < run.glyphs.length; i++) {
        const glyph = run.glyphs[i];
        if (!glyph || glyph.id === 0) continue;
        const pos = run.positions[i];
        const hexGid = includeGlyphInEmbedder(run.pdfFont, glyph);

        const xOff = (pos.xOffset || 0) * run.scale;
        const yOff = (pos.yOffset || 0) * run.scale;
        const rawAdv = pos.xAdvance || 0;
        const xAdv = rawAdv * run.scale;
        const yAdv = (pos.yAdvance || 0) * run.scale;

        if (xOff !== 0 || yOff !== 0) {
          flushBuffer();
          ops.push(
            PDFOperator.of(Ops.SetTextMatrix, [
              fmt(1),
              fmt(0),
              fmt(0),
              fmt(1),
              fmt(penX + xOff),
              fmt(penY + yOff),
            ])
          );
          ops.push(PDFOperator.of(Ops.ShowText, [PDFHexString.of(hexGid)]));
          needsTm = true;
        } else {
          if (tjParts.length === 0 && !currentHex) {
            bufferStartX = penX;
            bufferStartY = penY;
          }
          currentHex += hexGid;

          const defaultAdv = typeof glyph.advanceWidth === 'number' ? glyph.advanceWidth : rawAdv;
          const deltaUnits = rawAdv - defaultAdv;
          if (Math.abs(deltaUnits) > 0.01) {
            tjParts.push(PDFHexString.of(currentHex));
            currentHex = '';
            // PDF TJ numbers subtract from horizontal coordinate in thousandths of text space
            const tjNum = -((deltaUnits * 1000) / upm);
            tjParts.push(fmt(tjNum));
            hasAdjustments = true;
          }
        }

        penX += xAdv;
        penY += yAdv;
      }

      flushBuffer();
    }

    ops.push(PDFOperator.of(Ops.EndText));

    if (actualText) {
      ops.push(PDFOperator.of(Ops.EndMarkedContent));
    }
  }

  ops.push(PDFOperator.of(Ops.PopGraphicsState));

  return {
    ops,
    fontResources,
    width: maxLineWidth,
    lines: shapedLines.length,
    missingChars: Array.from(missingSet),
  };
}

/**
 * Draws shaped text (single or multi-line, mixed Devanagari + Latin) using exact
 * fontkit glyph advances (including kerning via TJ) AND GPOS xOffset/yOffset
 * positioning, wrapped in PDF /ActualText marked content so logical Unicode text
 * is preserved on copy/extract.
 *
 * Rotation (`angle`, degrees) rotates around `(x, y)`.
 */
export function drawShapedText(page, fontSet, text, opts = {}) {
  const gsName = getOrCreateOpacityGState(page, opts.opacity ?? 1);
  const res = buildShapedTextOps(page.doc, fontSet, text, {
    ...opts,
    gsName,
    resolveFontName: (pdfFont) => getOrCreateFontResourceName(page, pdfFont),
  });
  page.pushOperators(...res.ops);
  return {
    width: res.width,
    lines: res.lines,
    missingChars: res.missingChars,
  };
}

/**
 * Shows a warning toast when unsupported characters were omitted.
 * Never drops characters silently.
 */
export function warnUnsupportedChars(missingChars, showToastFn) {
  if (!missingChars || missingChars.length === 0 || typeof showToastFn !== 'function') return;
  const unique = Array.from(new Set(missingChars));
  const preview = unique.slice(0, 8).join(' ');
  const suffix = unique.length > 8 ? ` (+${unique.length - 8} more)` : '';
  showToastFn(
    `Some characters are not supported by the bundled fonts and were omitted: ${preview}${suffix}`,
    'warning'
  );
}
