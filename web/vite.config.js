import { defineConfig } from 'vite';
import { resolve, join } from 'path';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  copyFileSync,
  existsSync,
} from 'fs';
import { gzipSync } from 'zlib';

function bundleOcrAssetsPlugin() {
  const workerSrc = resolve(__dirname, 'node_modules/tesseract.js/dist/worker.min.js');
  const coreJsSrc = resolve(__dirname, 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.js');
  const coreWasmSrc = resolve(__dirname, 'node_modules/tesseract.js-core/tesseract-core-simd-lstm.wasm');
  const tessdataSrcDir = resolve(__dirname, 'src/assets/ocr');

  return {
    name: 'bundle-ocr-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const urlPath = (req.url || '').split('?')[0];
        if (urlPath === '/ocr/worker.min.js') {
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.end(readFileSync(workerSrc));
          return;
        }
        if (urlPath === '/ocr/tesseract-core-simd-lstm.js') {
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.end(readFileSync(coreJsSrc));
          return;
        }
        if (urlPath === '/ocr/tesseract-core-simd-lstm.wasm') {
          res.setHeader('Content-Type', 'application/wasm');
          res.end(readFileSync(coreWasmSrc));
          return;
        }
        if (urlPath.startsWith('/ocr/tessdata/')) {
          const name = urlPath.slice('/ocr/tessdata/'.length);
          if (/^[a-z0-9_-]+\.traineddata\.gz$/i.test(name)) {
            const p = join(tessdataSrcDir, name);
            if (existsSync(p)) {
              res.setHeader('Content-Type', 'application/octet-stream');
              res.end(readFileSync(p));
              return;
            }
          }
        }
        next();
      });
    },
    closeBundle() {
      const outOcrDir = resolve(__dirname, 'dist/ocr');
      const outTessDir = join(outOcrDir, 'tessdata');
      mkdirSync(outTessDir, { recursive: true });

      const writeGz = (src, destName) => {
        const gz = gzipSync(readFileSync(src), { level: 9 });
        writeFileSync(join(outOcrDir, `${destName}.gz`), gz);
      };

      writeGz(workerSrc, 'worker.min.js');
      writeGz(coreJsSrc, 'tesseract-core-simd-lstm.js');
      writeGz(coreWasmSrc, 'tesseract-core-simd-lstm.wasm');

      if (existsSync(tessdataSrcDir)) {
        for (const file of readdirSync(tessdataSrcDir)) {
          if (file.endsWith('.traineddata.gz')) {
            copyFileSync(join(tessdataSrcDir, file), join(outTessDir, file));
          }
        }
      }
    },
  };
}

export default defineConfig({
  root: '.',
  base: './',
  plugins: [bundleOcrAssetsPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2022',
    chunkSizeWarningLimit: 3000,
    rollupOptions: {
      input: resolve(__dirname, 'index.html'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://127.0.0.1:8787',
    },
  },
});
