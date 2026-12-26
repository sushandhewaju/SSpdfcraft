# SSpdfcraft

**SSpdfcraft** is a fast, 100% offline desktop PDF editor & toolkit inspired by Sejda PDF — built as a **single portable Windows `.exe`** with **zero limits** (no hourly task caps, no file-size limits, no page limits, no watermarks, and no cloud uploads).

## Download & Run on Windows

1. Go to **[GitHub Releases](https://github.com/sushandhewaju/SSpdfcraft/releases/latest)** and download **`SSpdfcraft.exe`** (and optionally **`SSpdfcraft.exe.sha256`**) from the **Assets** section.
2. *(Optional)* Verify the SHA-256 checksum on Windows before running:

   ```powershell
   # PowerShell — compare the Hash output with the value in SSpdfcraft.exe.sha256
   Get-FileHash .\SSpdfcraft.exe -Algorithm SHA256
   ```

   Or in Command Prompt (`cmd.exe`):

   ```cmd
   certutil -hashfile SSpdfcraft.exe SHA256
   ```

3. Double-click **`SSpdfcraft.exe`** — no installation, no Python, no Node.js, and no internet connection required.
4. SSpdfcraft starts a private local server on `127.0.0.1` and opens in a clean standalone desktop app window (using Microsoft Edge/Chrome App Mode, with automatic fallback to your default browser). Closing the window cleanly shuts down the background process.

> **Note for Windows SmartScreen:** Because `SSpdfcraft.exe` is an unsigned open-source binary, Windows Defender SmartScreen may warn on first run. Click **More info → Run anyway** (or build from source using `build.sh`).

## Included Tools (28 Unlimited PDF Tools)

### Edit & Sign
- **Visual PDF Editor** — Add/style text, whiteout/redact existing content, highlight, freehand draw, shapes (rectangle, ellipse, line, arrow), insert PNG/JPG images, stamps (`APPROVED`, `CONFIDENTIAL`, `DRAFT`, `PAID`, `✓`, `✗`, dates), undo/redo, and fill detected AcroForm fields.
- **Fill & Sign PDF** — Draw, type (4 script styles), or upload reusable signatures & initials (saved locally for reuse) and place/resize them anywhere.

### Merge & Organize
- **Merge PDF** — Combine unlimited PDFs, drag-and-drop to reorder, with optional blank separator pages.
- **Organize & Delete Pages** — Visual thumbnail grid to drag-reorder, rotate individual pages, duplicate pages, insert blank pages, reverse order, or delete pages.
- **Split PDF** — Split visually using scissors between thumbnails, split every `N` pages, or split by custom ranges into a ZIP archive.
- **Extract Pages** — Click thumbnails or type ranges (`1, 3, 5-8`) and export into one PDF or separate PDFs.
- **Alternate & Mix Pages** — Interleave odd and even scanned PDFs (with reverse-order toggle for duplex scans).

### Optimize & Modify
- **Compress PDF** — Lossless structural optimization (via Go `pdfcpu`) or adjustable image-quality compression (Balanced / Strong / Extreme / Custom DPI & JPEG quality) with live savings stats.
- **Rotate PDF** — Rotate all, odd, even, or individual pages 90°/180°/270°.
- **Crop PDF** — Interactive draggable crop box overlaid directly on the live page preview.
- **Resize & Margins** — Scale pages to A4, Letter, Legal, A3, A5 or add custom margins.
- **Header & Footer / Bates Numbering** — Dynamic `{page}`, `{total}`, `{bates}`, `{filename}`, `{date}` across all 6 slots.
- **Page Numbers** — Quick numbering in any corner/center with starting number and cover-page skip.
- **Watermark PDF** — Text or logo image watermarks with custom opacity, rotation, color, and tiled grid mode.
- **Grayscale PDF** — Convert color PDFs to crisp black-and-white grayscale.
- **Flatten PDF** — Lock form fields or bake entire pages into static non-editable PDFs.
- **N-Up (Pages per Sheet)** — Arrange 2, 4, 6, 9, or 16 pages per sheet via Go `pdfcpu`.
- **Edit Metadata** — Edit or strip Title, Author, Subject, Keywords, Creator, and Producer.

### Convert
- **Images to PDF** — Convert unlimited JPG, PNG, WebP, GIF, or BMP images into a PDF.
- **HTML / Markdown / Text to PDF** — Convert `.md`, `.txt`, or `.html` into a clean multi-page PDF.
- **PDF to Images (JPG / PNG)** — Render pages at 100–300 DPI individually or as a ZIP.
- **PDF to Text** — Extract clean reading-order text page-by-page with `.txt` / `.md` export.
- **Extract Embedded Images** — Pull original embedded photos & graphics out of a PDF via Go `pdfcpu`.
- **PDF to Word (`.docx`)** — Convert PDF text & page structure into an editable Microsoft Word `.docx` document.

### Security & Inspect
- **Protect / Encrypt PDF** — AES-256 encryption with User/Owner passwords and print/copy/modify permission controls.
- **Unlock / Decrypt PDF** — Permanently remove password protection and restrictions.
- **Compare PDFs** — Visual pixel-diff overlay (changed regions highlighted in red) + line-by-line text diff.
- **Inspect & Repair PDF** — Validate PDF structure, inspect fonts/sizes/metadata, and rebuild damaged cross-reference tables.

### Seamless Workflow Chaining
After running any tool, click any button in **"Continue editing with…"** (e.g., *Visual Editor → Compress → Watermark → Protect*) to pass the PDF straight into the next tool in memory without re-uploading.

## Building from Source

Requirements: Go 1.26+ and Node.js 20+.

```bash
./build.sh
```

Or run locally in development:

```bash
cd web && npm install && npm run build
cd .. && go run .
```

Optional CLI flags:
- `--version` — Print the SSpdfcraft version and exit
- `--port 8787` — Bind to a fixed localhost port instead of auto-picking a free port
- `--no-open` — Start the server without auto-opening a window
- `--no-autoshutdown` — Keep the server running after closing the window
