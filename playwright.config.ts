import { defineConfig } from '@playwright/test'
// The local gate runs alongside development instances on the same machine.
const port = Number(process.env.SWARMTERM_CI_PORT ?? 1420)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SWARMTERM_CI_PORT')
const baseURL = `http://127.0.0.1:${port}`

export default defineConfig({
  testDir: './tests/e2e', timeout: 30_000, fullyParallel: false,
  globalSetup: './tests/e2e/global-setup.ts',
  // Shared CI runners stall for seconds at a time; 5 s assertions flaked there.
  expect: { timeout: process.env.CI ? 15_000 : 5_000 },
  use: {
    baseURL, headless: true,
    // On Windows the headless shell can stall with two WebGL terminals.
    // Use Playwright's full bundled Chromium there, still headless.
    channel: process.platform === 'win32' ? 'chromium' : undefined,
    viewport: { width: 1440, height: 1000 }, trace: 'retain-on-failure'
  },
  webServer: { command: `npm run dev -- --host 127.0.0.1 --port ${port}`, url: baseURL, reuseExistingServer: !process.env.CI, timeout: 60_000 },
  reporter: [['list']], outputDir: 'test-results'
})
