import { test, expect } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import JSZip from 'jszip';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

function makeSolidPng(width, height, [r, g, b]) {
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter type 0
    for (let x = 0; x < width; x++) {
      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = 255;
    }
  }

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function readPngDimensions(buf) {
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test('extract images reports real width x height (not 0x0) and exports valid image archive', async ({ page }) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sspdfcraft-extimg-'));
  const inputPdf = path.join(tmpDir, 'with-image.pdf');
  const outZip = path.join(tmpDir, 'extracted-images.zip');

  try {
    const doc = await PDFDocument.create();
    const pngBytes = makeSolidPng(64, 40, [15, 118, 110]);
    const embedded = await doc.embedPng(pngBytes);
    const pg = doc.addPage([400, 400]);
    pg.drawImage(embedded, { x: 40, y: 200, width: 128, height: 80 });
    await fs.writeFile(inputPdf, await doc.save());

    await page.goto('/');
    await page.locator('[data-tool-id="extract-images"]').click();
    await page.locator('#ei-drop input[type="file"]').setInputFiles(inputPdf);

    const card = page.locator('#ei-grid .thumb-card');
    await expect(card).toHaveCount(1);
    await expect(card).toContainText('64×40');
    await expect(card).not.toContainText('0×0');

    // Download ZIP archive, reopen output ZIP, and verify extracted PNG contents & dimensions
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.locator('#ei-zip').click(),
    ]);
    await download.saveAs(outZip);

    const zipBytes = await fs.readFile(outZip);
    const zip = await JSZip.loadAsync(zipBytes);
    const fileNames = Object.keys(zip.files);
    expect(fileNames).toHaveLength(1);

    const imgBuf = await zip.files[fileNames[0]].async('nodebuffer');
    const dims = readPngDimensions(imgBuf);
    expect(dims).toEqual({ width: 64, height: 40 });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
