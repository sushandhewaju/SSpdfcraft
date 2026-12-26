import { defineConfig } from '@playwright/test';
import { execFileSync } from 'node:child_process';

function pickFreePort() {
  if (process.env.PLAYWRIGHT_PORT) {
    return Number(process.env.PLAYWRIGHT_PORT);
  }
  const out = execFileSync(
    process.execPath,
    [
      '-e',
      'const net = require("net"); const s = net.createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });',
    ],
    { encoding: 'utf8' }
  ).trim();
  const port = Number(out);
  process.env.PLAYWRIGHT_PORT = String(port);
  return port;
}

const port = pickFreePort();
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL,
    acceptDownloads: true,
    headless: true,
  },
  webServer: {
    command: `go run . --port ${port} --no-open`,
    cwd: '..',
    url: `${baseURL}/api/health`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
