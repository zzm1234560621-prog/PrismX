import { defineConfig } from '@playwright/test';

/**
 * PrismX end-to-end tests.
 *
 * These tests do NOT use Playwright's bundled browsers: the Electron app is
 * started through `_electron.launch()` and its real browser tabs (each a
 * `WebContentsView`) are reached through the app's own CDP endpoint with
 * `chromium.connectOverCDP()`. No browser download is required.
 *
 * Run with:
 *   node node_modules\@playwright\test\cli.js test                    (all)
 *   node node_modules\@playwright\test\cli.js test --grep-invert "@creepjs"
 * (Quote the tag in PowerShell: a bare `@creepjs` is parsed as splatting.)
 */
export default defineConfig({
  testDir: 'tests/e2e',
  // Each case boots a full Electron app; keep them serial and deterministic.
  fullyParallel: false,
  workers: 1,
  // No retries locally; CI may retry once to absorb Windows flakiness.
  retries: process.env.CI ? 1 : 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: 'list',
  // Disabled on purpose: video/artifact capture needs ffmpeg and writes large
  // files into the repo. Failures are diagnosed from the test output instead.
  use: {
    video: 'off',
    screenshot: 'off',
    trace: 'off',
  },
  outputDir: 'test-results',
  forbidOnly: Boolean(process.env.CI),
});
