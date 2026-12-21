import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  fullyParallel: false,
  retries: 0,
  reporter: 'list',
  use: {
    baseURL: 'http://127.0.0.1:8787',
    acceptDownloads: true,
    headless: true,
  },
  webServer: {
    command: 'go run . --port 8787 --no-open',
    cwd: '..',
    url: 'http://127.0.0.1:8787/api/health',
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
  },
});
